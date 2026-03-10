import { randomUUID } from 'crypto';
import { ChapterType, Prisma, UploadJobStatus } from '@book2md/database';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Job, Queue, Worker } from 'bullmq';
import AdmZip from 'adm-zip';
import naturalCompare from 'natural-compare-lite';
import slugify from 'slugify';
import { env } from '../env';
import { PrismaService } from '../prisma.service';
import { OcrClientService } from '../model/ocr-client.service';
import { S3Service } from '../storage/s3.service';

type UploadJobPayload = {
  jobId: string;
  type: 'ZIP' | 'IMAGES';
  sourceKey?: string;
  sourceKeys?: string[];
  modelId: string;
  resume?: boolean;
};

interface PageInput {
  sourcePath: string;
  imageKey: string | null;
  buffer: Buffer;
}

interface PageOcrOutput {
  pageOrder: number;
  sourcePath: string;
  markdown: string;
}

interface StructuredPageDocument extends PageOcrOutput {
  majorOrder: number;
  majorTitle: string;
  majorSlug: string;
  subOrder: number;
  subTitle: string;
  subSlug: string;
  markdownKey: string;
}

interface StructuredChapterDocument {
  chapterOrder: number;
  chapterType: ChapterType;
  title: string;
  slug: string;
  hasContent: boolean;
  markdownKey: string;
  markdown: string;
  pages: StructuredPageDocument[];
}

interface StructuredBookDocuments {
  chapters: StructuredChapterDocument[];
  fullMarkdown: string;
}

@Injectable()
export class UploadWorkerService implements OnModuleInit, OnModuleDestroy {
  private static readonly PAGE_ABORT_RETRY_LIMIT = 2;
  private static readonly HEARTBEAT_RETRY_DELAYS_MS = [150, 500, 1000] as const;
  private static readonly MAX_STALE_AUTO_RESUME_ATTEMPTS = 3;
  private static readonly STALE_JOB_CUTOFF_MS = 90_000;
  private readonly logger = new Logger(UploadWorkerService.name);
  private readonly instanceId = randomUUID();
  private worker: Worker | null = null;
  private queue: Queue<UploadJobPayload> | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private recovering = false;
  private readonly jobAbortControllers = new Map<string, AbortController>();
  private readonly jobControlWatchers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
    private readonly ocrClient: OcrClientService
  ) {}

  async onModuleInit() {
    this.queue = new Queue<UploadJobPayload>('book-upload-jobs', {
      connection: { url: env.redisUrl }
    });
    this.worker = new Worker(
      'book-upload-jobs',
      async (job) => this.process(job as Job<UploadJobPayload>),
      {
        connection: { url: env.redisUrl },
        concurrency: 1
      }
    );

    await this.writeHeartbeat();
    await this.recoverStaleJobs();
    this.heartbeatTimer = setInterval(() => void this.writeHeartbeat(), 15_000);
    this.recoveryTimer = setInterval(() => void this.recoverStaleJobs(), 30_000);
  }

  async onModuleDestroy() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    for (const watcher of this.jobControlWatchers.values()) clearInterval(watcher);
    for (const controller of this.jobAbortControllers.values()) controller.abort();
    await this.worker?.close();
    await this.queue?.close();
  }

  private async process(job: Job<UploadJobPayload>) {
    const payload = job.data;
    const dbJob = await this.prisma.bookUploadJob.findUnique({ where: { id: payload.jobId } });
    if (!dbJob) {
      this.logger.warn(`Job ${payload.jobId} not found, skipping`);
      return;
    }

    const jobAbortController = this.createJobAbortController(payload.jobId);
    this.startJobControlWatcher(payload.jobId, jobAbortController);

    try {
      await this.prisma.bookUploadJob.update({
        where: { id: payload.jobId },
        data: {
          status: 'PROCESSING',
          startedAt: new Date(),
          queueJobId: null
        }
      });
      await this.event(payload.jobId, 'JOB_STARTED', { modelId: payload.modelId });

      if (await this.handleControlRequest(payload.jobId, 0, 0)) {
        return;
      }

      const models = await this.ocrClient.listModelIds();
      if (!models.includes(payload.modelId)) {
        await this.event(payload.jobId, 'MODEL_UNAVAILABLE', { modelId: payload.modelId });
        await this.prisma.bookUploadJob.update({
          where: { id: payload.jobId },
          data: {
            status: 'FAILED',
            errorCode: 'MODEL_UNAVAILABLE',
            finishedAt: new Date(),
            queueJobId: null,
            pauseRequested: false,
            cancelRequested: false
          }
        });
        return;
      }

      await this.event(payload.jobId, 'MODEL_WARMUP_STARTED', { modelId: payload.modelId });
      const warmUp = await this.ocrClient.warmUpModel(payload.modelId, jobAbortController.signal);
      if (warmUp.ok) {
        await this.event(payload.jobId, 'MODEL_WARMUP_COMPLETED', { modelId: payload.modelId });
      } else {
        await this.event(payload.jobId, 'MODEL_WARMUP_FAILED', {
          modelId: payload.modelId,
          status: warmUp.status ?? null,
          error: warmUp.error ?? null
        });
        this.logger.warn(
          `Warm-up failed for model ${payload.modelId} on job ${payload.jobId}, continuing to OCR: ${warmUp.error ?? warmUp.status ?? 'unknown'}`
        );
      }

      if (await this.handleControlRequest(payload.jobId, 0, 0)) {
        return;
      }

      const pages = await this.loadPages(payload, dbJob);
      const existingPages = await this.prisma.bookPage.findMany({
        where: { jobId: payload.jobId },
        orderBy: { pageOrder: 'asc' },
        select: {
          pageOrder: true,
          sourcePath: true,
          imageKey: true,
          text: true,
          status: true
        }
      });

      const resumeRequested =
        payload.resume ||
        dbJob.status === UploadJobStatus.PROCESSING ||
        (dbJob.status === UploadJobStatus.PENDING && existingPages.length > 0);
      const canResume = resumeRequested && existingPages.length === pages.length && existingPages.length > 0;
      const pageIndexesToProcess: number[] = [];
      let processedPages = 0;
      let failedPages = 0;
      const pageOutputs: PageOcrOutput[] = [];

      if (canResume) {
        const existingByOrder = new Map(existingPages.map((page) => [page.pageOrder, page]));

        await this.prisma.bookPage.updateMany({
          where: {
            jobId: payload.jobId,
            status: {
              in: ['PROCESSING', 'FAILED']
            }
          },
          data: {
            status: 'PENDING'
          }
        });

        for (let index = 0; index < pages.length; index += 1) {
          const current = existingByOrder.get(index + 1);
          const existingMarkdown = current?.text?.trim() ?? '';

          if (current?.status === 'COMPLETED' && existingMarkdown) {
            processedPages += 1;
            pageOutputs.push({
              pageOrder: index + 1,
              sourcePath: current.sourcePath,
              markdown: existingMarkdown
            });
            continue;
          }

          pageIndexesToProcess.push(index);
        }

        await this.prisma.bookUploadJob.update({
          where: { id: payload.jobId },
          data: {
            totalPages: pages.length,
            processedPages,
            failedPages: 0
          }
        });

        await this.event(payload.jobId, 'JOB_RESUMED_BY_WORKER', {
          processedPages,
          remainingPages: pageIndexesToProcess.length
        });
      } else {
        await this.prisma.bookPage.deleteMany({ where: { jobId: payload.jobId } });
        await this.prisma.bookPage.createMany({
          data: pages.map((page, index) => ({
            jobId: payload.jobId,
            bookId: dbJob.bookId,
            pageOrder: index + 1,
            sourcePath: page.sourcePath,
            imageKey: page.imageKey,
            text: null,
            status: 'PENDING'
          }))
        });
        await this.prisma.bookUploadJob.update({
          where: { id: payload.jobId },
          data: {
            totalPages: pages.length,
            processedPages: 0,
            failedPages: 0
          }
        });
        for (let index = 0; index < pages.length; index += 1) {
          pageIndexesToProcess.push(index);
        }
      }

      const embeddingModel = await this.resolveEmbeddingModel();
      const tocScanLimit = Math.min(pages.length, 20);
      const preflightPageIndexes = pageIndexesToProcess.filter((pageIndex) => pageIndex + 1 <= tocScanLimit);
      const remainingPageIndexes = pageIndexesToProcess.filter((pageIndex) => pageIndex + 1 > tocScanLimit);
      const pageOcrConcurrency = Math.max(1, Math.min(remainingPageIndexes.length || 1, await this.resolveModelRequestConcurrency()));

      let nextPageIndex = 0;
      let stopRequested = false;
      let progressChain = Promise.resolve();

      const syncProgress = async (deltaProcessed: number, deltaFailed: number) => {
        progressChain = progressChain.then(async () => {
          processedPages += deltaProcessed;
          failedPages += deltaFailed;
          await this.prisma.bookUploadJob.update({
            where: { id: payload.jobId },
            data: { processedPages, failedPages }
          });
        });
        await progressChain;
      };

      const processPage = async (pageIndex: number) => {
        const page = pages[pageIndex];
        try {
          await this.prisma.bookPage.update({
            where: {
              jobId_pageOrder: {
                jobId: payload.jobId,
                pageOrder: pageIndex + 1
              }
            },
            data: {
              status: 'PROCESSING',
              text: ''
            }
          });

          let lastPersistedText = '';
          let lastPersistedAt = 0;
          const persistPartial = async (partial: string) => {
            const normalized = partial.trimStart();
            if (!normalized || normalized === lastPersistedText) {
              return;
            }

            const now = Date.now();
            if (now - lastPersistedAt < 250 && !normalized.endsWith('\n')) {
              return;
            }

            lastPersistedText = normalized;
            lastPersistedAt = now;
            await this.prisma.bookPage.update({
              where: {
                jobId_pageOrder: {
                  jobId: payload.jobId,
                  pageOrder: pageIndex + 1
                }
              },
              data: {
                status: 'PROCESSING',
                text: normalized
              }
            });
          };

          const markdown = await this.ocrPageWithRetry(
            payload.jobId,
            payload.modelId,
            page.buffer,
            page.sourcePath,
            pageIndex + 1,
            persistPartial,
            jobAbortController.signal
          );
          pageOutputs.push({
            pageOrder: pageIndex + 1,
            sourcePath: page.sourcePath,
            markdown
          });

          await this.prisma.bookPage.update({
            where: {
              jobId_pageOrder: {
                jobId: payload.jobId,
                pageOrder: pageIndex + 1
              }
            },
            data: {
              text: markdown,
              status: 'COMPLETED'
            }
          });

          await syncProgress(1, 0);
        } catch (error) {
          await this.prisma.bookPage.update({
            where: {
              jobId_pageOrder: {
                jobId: payload.jobId,
                pageOrder: pageIndex + 1
              }
            },
            data: {
              text: String(error),
              status: 'FAILED'
            }
          });

          await this.event(payload.jobId, 'PAGE_FAILED', {
            pageOrder: pageIndex + 1,
            sourcePath: page.sourcePath,
            error: String(error)
          });

          await syncProgress(0, 1);
        }
      };

      for (const pageIndex of preflightPageIndexes) {
        if (stopRequested) {
          break;
        }
        await progressChain;
        const shouldStop = await this.handleControlRequest(payload.jobId, processedPages, failedPages);
        if (shouldStop) {
          stopRequested = true;
          break;
        }
        await processPage(pageIndex);
      }
      await progressChain;

      if (stopRequested) {
        return;
      }

      assertEarlyTocPresence(pageOutputs, tocScanLimit);

      const runPageWorker = async () => {
        while (true) {
          if (stopRequested) {
            return;
          }

          await progressChain;
          const shouldStop = await this.handleControlRequest(payload.jobId, processedPages, failedPages);
          if (shouldStop) {
            stopRequested = true;
            return;
          }

          const queueIndex = nextPageIndex;
          nextPageIndex += 1;
          if (queueIndex >= remainingPageIndexes.length) {
            return;
          }

          const pageIndex = remainingPageIndexes[queueIndex];
          await processPage(pageIndex);
        }
      };

      await Promise.all(
        Array.from({ length: pageOcrConcurrency }, () => runPageWorker())
      );
      await progressChain;

      if (stopRequested) {
        return;
      }

      pageOutputs.sort((a, b) => a.pageOrder - b.pageOrder);

      if (processedPages === 0) {
        await this.prisma.bookUploadJob.update({
          where: { id: payload.jobId },
          data: {
            status: 'FAILED',
            finishedAt: new Date(),
            queueJobId: null,
            pauseRequested: false,
            cancelRequested: false
          }
        });
        await this.event(payload.jobId, 'JOB_FAILED', { reason: 'all pages failed' });
        return;
      }

      const structuredBook = buildStructuredBookDocuments(dbJob.bookId, pageOutputs);

      await this.prisma.bookChunk.deleteMany({ where: { bookId: dbJob.bookId } });
      await this.prisma.bookChapter.deleteMany({ where: { bookId: dbJob.bookId } });

      for (const pageDoc of structuredBook.chapters.flatMap((chapter) => chapter.pages)) {
        await this.s3Service.putObject(pageDoc.markdownKey, pageDoc.markdown, 'text/markdown');
        await this.prisma.bookPage.update({
          where: {
            jobId_pageOrder: {
              jobId: payload.jobId,
              pageOrder: pageDoc.pageOrder
            }
          },
          data: {
            markdownKey: pageDoc.markdownKey
          }
        });
      }

      for (const chapter of structuredBook.chapters) {
        await this.s3Service.putObject(chapter.markdownKey, chapter.markdown, 'text/markdown');

        const created = await this.prisma.bookChapter.create({
          data: {
            bookId: dbJob.bookId,
            sourceJobId: payload.jobId,
            chapterOrder: chapter.chapterOrder,
            chapterType: chapter.chapterType,
            slug: chapter.slug,
            title: chapter.title,
            hasContent: chapter.hasContent,
            markdownKey: chapter.markdownKey,
            markdown: chapter.markdown
          }
        });

        if (!chapter.hasContent) {
          continue;
        }
      }

      const fullMarkdown = structuredBook.fullMarkdown;
      const fullKey = `book/${dbJob.bookId}/full/book.md`;
      await this.s3Service.putObject(fullKey, fullMarkdown, 'text/markdown');

      await this.prisma.bookFullDocument.upsert({
        where: { bookId: dbJob.bookId },
        create: {
          bookId: dbJob.bookId,
          sourceJobId: payload.jobId,
          markdown: fullMarkdown,
          markdownKey: fullKey
        },
        update: {
          sourceJobId: payload.jobId,
          markdown: fullMarkdown,
          markdownKey: fullKey
        }
      });

      const status = failedPages > 0 ? 'PARTIAL_SUCCESS' : 'COMPLETED';
      await this.prisma.bookUploadJob.update({
        where: { id: payload.jobId },
        data: {
          status,
          finishedAt: new Date(),
          processedPages,
          failedPages,
          queueJobId: null,
          pauseRequested: false,
          cancelRequested: false
        }
      });

      await this.event(payload.jobId, 'EMBEDDING_STATUS', {
        state: 'IDLE',
        label: '페이지 임베딩 대기',
        processed: 0,
        total: pageOutputs.length,
        modelId: embeddingModel,
        message: '업로드는 완료되었습니다. 페이지 단위 임베딩은 수동으로 실행합니다.'
      });

      await this.event(payload.jobId, 'JOB_FINISHED', {
        status,
        processedPages,
        failedPages,
        chapters: structuredBook.chapters.length
      });
    } catch (error) {
      this.logger.error(`Job ${payload.jobId} crashed`, error instanceof Error ? error.stack : String(error));
      const errorCode = deriveWorkerErrorCode(error);
      await this.persistJobCrashState(payload.jobId, errorCode, error);
      return;
    } finally {
      this.stopJobControlWatcher(payload.jobId);
    }
  }

  private async loadPages(
    payload: UploadJobPayload,
    dbJob: { id: string; bookId: string; sourceKey: string }
  ): Promise<PageInput[]> {
    if (payload.type === 'ZIP') {
      const zipBytes = await this.s3Service.getObject(payload.sourceKey ?? dbJob.sourceKey);
      const zip = new AdmZip(zipBytes);
      const entries = (zip.getEntries() as Array<{
        isDirectory: boolean;
        entryName: string;
        getData(): Buffer;
      }>)
        .filter((entry) => !entry.isDirectory)
        .filter((entry) => /\.(png|jpg|jpeg|webp|bmp|tiff?)$/i.test(entry.entryName))
        .sort((a, b) => naturalCompare(a.entryName, b.entryName));

      const pages: PageInput[] = [];
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        const buffer = entry.getData();
        const ext = normalizeImageExtension(entry.entryName);
        const imageKey = `uploads/${dbJob.bookId}/${dbJob.id}/pages/${String(i + 1).padStart(4, '0')}${ext}`;
        await this.s3Service.putObject(imageKey, buffer, guessImageContentType(imageKey));
        pages.push({
          sourcePath: entry.entryName,
          imageKey,
          buffer
        });
      }
      return pages;
    }

    const keys = payload.sourceKeys ?? parseSourceKeys(dbJob.sourceKey);
    const pages: PageInput[] = [];
    for (const key of keys.sort((a, b) => naturalCompare(a, b))) {
      pages.push({
        sourcePath: key.split('/').pop() ?? key,
        imageKey: key,
        buffer: await this.s3Service.getObject(key)
      });
    }
    return pages;
  }

  private async event(jobId: string, type: string, payload: Record<string, unknown>) {
    try {
      await this.prisma.jobEvent.create({
        data: {
          jobId,
          type,
          payload: payload as Prisma.JsonObject
        }
      });
    } catch (error) {
      if (this.isMissingJobError(error)) {
        return;
      }
      throw error;
    }
  }

  private async handleControlRequest(jobId: string, processedPages: number, failedPages: number): Promise<boolean> {
    const control = await this.prisma.bookUploadJob.findUnique({
      where: { id: jobId },
      select: { cancelRequested: true, pauseRequested: true, status: true }
    });
    if (!control) {
      return true;
    }

    if (control.cancelRequested || control.status === 'CANCELED') {
      await this.prisma.bookUploadJob.update({
        where: { id: jobId },
        data: {
          status: 'CANCELED',
          finishedAt: new Date(),
          processedPages,
          failedPages,
          queueJobId: null,
          cancelRequested: false,
          pauseRequested: false
        }
      });
      await this.event(jobId, 'JOB_CANCELED', {});
      return true;
    }

    if (control.pauseRequested || control.status === 'PAUSED') {
      await this.prisma.bookUploadJob.update({
        where: { id: jobId },
        data: {
          status: 'PAUSED',
          finishedAt: new Date(),
          processedPages,
          failedPages,
          queueJobId: null,
          pauseRequested: false
        }
      });
      await this.event(jobId, 'JOB_PAUSED', {});
      return true;
    }

    return false;
  }

  private async ocrPageWithRetry(
    jobId: string,
    modelId: string,
    imageBuffer: Buffer,
    sourcePath: string,
    pageOrder: number,
    onPartial?: (accumulated: string) => Promise<void> | void,
    jobAbortSignal?: AbortSignal
  ): Promise<string> {
    let attempt = 0;
    let lastError: unknown;

    while (attempt <= UploadWorkerService.PAGE_ABORT_RETRY_LIMIT) {
      try {
        return await this.ocrClient.ocrImage(modelId, imageBuffer, onPartial, jobAbortSignal);
      } catch (error) {
        lastError = error;
        if (jobAbortSignal?.aborted) {
          throw error;
        }
        if (!this.isRetryableAbortError(error) || attempt >= UploadWorkerService.PAGE_ABORT_RETRY_LIMIT) {
          throw error;
        }

        attempt += 1;
        await this.event(jobId, 'PAGE_RETRY', {
          pageOrder,
          sourcePath,
          attempt,
          reason: String(error)
        });
        await this.sleep(this.retryDelayMs(attempt));
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private isRetryableAbortError(error: unknown) {
    const message = String(error ?? '').toLowerCase();
    return (
      message.includes('aborterror') ||
      message.includes('this operation was aborted') ||
      message.includes('operation was aborted') ||
      message.includes('signal is aborted')
    );
  }

  private retryDelayMs(attempt: number) {
    return 750 * attempt;
  }

  private sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private isMissingJobError(error: unknown) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
      return false;
    }
    return (
      error.code === 'P2025' ||
      String(error.message).includes('JobEvent_jobId_fkey') ||
      String(error.message).includes('Record to update not found')
    );
  }

  private createJobAbortController(jobId: string) {
    this.stopJobControlWatcher(jobId);
    const controller = new AbortController();
    this.jobAbortControllers.set(jobId, controller);
    return controller;
  }

  private startJobControlWatcher(jobId: string, controller: AbortController) {
    const watcher = setInterval(() => {
      void this.pollJobControl(jobId, controller);
    }, 400);
    this.jobControlWatchers.set(jobId, watcher);
  }

  private stopJobControlWatcher(jobId: string) {
    const watcher = this.jobControlWatchers.get(jobId);
    if (watcher) {
      clearInterval(watcher);
      this.jobControlWatchers.delete(jobId);
    }
    const controller = this.jobAbortControllers.get(jobId);
    if (controller) {
      controller.abort();
      this.jobAbortControllers.delete(jobId);
    }
  }

  private async pollJobControl(jobId: string, controller: AbortController) {
    if (controller.signal.aborted) {
      return;
    }
    const control = await this.prisma.bookUploadJob.findUnique({
      where: { id: jobId },
      select: { pauseRequested: true, cancelRequested: true, status: true }
    });
    if (!control) {
      controller.abort();
      return;
    }
    if (control.pauseRequested || control.cancelRequested || control.status === 'PAUSED' || control.status === 'CANCELED') {
      controller.abort();
    }
  }

  private async resolveEmbeddingModel(): Promise<string> {
    const setting = await this.prisma.systemSetting.findUnique({ where: { key: 'embedding_model' } });
    const dbModel = (setting?.valueJson as { modelId?: string } | null)?.modelId;
    return dbModel ?? env.embeddingModel;
  }

  private async resolveModelRequestConcurrency(): Promise<number> {
    const setting = await this.prisma.systemSetting.findUnique({ where: { key: 'model_request_concurrency' } });
    const raw = (setting?.valueJson as { value?: unknown } | null)?.value;
    const parsed = Number(raw ?? env.modelRequestConcurrency ?? 1);

    if (!Number.isFinite(parsed) || parsed < 1) {
      return 1;
    }

    return Math.max(1, Math.floor(parsed));
  }

  private async writeHeartbeat() {
    const payload = {
      instanceId: this.instanceId,
      seenAt: new Date().toISOString()
    } as Prisma.JsonObject;

    for (let attempt = 1; attempt <= UploadWorkerService.HEARTBEAT_RETRY_DELAYS_MS.length + 1; attempt += 1) {
      try {
        await this.prisma.systemSetting.upsert({
          where: { key: 'worker_heartbeat' },
          create: {
            key: 'worker_heartbeat',
            valueJson: payload,
            updatedBy: null
          },
          update: {
            valueJson: payload
          }
        });
        return;
      } catch (error) {
        const retryable = isRetriablePrismaError(error);
        if (!retryable || attempt > UploadWorkerService.HEARTBEAT_RETRY_DELAYS_MS.length) {
          this.logger.warn(`Worker heartbeat update skipped: ${formatErrorMessage(error)}`);
          return;
        }
        this.logger.warn(`Worker heartbeat transient DB error (attempt ${attempt}): ${formatErrorMessage(error)}. Reconnecting...`);
        await this.prisma.reconnect().catch((reconnectError) => {
          this.logger.warn(`Worker Prisma reconnect failed during heartbeat: ${formatErrorMessage(reconnectError)}`);
        });
        await this.sleep(UploadWorkerService.HEARTBEAT_RETRY_DELAYS_MS[attempt - 1]);
      }
    }
  }

  private async recoverStaleJobs() {
    if (this.recovering || !this.queue) {
      return;
    }

    this.recovering = true;
    try {
      const [activeJobs, waitingJobs, delayedJobs] = await Promise.all([
        this.queue.getActive(0, 200),
        this.queue.getWaiting(0, 200),
        this.queue.getDelayed(0, 200)
      ]);

      const liveJobIds = new Set(
        [...activeJobs, ...waitingJobs, ...delayedJobs]
          .map((queueJob) => queueJob.data?.jobId)
          .filter((jobId): jobId is string => !!jobId)
      );

      const candidates = await this.prisma.bookUploadJob.findMany({
        where: {
          finishedAt: null,
          OR: [
            { status: UploadJobStatus.PENDING },
            { status: UploadJobStatus.PROCESSING },
            { pauseRequested: true },
            { cancelRequested: true }
          ]
        },
        select: {
          id: true,
          type: true,
          sourceKey: true,
          status: true,
          errorCode: true,
          pauseRequested: true,
          cancelRequested: true,
          createdAt: true,
          startedAt: true,
          processedPages: true,
          failedPages: true
        }
      });

      const cutoffMs = Date.now() - UploadWorkerService.STALE_JOB_CUTOFF_MS;

      for (const candidate of candidates) {
        if (liveJobIds.has(candidate.id)) {
          continue;
        }

        const referenceTime = candidate.startedAt ?? candidate.createdAt;
        if (referenceTime.getTime() > cutoffMs) {
          continue;
        }

        const recoveryCode =
          candidate.status === UploadJobStatus.PENDING ? 'QUEUE_RECOVERY_STALE' : 'WORKER_RECOVERY_STALE';

        if (await this.tryAutoResumeStaleJob(candidate, recoveryCode)) {
          this.logger.warn(`Auto-resumed stale job ${candidate.id} from status ${candidate.status}`);
          continue;
        }

        await this.prisma.$transaction(async (tx) => {
          await tx.bookPage.updateMany({
            where: {
              jobId: candidate.id,
              status: {
                in: ['PENDING', 'PROCESSING']
              }
            },
            data: {
              status: 'FAILED',
              text: 'Recovered after worker/database interruption.'
            }
          });

          await tx.bookUploadJob.update({
            where: { id: candidate.id },
            data: {
              status: UploadJobStatus.FAILED,
              errorCode: recoveryCode,
              finishedAt: new Date(),
              queueJobId: null,
              pauseRequested: false,
              cancelRequested: false
            }
          });

          await tx.jobEvent.create({
            data: {
              jobId: candidate.id,
              type: 'JOB_RECOVERED_STALE',
              payload: {
                fromStatus: candidate.status,
                pauseRequested: candidate.pauseRequested,
                cancelRequested: candidate.cancelRequested,
                errorCode: recoveryCode,
                processedPages: candidate.processedPages,
                failedPages: candidate.failedPages
              } as Prisma.JsonObject
            }
          });
        });

        this.logger.warn(`Recovered stale job ${candidate.id} from status ${candidate.status}`);
      }
    } catch (error) {
      this.logger.warn(`Stale job recovery skipped: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.recovering = false;
    }
  }

  private async persistJobCrashState(jobId: string, errorCode: string, error: unknown) {
    try {
      await this.prisma.bookUploadJob.update({
        where: { id: jobId },
        data: {
          status: 'FAILED',
          errorCode,
          finishedAt: new Date(),
          queueJobId: null,
          pauseRequested: false,
          cancelRequested: false
        }
      });
      await this.event(jobId, 'JOB_FAILED', {
        reason: errorCode,
        error: String(error)
      });
    } catch (persistError) {
      this.logger.error(`Failed to persist worker crash state for ${jobId}: ${formatErrorMessage(persistError)}`);
      await this.prisma.reconnect().catch((reconnectError) => {
        this.logger.warn(`Worker Prisma reconnect failed after crash persistence error: ${formatErrorMessage(reconnectError)}`);
      });
    }
  }

  private async tryAutoResumeStaleJob(
    candidate: {
      id: string;
      type: string;
      sourceKey: string;
      status: UploadJobStatus;
      errorCode: string | null;
      pauseRequested: boolean;
      cancelRequested: boolean;
      processedPages: number;
      failedPages: number;
    },
    recoveryCode: 'QUEUE_RECOVERY_STALE' | 'WORKER_RECOVERY_STALE'
  ) {
    if (!this.queue) {
      return false;
    }

    if (candidate.pauseRequested || candidate.cancelRequested) {
      return false;
    }

    const previousAttempts = await this.countAutoResumeAttempts(candidate.id);
    if (previousAttempts >= UploadWorkerService.MAX_STALE_AUTO_RESUME_ATTEMPTS) {
      return false;
    }

    const modelId = await this.resolveJobModelId(candidate.id);
    if (!modelId) {
      return false;
    }

    const payload: UploadJobPayload = {
      jobId: candidate.id,
      type: candidate.type === 'IMAGES' ? 'IMAGES' : 'ZIP',
      modelId,
      resume: true
    };
    if (payload.type === 'ZIP') {
      payload.sourceKey = candidate.sourceKey;
    } else {
      payload.sourceKeys = parseSourceKeys(candidate.sourceKey);
    }

    const queueJob = await this.queue.add('process-upload-job', payload, {
      removeOnComplete: 200,
      removeOnFail: 200
    });
    const queueJobId = queueJob.id?.toString() ?? null;

    await this.prisma.$transaction(async (tx) => {
      await tx.bookPage.updateMany({
        where: {
          jobId: candidate.id,
          status: {
            in: ['PENDING', 'PROCESSING', 'FAILED']
          }
        },
        data: {
          status: 'PENDING'
        }
      });

      await tx.bookUploadJob.update({
        where: { id: candidate.id },
        data: {
          status: UploadJobStatus.PENDING,
          errorCode: null,
          queueJobId,
          finishedAt: null,
          startedAt: null,
          pauseRequested: false,
          cancelRequested: false
        }
      });

      await tx.jobEvent.create({
        data: {
          jobId: candidate.id,
          type: 'JOB_AUTO_RESUMED',
          payload: {
            fromStatus: candidate.status,
            previousErrorCode: candidate.errorCode,
            recoveryCode,
            attempt: previousAttempts + 1,
            modelId,
            processedPages: candidate.processedPages,
            failedPages: candidate.failedPages
          } as Prisma.JsonObject
        }
      });
    });

    return true;
  }

  private async countAutoResumeAttempts(jobId: string) {
    return this.prisma.jobEvent.count({
      where: {
        jobId,
        type: 'JOB_AUTO_RESUMED'
      }
    });
  }

  private async resolveJobModelId(jobId: string) {
    const events = await this.prisma.jobEvent.findMany({
      where: {
        jobId,
        type: {
          in: ['JOB_AUTO_RESUMED', 'JOB_RESUMED', 'MODEL_WARMUP_COMPLETED', 'MODEL_WARMUP_STARTED', 'JOB_STARTED', 'JOB_ENQUEUED']
        }
      },
      orderBy: { createdAt: 'desc' },
      select: { payload: true }
    });

    for (const event of events) {
      const payload = event.payload as { modelId?: string } | null;
      if (payload?.modelId) {
        return payload.modelId;
      }
    }

    return null;
  }
}

function parseSourceKeys(sourceKey: string): string[] {
  try {
    const parsed = JSON.parse(sourceKey) as { keys?: string[] };
    return parsed.keys ?? [];
  } catch {
    return [];
  }
}

function normalizeImageExtension(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return '.png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return '.jpg';
  if (lower.endsWith('.webp')) return '.webp';
  if (lower.endsWith('.bmp')) return '.bmp';
  if (lower.endsWith('.tif') || lower.endsWith('.tiff')) return '.tiff';
  return '.png';
}

function guessImageContentType(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.tif') || lower.endsWith('.tiff')) return 'image/tiff';
  return 'application/octet-stream';
}

function isRetriablePrismaError(error: unknown) {
  if (!(error instanceof Error)) {
    return false;
  }

  const maybeCode = (error as { code?: unknown }).code;
  const message = error.message ?? '';
  return (
    maybeCode === 'P1017' ||
    maybeCode === 'P1001' ||
    maybeCode === 'P2024' ||
    /server has closed the connection/i.test(message) ||
    /can't reach database server/i.test(message) ||
    /connection pool/i.test(message) ||
    /timed out fetching a new connection/i.test(message) ||
    /read ECONNRESET/i.test(message)
  );
}

function formatErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function buildStructuredBookDocuments(bookId: string, pages: PageOcrOutput[]): StructuredBookDocuments {
  const orderedPages = [...pages].sort((a, b) => a.pageOrder - b.pageOrder);
  const outline = extractRequiredOutlineFromToc(orderedPages);
  const plan = resolveOutlineStartsFromToc(orderedPages, outline);

  const chapters: StructuredChapterDocument[] = [];
  let chapterOrder = 1;

  for (let index = 0; index < plan.length; index += 1) {
    const entry = plan[index];
    const nextStartPage =
      plan
        .slice(index + 1)
        .map((candidate) => candidate.startPage)
        .find((candidate): candidate is number => candidate != null) ?? null;

    if (entry.chapterType === ChapterType.FRONT_MATTER) {
      const pagesForEntry =
        entry.startPage == null
          ? []
          : orderedPages.filter(
              (page) =>
                page.pageOrder >= (entry.startPage as number) &&
                (nextStartPage == null || page.pageOrder < nextStartPage) &&
                !outline.tocPageOrders.includes(page.pageOrder)
            );

      chapters.push(buildFrontMatterChapter(bookId, chapterOrder, entry.title, pagesForEntry));
      chapterOrder += 1;
      continue;
    }

    const pagesForEntry =
      entry.startPage == null
        ? []
        : orderedPages.filter(
            (page) =>
              page.pageOrder >= (entry.startPage as number) &&
              (nextStartPage == null || page.pageOrder < nextStartPage) &&
              !outline.tocPageOrders.includes(page.pageOrder)
          );

    chapters.push(
      buildBodyChapter(
        bookId,
        chapterOrder,
        entry.majorOrder,
        entry.majorTitle,
        entry.subOrder,
        entry.subTitle,
        pagesForEntry
      )
    );
    chapterOrder += 1;
  }

  const fullMarkdown = chapters
    .map((chapter) => {
      if (chapter.chapterType === ChapterType.FRONT_MATTER) {
        return chapter.markdown.trim();
      }
      const [majorTitle, subTitle] = chapter.title.split(' / ');
      return `# ${majorTitle}\n\n## ${subTitle}\n\n${chapter.markdown}`.trim();
    })
    .filter(Boolean)
    .join('\n\n');

  return { chapters, fullMarkdown };
}

function extractHeadings(markdown: string): Array<{ level: number; title: string }> {
  return markdown
    .split('\n')
    .map((line) => line.trim())
    .map((line) => {
      const match = line.match(/^(#{1,6})\s+(.+)$/);
      if (!match) {
        return null;
      }
      return {
        level: match[1].length,
        title: normalizeTitle(match[2])
      };
    })
    .filter((heading): heading is { level: number; title: string } => Boolean(heading?.title));
}

function normalizeTitle(input: string): string {
  return input.replace(/\s+/g, ' ').replace(/^[-*#\s]+/, '').trim();
}

type TocOutline = {
  tocPageOrders: number[];
  frontMatter: Array<{ title: string }>;
  chapters: Array<{ majorOrder: number; majorTitle: string; subOrder: number; subTitle: string }>;
};

type PlannedOutlineEntry = {
  chapterType: ChapterType;
  title: string;
  majorOrder: number;
  majorTitle: string;
  subOrder: number;
  subTitle: string;
  startPage: number | null;
};

function extractRequiredOutlineFromToc(pages: PageOcrOutput[]): TocOutline {
  const tocPages = pages.filter((page) => isLikelyTocPage(page.markdown));
  if (tocPages.length === 0) {
    throw new Error('TOC_NOT_FOUND: 차례를 찾지 못했습니다.');
  }

  const tocPageOrders = tocPages.map((page) => page.pageOrder);
  const chapters: TocOutline['chapters'] = [];
  const seen = new Set<string>();
  let currentMajorTitle = '';
  let currentMajorOrder = 0;
  let currentSubOrder = 0;

  for (const page of tocPages) {
    const lines = page.markdown
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => normalizeTitle(line.replace(/^#{1,6}\s+/, '')))
      .filter(Boolean);

    for (const line of lines) {
      if (/^(차례|contents?)$/i.test(line)) {
        continue;
      }

      const majorMatch = line.match(/^(\d+)\s*장\s+(.+?)$/);
      if (majorMatch) {
        currentMajorTitle = stripTrailingTocLocator(majorMatch[2]);
        currentMajorOrder = Number(majorMatch[1]);
        currentSubOrder = 0;
        continue;
      }

      const subMatch = line.match(/^(\d+)\.(\d+)\s+(.+?)$/);
      if (subMatch && currentMajorTitle) {
        const subTitle = stripTrailingTocLocator(subMatch[3]);
        if (!subTitle) {
          continue;
        }
        const key = `${currentMajorTitle}::${subTitle}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        currentSubOrder = Number(subMatch[2]);
        chapters.push({
          majorOrder: currentMajorOrder || Number(subMatch[1]),
          majorTitle: currentMajorTitle,
          subOrder: currentSubOrder,
          subTitle
        });
      }
    }
  }

  if (chapters.length === 0) {
    throw new Error('TOC_NOT_FOUND: 차례에서 대단원/소단원 구조를 파싱하지 못했습니다.');
  }

  const frontMatter: Array<{ title: string }> = [];
  const firstTocPage = tocPageOrders[0] ?? 1;
  for (const page of pages.filter((candidate) => candidate.pageOrder < firstTocPage)) {
    const heading = extractHeadings(page.markdown).find((candidate) => candidate.level <= 2);
    if (!heading) {
      continue;
    }
    const title = normalizeTitle(heading.title);
    if (!title || /^(calculus|미적분학)$/i.test(title) || /차례/i.test(title)) {
      continue;
    }
    if (!frontMatter.some((entry) => entry.title === title)) {
      frontMatter.push({ title });
    }
  }

  return { tocPageOrders, frontMatter, chapters };
}

function assertEarlyTocPresence(pageOutputs: PageOcrOutput[], tocScanLimit: number) {
  const earlyPages = pageOutputs.filter((page) => page.pageOrder <= tocScanLimit);
  extractRequiredOutlineFromToc(earlyPages);
}

function resolveOutlineStartsFromToc(pages: PageOcrOutput[], outline: TocOutline): PlannedOutlineEntry[] {
  const tocPageOrders = new Set(outline.tocPageOrders);
  const resolved: PlannedOutlineEntry[] = [];
  let lastAssignedPage = 0;

  for (const entry of outline.frontMatter) {
    const candidates = findPageCandidates(pages, entry.title, undefined, tocPageOrders);
    const selected = selectBestCandidate(candidates, lastAssignedPage);
    resolved.push({
      chapterType: ChapterType.FRONT_MATTER,
      title: entry.title,
      majorOrder: 0,
      majorTitle: '',
      subOrder: 0,
      subTitle: '',
      startPage: selected?.pageOrder ?? null
    });
    if (selected) {
      lastAssignedPage = Math.max(lastAssignedPage, selected.pageOrder);
    }
  }

  for (const entry of outline.chapters) {
    const candidates = findPageCandidates(pages, entry.subTitle, entry.majorTitle, tocPageOrders);
    const selected = selectBestCandidate(candidates, lastAssignedPage);
    resolved.push({
      chapterType: ChapterType.BODY,
      title: `${entry.majorTitle} / ${entry.subTitle}`,
      majorOrder: entry.majorOrder,
      majorTitle: entry.majorTitle,
      subOrder: entry.subOrder,
      subTitle: entry.subTitle,
      startPage: selected?.pageOrder ?? null
    });
    if (selected) {
      lastAssignedPage = Math.max(lastAssignedPage, selected.pageOrder);
    }
  }

  return resolved;
}

function selectBestCandidate(
  candidates: Array<{ pageOrder: number; signals: string[] }>,
  lastAssignedPage: number
) {
  const ordered = [...candidates]
    .filter((candidate) => !candidate.signals.includes('toc-page'))
    .sort((a, b) => {
      const scoreDiff = scoreLocalCandidate(b.signals) - scoreLocalCandidate(a.signals);
      if (scoreDiff !== 0) {
        return scoreDiff;
      }
      return a.pageOrder - b.pageOrder;
    });

  return ordered.find((candidate) => candidate.pageOrder > lastAssignedPage) ?? ordered[0] ?? null;
}

function buildFrontMatterChapter(
  bookId: string,
  chapterOrder: number,
  title: string,
  pages: PageOcrOutput[]
): StructuredChapterDocument {
  const slug = makeSlug(title, `front-${chapterOrder}`);
  const pageDocs = pages.map((page) => ({
    ...page,
    majorOrder: 0,
    majorTitle: '',
    majorSlug: '',
    subOrder: chapterOrder,
    subTitle: title,
    subSlug: slug,
    markdownKey: [`book/${bookId}/front-matter`, `${String(chapterOrder).padStart(2, '0')}-${slug}`, `page-${String(page.pageOrder).padStart(4, '0')}.md`].join('/')
  }));

  const markdown = pageDocs.length
    ? pageDocs.map((page) => page.markdown.trim()).filter(Boolean).join('\n\n').trim()
    : `# ${title}\n\n_OCR 본문을 찾지 못했습니다._`;

  return {
    chapterOrder,
    chapterType: ChapterType.FRONT_MATTER,
    title,
    slug,
    hasContent: pageDocs.length > 0,
    markdownKey: [`book/${bookId}/front-matter`, `${String(chapterOrder).padStart(2, '0')}-${slug}`, 'index.md'].join('/'),
    markdown,
    pages: pageDocs
  };
}

function buildBodyChapter(
  bookId: string,
  chapterOrder: number,
  majorOrder: number,
  majorTitle: string,
  subOrder: number,
  subTitle: string,
  pages: PageOcrOutput[]
): StructuredChapterDocument {
  const majorSlug = makeSlug(majorTitle, `major-${majorOrder}`);
  const subSlug = makeSlug(subTitle, `section-${subOrder}`);
  const pageDocs = pages.map((page) => ({
    ...page,
    majorOrder,
    majorTitle,
    majorSlug,
    subOrder,
    subTitle,
    subSlug,
    markdownKey: [
      `book/${bookId}/chapters`,
      `${String(majorOrder).padStart(2, '0')}-${majorSlug}`,
      `${String(subOrder).padStart(2, '0')}-${subSlug}`,
      `page-${String(page.pageOrder).padStart(4, '0')}.md`
    ].join('/')
  }));

  const markdown = pageDocs.length
    ? pageDocs.map((page) => page.markdown.trim()).filter(Boolean).join('\n\n').trim()
    : `# ${majorTitle}\n\n## ${subTitle}\n\n_OCR 본문을 찾지 못했습니다._`;

  return {
    chapterOrder,
    chapterType: ChapterType.BODY,
    title: `${majorTitle} / ${subTitle}`,
    slug: `${majorSlug}-${subSlug}`,
    hasContent: pageDocs.length > 0,
    markdownKey: [
      `book/${bookId}/chapters`,
      `${String(majorOrder).padStart(2, '0')}-${majorSlug}`,
      `${String(subOrder).padStart(2, '0')}-${subSlug}`,
      'index.md'
    ].join('/'),
    markdown,
    pages: pageDocs
  };
}

function scoreLocalCandidate(signals: string[]) {
  let score = 0;
  for (const signal of signals) {
    if (signal === 'page-top-heading') {
      score += 6;
      continue;
    }
    if (signal.startsWith('heading-l1')) {
      score += 5;
      continue;
    }
    if (signal.startsWith('heading-l2')) {
      score += 4;
      continue;
    }
    if (signal.startsWith('heading-l')) {
      score += 3;
      continue;
    }
    if (signal === 'text-match:secondary') {
      score += 2;
      continue;
    }
    if (signal === 'text-match:primary') {
      score += 1;
      continue;
    }
  }
  return score;
}

function findPageCandidates(pages: PageOcrOutput[], primaryTitle: string, secondaryTitle?: string, tocPageOrders?: Set<number>) {
  const primary = normalizeTitle(primaryTitle).toLowerCase();
  const secondary = normalizeTitle(secondaryTitle ?? '').toLowerCase();

  return pages
    .map((page) => {
      const headings = extractHeadings(page.markdown);
      const snippet = summarizeMarkdownForStructure(page.markdown, 320);
      const snippetLower = snippet.toLowerCase();
      const headingSignals = headings
        .filter((heading) => heading.title.toLowerCase().includes(primary) || (secondary && heading.title.toLowerCase().includes(secondary)))
        .map((heading) => `heading-l${heading.level}:${heading.title}`);
      const signals: string[] = [];
      if (headingSignals.length > 0) {
        signals.push(...headingSignals);
      }
      if (snippetLower.includes(primary)) {
        signals.push('text-match:primary');
      }
      if (secondary && snippetLower.includes(secondary)) {
        signals.push('text-match:secondary');
      }
      if (tocPageOrders?.has(page.pageOrder)) {
        signals.push('toc-page');
      }
      if (
        page.markdown.trimStart().toLowerCase().startsWith(`# ${primary}`) ||
        page.markdown.trimStart().toLowerCase().startsWith(`## ${primary}`)
      ) {
        signals.push('page-top-heading');
      }

      return {
        pageOrder: page.pageOrder,
        signals
      };
    })
    .filter((candidate) => candidate.signals.length > 0)
    .slice(0, 6);
}

function isLikelyTocPage(markdown: string) {
  const lines = markdown
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => normalizeTitle(line.replace(/^#{1,6}\s+/, '')))
    .filter(Boolean);

  const majorCount = lines.filter((line) => /^\d+\s*장\s+/.test(line)).length;
  const subCount = lines.filter((line) => /^\d+\.\d+\s+/.test(line)).length;
  const hasTocWord = lines.some((line) => /^(차례|contents?)$/i.test(line));

  return hasTocWord || (majorCount >= 2 && subCount >= 4);
}

function stripTrailingTocLocator(input: string) {
  return normalizeTitle(input.replace(/\s+(?:\d+|[ivxlcdm]+)$/i, ''));
}

function summarizeMarkdownForStructure(markdown: string, maxLength: number) {
  const compact = markdown
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ');

  if (compact.length <= maxLength) {
    return compact;
  }

  return `${compact.slice(0, maxLength - 1)}…`;
}

function deriveWorkerErrorCode(error: unknown) {
  const message = String(error ?? '');
  if (message.includes('TOC_NOT_FOUND')) {
    return 'TOC_NOT_FOUND';
  }
  return 'WORKER_EXCEPTION';
}

function makeSlug(input: string, fallback: string): string {
  return slugify(input, { lower: true, strict: true }) || fallback;
}
