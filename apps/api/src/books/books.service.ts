import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException
} from '@nestjs/common';
import { ChapterType, Prisma, UploadJobStatus } from '@book2md/database';
import { randomUUID } from 'crypto';
import { LATEX_BLOCK_CLOSE, LATEX_BLOCK_OPEN, LATEX_INLINE_CLOSE, LATEX_INLINE_OPEN, UserRole } from '@book2md/shared';
import { env } from '../env';
import { PrismaService } from '../prisma.service';
import { QueueService } from '../queue/queue.service';
import { S3Service } from '../storage/s3.service';
import { ModelRequestLockService } from '../system/model-request-lock.service';
import { SystemService } from '../system/system.service';
import {
  type BookChapterDetailView,
  type ChapterPageView,
  type ChapterSummaryView,
  type ConceptCloudView,
  type JobEventRow,
  type LlmTaskStatusView,
  type MarkdownRepairSnapshot,
  type OutlineDraft,
  type PageOcrOutput,
  type PlannedChapterOutlineEntry,
  type RepairPageStatusView,
  type StructuredBookDocuments,
  type UploadJobFailureSummary,
  type UserContext
} from './books.types';
import {
  RepairCancelledError,
  asObjectArray,
  dedupeNumbers,
  dedupeTitles,
  defaultLlmTaskStatus,
  formatErrorMessage,
  guessImageContentType,
  isPlainObject,
  isRepairCancelledError,
  isRetriablePrismaError,
  normalizeTitle,
  parseImageKeys,
  parseJsonObject,
  sanitizeModelMarkdownResponse,
  sanitizeModelResponseContent,
  sleep
} from './books.helpers';
import { parseJobEventRowsSafe, sanitizeJsonRecord } from './books.job-events';
import {
  buildCandidateMatches,
  buildStructuredBookDocuments,
  extractHeadings,
  extractOutlineFromLocalToc,
  normalizeResolvedPlan,
  resolveOutlineStartsLocally,
  summarizeMarkdownForStructure,
  validateStructuredBookDraft,
  validateStructureAgainstExisting
} from './books.structure';
import {
  applyMaskedMathSegmentRepairs,
  getMaskedMathRepairSegments,
  needsMarkdownRepair,
  normalizeMarkdownForRepair,
  throwIfRepairCancelled,
  validateMarkdownMathRenderability
} from './books.repair';

const MAX_REPAIR_ATTEMPTS = 4;
const MAX_REPAIR_SEGMENTS_PER_BATCH = 10;
const STALE_LLM_TASK_MS = 60_000;
const REPAIR_STREAM_WRITE_INTERVAL_MS = 150;
const PRISMA_RETRY_ATTEMPTS = 3;
const PRISMA_RETRY_DELAYS_MS = [150, 500, 1000] as const;

@Injectable()
export class BooksService {
  private readonly logger = new Logger(BooksService.name);
  private readonly llmOperations = new Map<string, Promise<void>>();
  private readonly llmAbortControllers = new Map<string, AbortController>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly queueService: QueueService,
    private readonly s3Service: S3Service,
    private readonly systemService: SystemService,
    private readonly modelLock: ModelRequestLockService
  ) {}

  createBook(user: UserContext, title: string) {
    return this.prisma.book.create({
      data: {
        title,
        ownerId: user.sub
      }
    });
  }

  listBooks(user: UserContext) {
    const where = user.role === UserRole.ADMIN ? {} : { ownerId: user.sub };
    return this.prisma.book.findMany({
      where,
      include: {
        uploadJobs: {
          orderBy: { createdAt: 'desc' },
          take: 5
        }
      },
      orderBy: { createdAt: 'desc' }
    });
  }

  async getBook(user: UserContext, id: string) {
    const book = await this.prisma.book.findUnique({
      where: { id },
      include: {
        chapters: { orderBy: { chapterOrder: 'asc' } },
        fullDocument: true,
        uploadJobs: { orderBy: { createdAt: 'desc' } }
      }
    });

    if (!book) {
      throw new NotFoundException('Book not found');
    }

    if (user.role !== UserRole.ADMIN && book.ownerId !== user.sub) {
      throw new ForbiddenException('Access denied');
    }

    const sourceJob = await this.findLatestCompletedSourceJob(id);
    const latestRepairSnapshot = sourceJob ? await this.findLatestRepairSnapshot(sourceJob.id) : null;
    const conceptSnapshot = await this.prisma.bookConceptSnapshot.findUnique({
      where: { bookId: id },
      select: {
        sourceJobId: true,
        payload: true
      }
    });
    const recoveryEvents = book.uploadJobs.length > 0
      ? await this.prisma.jobEvent.findMany({
          where: {
            jobId: {
              in: book.uploadJobs.map((job) => job.id)
            },
            type: 'JOB_RECOVERED_STALE'
          },
          orderBy: { createdAt: 'desc' }
        })
      : [];
    const recoveryByJobId = new Map<string, { at: string; errorCode?: string; fromStatus?: string }>();
    const failureSummaryByJobId = await this.readFailureSummariesForJobs(book.uploadJobs.map((job) => job.id));

    for (const event of recoveryEvents) {
      if (recoveryByJobId.has(event.jobId)) {
        continue;
      }
      const payload = event.payload as { errorCode?: string; fromStatus?: string } | null;
      recoveryByJobId.set(event.jobId, {
        at: event.createdAt.toISOString(),
        errorCode: payload?.errorCode,
        fromStatus: payload?.fromStatus
      });
    }

    return {
      ...book,
      uploadJobs: book.uploadJobs.map((job) => ({
        ...job,
        latestRecovery: recoveryByJobId.get(job.id) ?? null,
        failureReasons: failureSummaryByJobId.get(job.id) ?? []
      })),
      llmTasks: await this.readLlmTaskStatuses(sourceJob?.id ?? null),
      embeddingTask: await this.readEmbeddingTaskStatus(sourceJob?.id ?? null),
      conceptCloudTask: await this.readConceptCloudTaskStatus(sourceJob?.id ?? null),
      conceptCloudAvailable: conceptSnapshot?.sourceJobId === (sourceJob?.id ?? null) && !!conceptSnapshot.payload,
      repairRollbackAvailable: !!latestRepairSnapshot
    };
  }

  async getBookChapter(user: UserContext, bookId: string, chapterOrder: number): Promise<BookChapterDetailView> {
    const book = await this.prisma.book.findUnique({
      where: { id: bookId },
      select: {
        id: true,
        title: true,
        ownerId: true,
        chapters: {
          orderBy: { chapterOrder: 'asc' },
          select: {
            id: true,
            sourceJobId: true,
            chapterOrder: true,
            chapterType: true,
            title: true,
            hasContent: true,
            markdown: true,
            markdownKey: true
          }
        }
      }
    });

    if (!book) {
      throw new NotFoundException('Book not found');
    }

    if (user.role !== UserRole.ADMIN && book.ownerId !== user.sub) {
      throw new ForbiddenException('Access denied');
    }

    const currentChapter = book.chapters.find((chapter) => chapter.chapterOrder === chapterOrder);
    if (!currentChapter) {
      throw new NotFoundException('Chapter not found');
    }

    let pages: ChapterPageView[] = [];
    if (currentChapter.hasContent && currentChapter.sourceJobId) {
      const chapterDir = currentChapter.markdownKey.replace(/\/index\.md$/, '');
      const pageRows = await this.prisma.bookPage.findMany({
        where: {
          jobId: currentChapter.sourceJobId,
          markdownKey: {
            startsWith: `${chapterDir}/page-`
          }
        },
        orderBy: { pageOrder: 'asc' },
        select: {
          id: true,
          pageOrder: true,
          sourcePath: true,
          imageKey: true,
          markdownKey: true,
          text: true
        }
      });

      pages = pageRows.map((page) => ({
        id: page.id,
        pageOrder: page.pageOrder,
        sourcePath: page.sourcePath,
        imageKey: page.imageKey ?? null,
        markdownKey: page.markdownKey ?? null,
        markdown: page.text?.trim() ?? ''
      }));
    }

    return {
      id: book.id,
      title: book.title,
      chapters: book.chapters.map(({ sourceJobId, ...chapter }) => chapter),
      currentChapter: {
        id: currentChapter.id,
        chapterOrder: currentChapter.chapterOrder,
        chapterType: currentChapter.chapterType,
        title: currentChapter.title,
        hasContent: currentChapter.hasContent,
        markdown: currentChapter.markdown,
        markdownKey: currentChapter.markdownKey
      },
      pages
    };
  }

  async deleteBook(user: UserContext, id: string) {
    await this.assertBookWritable(user, id);

    await this.prisma.book.delete({
      where: { id }
    });

    return { deleted: true, id };
  }

  async listBookJobs(user: UserContext, bookId: string) {
    await this.assertBookWritable(user, bookId);
    return this.prisma.bookUploadJob.findMany({
      where: { bookId },
      orderBy: { createdAt: 'desc' }
    });
  }

  async listJobPages(user: UserContext, bookId: string, jobId: string) {
    const job = await this.assertJobWritable(user, bookId, jobId);
    return this.prisma.bookPage.findMany({
      where: { jobId: job.id },
      orderBy: { pageOrder: 'asc' },
      select: {
        id: true,
        pageOrder: true,
        sourcePath: true,
        imageKey: true,
        text: true,
        status: true,
        createdAt: true,
        updatedAt: true
      }
    });
  }

  async listRepairPages(user: UserContext, bookId: string): Promise<RepairPageStatusView[]> {
    await this.assertBookWritable(user, bookId);

    const sourceJob = await this.findLatestCompletedSourceJob(bookId);
    if (!sourceJob) {
      return [];
    }

    const pages = await this.prisma.bookPage.findMany({
      where: {
        jobId: sourceJob.id,
        status: 'COMPLETED'
      },
      orderBy: { pageOrder: 'asc' },
      select: {
        id: true,
        pageOrder: true,
        sourcePath: true,
        text: true
      }
    });

    const latestTaskEvent = await this.readLatestJobEventSafe(sourceJob.id, ['LLM_REPAIR_STATUS']);

    const runId = typeof (latestTaskEvent?.payload as { runId?: unknown } | null)?.runId === 'string'
      ? ((latestTaskEvent?.payload as { runId: string }).runId)
      : null;
    const taskState = typeof (latestTaskEvent?.payload as { state?: unknown } | null)?.state === 'string'
      ? ((latestTaskEvent?.payload as { state: string }).state)
      : null;
    const hasActiveRun = taskState === 'RUNNING';

    const statusEvents = runId ? await this.readJobEventsSafe(sourceJob.id, ['LLM_REPAIR_PAGE_STATUS']) : [];

    const latestByPageOrder = new Map<number, { status: RepairPageStatusView['status']; attempt: number; maxAttempts: number; message?: string; streamText?: string; updatedAt: string }>();
    for (const event of statusEvents) {
      const payload = (event.payload ?? {}) as {
        runId?: string;
        pageOrder?: number;
        status?: RepairPageStatusView['status'];
        attempt?: number;
        maxAttempts?: number;
        message?: string;
        streamText?: string;
      };
      if (payload.runId !== runId || typeof payload.pageOrder !== 'number' || latestByPageOrder.has(payload.pageOrder)) {
        continue;
      }
      latestByPageOrder.set(payload.pageOrder, {
        status: payload.status ?? 'PENDING',
        attempt: typeof payload.attempt === 'number' ? payload.attempt : 0,
        maxAttempts: typeof payload.maxAttempts === 'number' ? payload.maxAttempts : MAX_REPAIR_ATTEMPTS,
        message: payload.message,
        streamText: typeof payload.streamText === 'string' ? payload.streamText : undefined,
        updatedAt: event.createdAt.toISOString()
      });
    }

    return pages.map((page) => {
      const targeted = needsMarkdownRepair(page.text?.trim() ?? '');
      const status = latestByPageOrder.get(page.pageOrder);
      const staleTerminalStatus = !hasActiveRun && targeted && (status?.status === 'SKIPPED' || status?.status === 'COMPLETED');
      const effectiveStatus = staleTerminalStatus ? 'PENDING' : status?.status ?? (targeted ? 'PENDING' : 'SKIPPED');
      const effectiveMessage = staleTerminalStatus
        ? '현재 검증 기준으로 재복구 필요'
        : status?.message ?? (targeted ? '대기 중' : '복구 불필요');

      return {
        pageId: page.id,
        pageOrder: page.pageOrder,
        sourcePath: page.sourcePath,
        status: effectiveStatus,
        attempt: staleTerminalStatus ? 0 : status?.attempt ?? 0,
        maxAttempts: status?.maxAttempts ?? MAX_REPAIR_ATTEMPTS,
        message: effectiveMessage,
        streamText: status?.streamText,
        updatedAt: staleTerminalStatus ? undefined : status?.updatedAt
      };
    });
  }

  async runPageEmbedding(user: UserContext, bookId: string) {
    await this.assertBookWritable(user, bookId);

    const sourceJob = await this.findLatestCompletedSourceJob(bookId);
    if (!sourceJob) {
      throw new BadRequestException('페이지 임베딩을 생성할 OCR 결과가 없습니다.');
    }

    const currentTask = await this.readEmbeddingTaskStatus(sourceJob.id);
    if (currentTask.state === 'RUNNING') {
      return {
        accepted: true,
        bookId,
        sourceJobId: sourceJob.id,
        task: currentTask
      };
    }

    const pagesCount = await this.prisma.bookPage.count({
      where: {
        jobId: sourceJob.id,
        status: 'COMPLETED',
        markdownKey: { not: null },
        text: { not: null }
      }
    });
    const modelId = await this.systemService.resolveEmbeddingModel();

    await this.writeEmbeddingTaskStatus(sourceJob.id, {
      state: 'RUNNING',
      label: '페이지 임베딩 대기 중',
      processed: 0,
      total: pagesCount,
      modelId,
      message: `${pagesCount}개 페이지를 큐에 등록했습니다.`
    });

    await this.queueService.enqueueEmbedding({
      bookId,
      sourceJobId: sourceJob.id,
      modelId
    });

    return {
      accepted: true,
      bookId,
      sourceJobId: sourceJob.id,
      task: {
        state: 'RUNNING' as const,
        label: '페이지 임베딩 대기 중',
        processed: 0,
        total: pagesCount,
        modelId,
        message: `${pagesCount}개 페이지를 큐에 등록했습니다.`
      }
    };
  }

  async buildConceptCloud(user: UserContext, bookId: string) {
    await this.assertBookWritable(user, bookId);

    const sourceJob = await this.findLatestCompletedSourceJob(bookId);
    if (!sourceJob) {
      throw new BadRequestException('개념 워드 클라우드를 생성할 OCR 결과가 없습니다.');
    }

    const currentTask = await this.readConceptCloudTaskStatus(sourceJob.id);
    if (currentTask.state === 'RUNNING') {
      return {
        accepted: true,
        bookId,
        sourceJobId: sourceJob.id,
        task: currentTask
      };
    }

    const chunkCount = await this.prisma.bookChunk.count({
      where: {
        bookId,
        chapter: {
          sourceJobId: sourceJob.id
        }
      }
    });

    if (chunkCount === 0) {
      throw new BadRequestException('먼저 페이지 임베딩 생성을 완료해야 개념 워드 클라우드를 만들 수 있습니다.');
    }

    const modelId = await this.systemService.resolveDefaultLlmModel();
    if (!modelId) {
      throw new BadRequestException('LLM 후처리 모델이 설정되지 않았습니다.');
    }
    const embeddingModelId = await this.systemService.resolveEmbeddingModel();

    await this.prisma.bookConceptSnapshot.upsert({
      where: { bookId },
      create: {
        bookId,
        sourceJobId: sourceJob.id,
        status: 'RUNNING',
        modelId,
        embeddingModelId,
        payload: Prisma.JsonNull
      },
      update: {
        sourceJobId: sourceJob.id,
        status: 'RUNNING',
        modelId,
        embeddingModelId,
        payload: Prisma.JsonNull
      }
    });

    await this.writeConceptCloudTaskStatus(sourceJob.id, {
      state: 'RUNNING',
      label: '개념 워드 클라우드 대기 중',
      processed: 0,
      total: chunkCount,
      modelId,
      message: `${chunkCount}개 청크를 큐에 등록했습니다.`
    });

    await this.queueService.enqueueConceptCloud({
      bookId,
      sourceJobId: sourceJob.id,
      modelId,
      embeddingModelId
    });

    return {
      accepted: true,
      bookId,
      sourceJobId: sourceJob.id,
      modelId,
      embeddingModelId,
      task: {
        state: 'RUNNING' as const,
        label: '개념 워드 클라우드 대기 중',
        processed: 0,
        total: chunkCount,
        modelId,
        message: `${chunkCount}개 청크를 큐에 등록했습니다.`
      }
    };
  }

  async getConceptCloud(user: UserContext, bookId: string): Promise<ConceptCloudView> {
    await this.assertBookWritable(user, bookId);

    const sourceJob = await this.findLatestCompletedSourceJob(bookId);
    const snapshot = await this.prisma.bookConceptSnapshot.findUnique({
      where: { bookId }
    });

    const payload = (snapshot?.payload ?? null) as
      | {
          generatedAt?: string;
          sourceJobId?: string;
          modelId?: string;
          embeddingModelId?: string;
          graph?: {
            nodes?: ConceptCloudView['graph']['nodes'];
            links?: ConceptCloudView['graph']['links'];
            summary?: ConceptCloudView['graph']['summary'];
          };
        }
      | null;

    const available =
      !!payload &&
      snapshot?.sourceJobId === (sourceJob?.id ?? null) &&
      Array.isArray(payload.graph?.nodes) &&
      Array.isArray(payload.graph?.links);

    return {
      available,
      sourceJobId: snapshot?.sourceJobId ?? null,
      modelId: payload?.modelId ?? snapshot?.modelId ?? undefined,
      embeddingModelId: payload?.embeddingModelId ?? snapshot?.embeddingModelId ?? undefined,
      updatedAt: snapshot?.updatedAt.toISOString(),
      generatedAt: payload?.generatedAt,
      graph: available
        ? {
            nodes: payload?.graph?.nodes ?? [],
            links: payload?.graph?.links ?? [],
            summary: payload?.graph?.summary ?? {
              totalNodes: 0,
              totalLinks: 0,
              totalChunks: 0
            }
          }
        : {
            nodes: [],
            links: [],
            summary: {
              totalNodes: 0,
              totalLinks: 0,
              totalChunks: 0
            }
          }
    };
  }

  async getJobPageImage(user: UserContext, bookId: string, jobId: string, pageOrder: number) {
    const job = await this.assertJobWritable(user, bookId, jobId);
    const page = await this.prisma.bookPage.findUnique({
      where: {
        jobId_pageOrder: {
          jobId: job.id,
          pageOrder
        }
      },
      select: { imageKey: true }
    });

    if (!page?.imageKey) {
      throw new NotFoundException('Page image not found');
    }

    const buffer = await this.s3Service.getObject(page.imageKey);
    return { buffer, contentType: guessImageContentType(page.imageKey) };
  }

  async pauseUploadJob(user: UserContext, bookId: string, jobId: string) {
    const job = await this.assertJobWritable(user, bookId, jobId);
    if (job.status === UploadJobStatus.PAUSED) {
      return { status: job.status, accepted: true };
    }
    if (
      job.status === UploadJobStatus.COMPLETED ||
      job.status === UploadJobStatus.PARTIAL_SUCCESS ||
      job.status === UploadJobStatus.FAILED ||
      job.status === UploadJobStatus.CANCELED
    ) {
      throw new BadRequestException(`Cannot pause job in status ${job.status}`);
    }

    if (job.status === UploadJobStatus.PENDING) {
      let removeResult: { removed: boolean; reason: 'removed' | 'not_found' | 'locked' | 'error' } = {
        removed: false,
        reason: 'not_found'
      };
      if (job.queueJobId) {
        removeResult = await this.queueService.removeQueuedJob(job.queueJobId);
      }

      if (removeResult.removed || removeResult.reason === 'not_found') {
        await this.prisma.bookUploadJob.update({
          where: { id: job.id },
          data: {
            status: UploadJobStatus.PAUSED,
            pauseRequested: false,
            finishedAt: new Date(),
            queueJobId: null
          }
        });
        await this.createJobEvent(job.id, 'JOB_PAUSED', { mode: 'immediate' });
        return { status: UploadJobStatus.PAUSED, accepted: true };
      }

      await this.prisma.bookUploadJob.update({
        where: { id: job.id },
        data: {
          pauseRequested: true
        }
      });
      await this.createJobEvent(job.id, 'PAUSE_REQUESTED', {
        mode: removeResult.reason === 'locked' ? 'deferred_locked' : 'deferred_error'
      });
      return { status: job.status, accepted: true };
    }

    await this.prisma.bookUploadJob.update({
      where: { id: job.id },
      data: { pauseRequested: true }
    });
    await this.createJobEvent(job.id, 'PAUSE_REQUESTED', {});
    return { status: job.status, accepted: true };
  }

  async cancelUploadJob(user: UserContext, bookId: string, jobId: string) {
    const job = await this.assertJobWritable(user, bookId, jobId);
    if (job.status === UploadJobStatus.CANCELED) {
      return { status: job.status, accepted: true };
    }
    if (job.status === UploadJobStatus.COMPLETED || job.status === UploadJobStatus.PARTIAL_SUCCESS) {
      throw new BadRequestException(`Cannot cancel job in status ${job.status}`);
    }

    if (job.status === UploadJobStatus.PENDING) {
      let removeResult: { removed: boolean; reason: 'removed' | 'not_found' | 'locked' | 'error' } = {
        removed: false,
        reason: 'not_found'
      };
      if (job.queueJobId) {
        removeResult = await this.queueService.removeQueuedJob(job.queueJobId);
      }

      if (removeResult.removed || removeResult.reason === 'not_found') {
        await this.prisma.bookUploadJob.update({
          where: { id: job.id },
          data: {
            status: UploadJobStatus.CANCELED,
            cancelRequested: false,
            finishedAt: new Date(),
            queueJobId: null
          }
        });
        await this.createJobEvent(job.id, 'JOB_CANCELED', { mode: 'immediate' });
        return { status: UploadJobStatus.CANCELED, accepted: true };
      }

      await this.prisma.bookUploadJob.update({
        where: { id: job.id },
        data: {
          cancelRequested: true
        }
      });
      await this.createJobEvent(job.id, 'CANCEL_REQUESTED', {
        mode: removeResult.reason === 'locked' ? 'deferred_locked' : 'deferred_error'
      });
      return { status: job.status, accepted: true };
    }

    if (job.status === UploadJobStatus.PAUSED) {
      await this.prisma.bookUploadJob.update({
        where: { id: job.id },
        data: {
          status: UploadJobStatus.CANCELED,
          cancelRequested: false,
          finishedAt: new Date()
        }
      });
      await this.createJobEvent(job.id, 'JOB_CANCELED', { mode: 'from_paused' });
      return { status: UploadJobStatus.CANCELED, accepted: true };
    }

    await this.prisma.bookUploadJob.update({
      where: { id: job.id },
      data: { cancelRequested: true }
    });
    await this.createJobEvent(job.id, 'CANCEL_REQUESTED', {});
    return { status: job.status, accepted: true };
  }

  async restartUploadJob(user: UserContext, bookId: string, jobId: string) {
    const prevJob = await this.assertJobWritable(user, bookId, jobId);
    if (prevJob.status === UploadJobStatus.PENDING || prevJob.status === UploadJobStatus.PROCESSING) {
      throw new BadRequestException('Cannot restart pending/processing job');
    }
    if (prevJob.status === UploadJobStatus.COMPLETED) {
      throw new BadRequestException('Cannot restart completed job');
    }

    const modelId =
      (await this.resolveSourceJobModelId(prevJob.id)) ??
      (await this.systemService.resolveDefaultOcrModel());

    if (!modelId) {
      throw new BadRequestException('No OCR model is available');
    }

    const payload: Record<string, unknown> = {
      jobId: prevJob.id,
      type: prevJob.type,
      modelId,
      resume: true
    };
    if (prevJob.type === 'ZIP') {
      payload.sourceKey = prevJob.sourceKey;
    } else {
      payload.sourceKeys = parseImageKeys(prevJob.sourceKey);
    }

    const queueJobId = await this.queueService.enqueueUpload(payload);
    await this.prisma.bookUploadJob.update({
      where: { id: prevJob.id },
      data: {
        status: UploadJobStatus.PENDING,
        errorCode: null,
        queueJobId: queueJobId ?? null,
        pauseRequested: false,
        cancelRequested: false,
        finishedAt: null,
        startedAt: null
      }
    });
    await this.createJobEvent(prevJob.id, 'JOB_RESUMED', {
      modelId,
      fromStatus: prevJob.status
    });

    return { restarted: true, resumed: true, jobId: prevJob.id };
  }

  async deleteUploadJob(user: UserContext, bookId: string, jobId: string) {
    let job = await this.assertJobWritable(user, bookId, jobId);

    if (job.status === UploadJobStatus.PROCESSING || job.status === UploadJobStatus.PENDING) {
      let removedFromQueue = false;
      if (job.status === UploadJobStatus.PENDING && job.queueJobId) {
        const removeResult = await this.queueService.removeQueuedJob(job.queueJobId);
        if (removeResult.reason === 'error') {
          throw new ConflictException('Failed to remove queued job safely. Try again.');
        }
        removedFromQueue = removeResult.removed || removeResult.reason === 'not_found';
      }

      if (!removedFromQueue) {
        await this.prisma.bookUploadJob.update({
          where: { id: job.id },
          data: {
            cancelRequested: true
          }
        });
        await this.createJobEvent(job.id, 'JOB_DELETE_REQUESTED', {});
        job = await this.waitForJobToStop(job.id);
      } else {
        await this.prisma.bookUploadJob.update({
          where: { id: job.id },
          data: {
            status: UploadJobStatus.CANCELED,
            finishedAt: new Date(),
            queueJobId: null,
            cancelRequested: false,
            pauseRequested: false
          }
        });
        job = (await this.prisma.bookUploadJob.findUnique({ where: { id: job.id } })) ?? job;
      }
    }

    const pages = await this.prisma.bookPage.findMany({
      where: { jobId: job.id },
      select: { imageKey: true, markdownKey: true }
    });
    const chapters = await this.prisma.bookChapter.findMany({
      where: { sourceJobId: job.id },
      select: { id: true, markdownKey: true }
    });
    const fullDoc = await this.prisma.bookFullDocument.findFirst({
      where: { sourceJobId: job.id },
      select: { markdownKey: true }
    });
    const backupEvents = await this.prisma.jobEvent.findMany({
      where: {
        jobId: job.id,
        type: 'MARKDOWN_REPAIR_SNAPSHOT_CREATED'
      },
      select: {
        payload: true
      }
    });
    const backupKeys = backupEvents
      .map((event) => {
        const payload = event.payload as { backupKey?: string } | null;
        return payload?.backupKey ?? '';
      })
      .filter(Boolean);

    const sourceKeys = job.type === 'ZIP' ? [job.sourceKey] : parseImageKeys(job.sourceKey);
    const s3Keys = [
      ...sourceKeys,
      ...pages.map((page) => page.imageKey ?? '').filter(Boolean),
      ...pages.map((page) => page.markdownKey ?? '').filter(Boolean),
      ...chapters.map((chapter) => chapter.markdownKey),
      ...(fullDoc?.markdownKey ? [fullDoc.markdownKey] : []),
      ...backupKeys
    ];

    let failedS3Keys: string[] = [];
    try {
      failedS3Keys = await this.s3Service.deleteObjects(s3Keys);
    } catch {
      failedS3Keys = [...new Set(s3Keys)];
    }

    if (failedS3Keys.length > 0) {
      await this.queueService.enqueueS3Cleanup(failedS3Keys);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.bookFullDocument.deleteMany({ where: { sourceJobId: job.id } });
      if (chapters.length > 0) {
        await tx.bookChunk.deleteMany({
          where: {
            chapterId: {
              in: chapters.map((chapter) => chapter.id)
            }
          }
        });
      }
      await tx.bookChapter.deleteMany({ where: { sourceJobId: job.id } });
      await tx.bookPage.deleteMany({ where: { jobId: job.id } });
      await tx.jobEvent.deleteMany({ where: { jobId: job.id } });
      await tx.bookUploadJob.delete({ where: { id: job.id } });
    });

    return {
      deleted: true,
      jobId: job.id,
      removedS3Objects: s3Keys.length - failedS3Keys.length,
      deferredS3CleanupKeys: failedS3Keys.length
    };
  }

  private async waitForJobToStop(jobId: string) {
    const deadline = Date.now() + 15_000;

    while (Date.now() < deadline) {
      const current = await this.prisma.bookUploadJob.findUnique({
        where: { id: jobId }
      });
      if (!current) {
        throw new NotFoundException('Job not found');
      }
      if (current.status !== UploadJobStatus.PROCESSING && current.status !== UploadJobStatus.PENDING) {
        return current;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    throw new ConflictException('Delete requested. Waiting for worker to stop current OCR requests.');
  }

  async rebuildBookStructure(user: UserContext, bookId: string) {
    await this.assertBookWritable(user, bookId);

    const sourceJob = await this.findLatestCompletedSourceJob(bookId);

    if (!sourceJob) {
      throw new BadRequestException('LLM 구조 정리를 실행할 OCR 결과가 없습니다.');
    }

    const modelId = await this.systemService.resolveDefaultLlmModel();
    if (!modelId) {
      throw new BadRequestException('LLM 후처리 모델이 설정되지 않았습니다.');
    }

    const pages = await this.prisma.bookPage.findMany({
      where: {
        jobId: sourceJob.id,
        status: 'COMPLETED'
      },
      orderBy: { pageOrder: 'asc' },
      select: {
        pageOrder: true,
        sourcePath: true,
        text: true
      }
    });

    const pageOutputs = pages
      .map((page) => ({
        pageOrder: page.pageOrder,
        sourcePath: page.sourcePath,
        markdown: page.text?.trim() ?? ''
      }))
      .filter((page) => page.markdown.length > 0);

    if (pageOutputs.length === 0) {
      throw new BadRequestException('구조 정리에 사용할 OCR 텍스트가 없습니다.');
    }

    const currentTask = await this.readSingleLlmTaskStatus(sourceJob.id, 'STRUCTURE');
    if (currentTask.state === 'RUNNING' && this.hasActiveBackgroundOperation(`structure:${sourceJob.id}`)) {
      return {
        accepted: true,
        bookId,
        sourceJobId: sourceJob.id,
        modelId,
        task: currentTask
      };
    }

    await this.writeLlmTaskStatus(sourceJob.id, 'STRUCTURE', {
      state: 'RUNNING',
      label: '구조 정리 준비 중',
      processed: 0,
      total: 4,
      modelId,
      message: 'OCR 결과를 읽고 있습니다.'
    });

    void this.runBackgroundOperation(`structure:${sourceJob.id}`, async () => {
      try {
        await this.writeLlmTaskStatus(sourceJob.id, 'STRUCTURE', {
          state: 'RUNNING',
          label: '목차 초안 추출 중',
          processed: 1,
          total: 4,
          modelId,
          message: `${pageOutputs.length}페이지에서 초안을 생성합니다.`
        });
        const draft = await this.extractOutlineWithLlm(modelId, pageOutputs);

        await this.writeLlmTaskStatus(sourceJob.id, 'STRUCTURE', {
          state: 'RUNNING',
          label: '시작 페이지 판정 중',
          processed: 2,
          total: 4,
          modelId,
          message: '대단원/소단원 시작점을 판정합니다.'
        });
        const outline = await this.resolveOutlineStartsWithLlm(modelId, pageOutputs, draft);

        await this.writeLlmTaskStatus(sourceJob.id, 'STRUCTURE', {
          state: 'RUNNING',
          label: '문서 구조 생성 중',
          processed: 3,
          total: 4,
          modelId,
          message: '챕터 문서를 재구성합니다.'
        });
        const structuredBook = buildStructuredBookDocuments(bookId, pageOutputs, outline, draft.tocPageOrders);
        const existingChapterCount = await this.prisma.bookChapter.count({ where: { bookId } });
        validateStructuredBookDraft(structuredBook, draft);
        validateStructureAgainstExisting(structuredBook, existingChapterCount);

        await this.writeLlmTaskStatus(sourceJob.id, 'STRUCTURE', {
          state: 'RUNNING',
          label: '저장 중',
          processed: 4,
          total: 4,
          modelId,
          message: `챕터 ${structuredBook.chapters.length}개를 저장합니다.`
        });
        await this.persistStructuredBook(bookId, sourceJob.id, structuredBook);
        await this.createJobEvent(sourceJob.id, 'STRUCTURE_REBUILT', {
          modelId,
          chapters: structuredBook.chapters.length,
          pages: pageOutputs.length
        });
        await this.writeLlmTaskStatus(sourceJob.id, 'STRUCTURE', {
          state: 'COMPLETED',
          label: '구조 정리 완료',
          processed: 4,
          total: 4,
          modelId,
          message: `챕터 ${structuredBook.chapters.length}개를 생성했습니다.`
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`LLM structure rebuild failed for book ${bookId}: ${message}`);
        await this.writeLlmTaskStatus(sourceJob.id, 'STRUCTURE', {
          state: 'FAILED',
          label: '구조 정리 실패',
          processed: 0,
          total: 4,
          modelId,
          message
        });
      }
    });

    return {
      accepted: true,
      bookId,
      sourceJobId: sourceJob.id,
      modelId,
      task: {
        state: 'RUNNING',
        label: '구조 정리 준비 중',
        processed: 0,
        total: 4,
        modelId,
        message: 'OCR 결과를 읽고 있습니다.'
      }
    };
  }

  async repairBookMarkdown(user: UserContext, bookId: string) {
    await this.assertBookWritable(user, bookId);

    const sourceJob = await this.findLatestCompletedSourceJob(bookId);
    if (!sourceJob) {
      throw new BadRequestException('Markdown/LaTeX 복구를 실행할 OCR 결과가 없습니다.');
    }

    const modelId = await this.systemService.resolveDefaultLlmModel();
    if (!modelId) {
      throw new BadRequestException('LLM 후처리 모델이 설정되지 않았습니다.');
    }

    const pages = await this.prisma.bookPage.findMany({
      where: {
        jobId: sourceJob.id,
        status: 'COMPLETED'
      },
      orderBy: { pageOrder: 'asc' },
      select: {
        pageOrder: true,
        sourcePath: true,
        text: true,
        markdownKey: true
      }
    });

    const pageOutputs = pages
      .map((page) => ({
        pageOrder: page.pageOrder,
        sourcePath: page.sourcePath,
        markdown: page.text?.trim() ?? ''
      }))
      .filter((page) => page.markdown.length > 0);
    const pageRowByOrder = new Map(pages.map((page) => [page.pageOrder, page]));

    if (pageOutputs.length === 0) {
      throw new BadRequestException('복구할 OCR 텍스트가 없습니다.');
    }

    const targetedPages = pageOutputs.filter((page) => needsMarkdownRepair(page.markdown)).length;
    const currentTask = await this.readSingleLlmTaskStatus(sourceJob.id, 'REPAIR');
    if (currentTask.state === 'RUNNING' && this.hasActiveBackgroundOperation(`repair:${sourceJob.id}`)) {
      return {
        accepted: true,
        bookId,
        sourceJobId: sourceJob.id,
        modelId,
        task: currentTask
      };
    }

    const runId = randomUUID();
    const operationKey = `repair:${sourceJob.id}`;
    const controller = new AbortController();
    let latestProcessed = 0;
    await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
      state: 'RUNNING',
      label: '수식 복구 준비 중',
      processed: 0,
      total: Math.max(targetedPages, 1),
      modelId,
      message: targetedPages > 0 ? `${targetedPages}개 페이지의 수식 구간을 검사합니다.` : '복구가 필요한 수식 구간을 찾는 중입니다.',
      runId
    });

    this.llmAbortControllers.set(operationKey, controller);
    void this.runBackgroundOperation(operationKey, async () => {
      try {
        const repairResult = await this.repairPageMarkdownsWithLlm(sourceJob.id, runId, modelId, pageOutputs, controller.signal, async (progress) => {
          latestProcessed = progress.processed;
          const phaseMessage =
            progress.phase === 'started'
              ? `페이지 ${progress.pageOrder} 복구 중`
              : progress.phase === 'completed'
                ? `페이지 ${progress.pageOrder} 복구 완료`
                : progress.phase === 'failed'
                  ? `페이지 ${progress.pageOrder} 복구 실패`
                  : `페이지 ${progress.pageOrder} 복구 불필요`;
          await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
            state: 'RUNNING',
            label: '수식/Markdown 복구 중',
            processed: progress.processed,
            total: Math.max(progress.total, 1),
            modelId,
            message: phaseMessage,
            runId
          });
        });

        const changedPages = repairResult.pages
          .map((page) => {
            const original = pageRowByOrder.get(page.pageOrder);
            const originalText = original?.text?.trim() ?? '';
            if (page.markdown === originalText) {
              return null;
            }
            return {
              pageOrder: page.pageOrder,
              text: original?.text ?? '',
              markdownKey: original?.markdownKey ?? null
            };
          })
          .filter((page): page is { pageOrder: number; text: string; markdownKey: string | null } => !!page);

        if (changedPages.length > 0) {
          const snapshotKey = `book/${bookId}/repair-backups/${sourceJob.id}/${Date.now()}.json`;
          await this.s3Service.putObject(
            snapshotKey,
            JSON.stringify(
              {
                pages: changedPages
              },
              null,
              2
            ),
            'application/json'
          );
          await this.createJobEvent(sourceJob.id, 'MARKDOWN_REPAIR_SNAPSHOT_CREATED', {
            backupKey: snapshotKey,
            pageCount: changedPages.length,
            createdAt: new Date().toISOString()
          });
        }
        const repairedPageByOrder = new Map(repairResult.pages.map((page) => [page.pageOrder, page]));

        for (const page of repairResult.pages) {
          await this.prisma.bookPage.update({
            where: {
              jobId_pageOrder: {
                jobId: sourceJob.id,
                pageOrder: page.pageOrder
              }
            },
            data: {
              text: page.markdown
            }
          });
        }

        for (const page of changedPages) {
          if (page.markdownKey) {
            const repaired = repairedPageByOrder.get(page.pageOrder);
            if (repaired) {
              await this.s3Service.putObject(page.markdownKey, repaired.markdown, 'text/markdown');
            }
          }
        }

        await this.rebuildStoredChapterMarkdowns(bookId, sourceJob.id);
        await this.createJobEvent(sourceJob.id, 'MARKDOWN_REPAIRED', {
          modelId,
          pages: repairResult.pages.length,
          repairedPages: repairResult.repairedCount,
          targetedPages: repairResult.targetedPages,
          failedPages: repairResult.failedPages,
          runId
        });
        await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
          state: repairResult.failedPages > 0 ? 'FAILED' : 'COMPLETED',
          label: repairResult.failedPages > 0 ? '수식/Markdown 복구 일부 실패' : '수식/Markdown 복구 완료',
          processed: Math.max(repairResult.targetedPages, 1),
          total: Math.max(repairResult.targetedPages, 1),
          modelId,
          message:
            repairResult.targetedPages > 0
              ? `${repairResult.repairedCount}개 페이지 수정, ${repairResult.failedPages}개 실패`
              : '복구가 필요한 수식 구간이 없었습니다.',
          runId
        });
      } catch (error) {
        if (isRepairCancelledError(error)) {
          await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
            state: 'CANCELED',
            label: '수식/Markdown 복구 중단됨',
            processed: latestProcessed,
            total: Math.max(targetedPages, 1),
            modelId,
            message: '사용자 요청 또는 서버 상태 정리로 복구 작업이 중단되었습니다.',
            runId
          });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`LLM markdown repair failed for book ${bookId}: ${message}`);
        await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
          state: 'FAILED',
          label: '수식/Markdown 복구 실패',
          processed: 0,
          total: Math.max(targetedPages, 1),
          modelId,
          message,
          runId
        });
      } finally {
        this.llmAbortControllers.delete(operationKey);
      }
    });

    return {
      accepted: true,
      bookId,
      sourceJobId: sourceJob.id,
      modelId,
      task: {
        state: 'RUNNING',
        label: '수식 복구 준비 중',
        processed: 0,
        total: Math.max(targetedPages, 1),
        modelId,
        message: targetedPages > 0 ? `${targetedPages}개 페이지의 수식 구간을 검사합니다.` : '복구가 필요한 수식 구간을 찾는 중입니다.'
      }
    };
  }

  async stopRepairMarkdown(user: UserContext, bookId: string) {
    await this.assertBookWritable(user, bookId);

    const sourceJob = await this.findLatestCompletedSourceJob(bookId);
    if (!sourceJob) {
      throw new BadRequestException('중단할 복구 작업이 없습니다.');
    }

    const currentTask = await this.readSingleLlmTaskStatus(sourceJob.id, 'REPAIR');
    if (currentTask.state !== 'RUNNING') {
      return {
        accepted: false,
        sourceJobId: sourceJob.id,
        task: currentTask
      };
    }

    const operationKey = `repair:${sourceJob.id}`;
    const controller = this.llmAbortControllers.get(operationKey);
    if (controller) {
      const latestPageEvents = await this.prisma.jobEvent.findMany({
        where: {
          jobId: sourceJob.id,
          type: 'LLM_REPAIR_PAGE_STATUS'
        },
        orderBy: { createdAt: 'desc' },
        select: { payload: true }
      });
      const seenPages = new Set<number>();
      for (const event of latestPageEvents) {
        const payload = (event.payload ?? {}) as {
          runId?: string;
          pageOrder?: number;
          sourcePath?: string;
          status?: RepairPageStatusView['status'];
          attempt?: number;
          maxAttempts?: number;
        };
        if (typeof payload.pageOrder !== 'number' || seenPages.has(payload.pageOrder)) {
          continue;
        }
        seenPages.add(payload.pageOrder);
        if (payload.status !== 'RUNNING') {
          continue;
        }
        await this.createJobEvent(sourceJob.id, 'LLM_REPAIR_PAGE_STATUS', {
          runId: payload.runId,
          pageOrder: payload.pageOrder,
          sourcePath: payload.sourcePath,
          status: 'CANCELED',
          attempt: typeof payload.attempt === 'number' ? payload.attempt : 0,
          maxAttempts: typeof payload.maxAttempts === 'number' ? payload.maxAttempts : MAX_REPAIR_ATTEMPTS,
          message: '사용자 요청으로 복구 작업이 중단되었습니다.',
          streamText: ''
        });
      }
      await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
        state: 'CANCELED',
        label: '수식/Markdown 복구 중단 요청됨',
        processed: currentTask.processed,
        total: currentTask.total,
        modelId: currentTask.modelId,
        message: '현재 복구 요청을 중단하는 중입니다.'
      });
      controller.abort(new RepairCancelledError('사용자 요청으로 복구 작업이 중단되었습니다.'));
      return {
        accepted: true,
        sourceJobId: sourceJob.id,
        task: {
          ...currentTask,
          state: 'CANCELED' as const,
          label: '수식/Markdown 복구 중단 요청됨',
          message: '현재 복구 요청을 중단하는 중입니다.'
        }
      };
    }

    await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
      state: 'CANCELED',
      label: '수식/Markdown 복구 중단됨',
      processed: currentTask.processed,
      total: currentTask.total,
      modelId: currentTask.modelId,
      message: '실행 중 상태가 stale로 판단되어 중단 처리되었습니다.'
    });

    return {
      accepted: true,
      sourceJobId: sourceJob.id,
      task: {
        ...currentTask,
        state: 'CANCELED' as const,
        label: '수식/Markdown 복구 중단됨',
        message: '실행 중 상태가 stale로 판단되어 중단 처리되었습니다.'
      }
    };
  }

  async restoreMarkdownRepair(user: UserContext, bookId: string) {
    await this.assertBookWritable(user, bookId);

    const sourceJob = await this.findLatestCompletedSourceJob(bookId);
    if (!sourceJob) {
      throw new BadRequestException('복원할 OCR 결과가 없습니다.');
    }

    const snapshot = await this.findLatestRepairSnapshot(sourceJob.id);
    if (!snapshot) {
      throw new BadRequestException('되돌릴 수 있는 수식 복구 스냅샷이 없습니다.');
    }

    const currentTask = await this.readSingleLlmTaskStatus(sourceJob.id, 'RESTORE');
    if (currentTask.state === 'RUNNING' && this.hasActiveBackgroundOperation(`restore:${sourceJob.id}`)) {
      return {
        accepted: true,
        bookId,
        sourceJobId: sourceJob.id,
        task: currentTask
      };
    }

    await this.writeLlmTaskStatus(sourceJob.id, 'RESTORE', {
      state: 'RUNNING',
      label: '복구 이전 상태로 되돌리는 중',
      processed: 0,
      total: Math.max(snapshot.pageCount, 1),
      message: `${snapshot.pageCount}개 페이지를 복원합니다.`
    });

    void this.runBackgroundOperation(`restore:${sourceJob.id}`, async () => {
      try {
        const buffer = await this.s3Service.getObject(snapshot.backupKey);
        const backup = JSON.parse(buffer.toString('utf8')) as {
          pages?: Array<{ pageOrder?: number; text?: string | null; markdownKey?: string | null }>;
        };
        const pages = (backup.pages ?? []).filter(
          (page): page is { pageOrder: number; text: string; markdownKey?: string | null } =>
            typeof page.pageOrder === 'number' && typeof page.text === 'string'
        );

        let processed = 0;
        for (const page of pages) {
          await this.prisma.bookPage.update({
            where: {
              jobId_pageOrder: {
                jobId: sourceJob.id,
                pageOrder: page.pageOrder
              }
            },
            data: {
              text: page.text
            }
          });

          if (page.markdownKey) {
            await this.s3Service.putObject(page.markdownKey, page.text, 'text/markdown');
          }

          processed += 1;
          await this.writeLlmTaskStatus(sourceJob.id, 'RESTORE', {
            state: 'RUNNING',
            label: '복구 이전 상태로 되돌리는 중',
            processed,
            total: Math.max(pages.length, 1),
            message: `페이지 ${page.pageOrder} 복원 중`
          });
        }

        await this.rebuildStoredChapterMarkdowns(bookId, sourceJob.id);
        await this.createJobEvent(sourceJob.id, 'MARKDOWN_RESTORE_COMPLETED', {
          backupKey: snapshot.backupKey,
          restoredPages: pages.length
        });
        await this.writeLlmTaskStatus(sourceJob.id, 'RESTORE', {
          state: 'COMPLETED',
          label: '복구 이전 상태로 되돌리기 완료',
          processed: Math.max(pages.length, 1),
          total: Math.max(pages.length, 1),
          message: `${pages.length}개 페이지를 복원했습니다.`
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Markdown repair restore failed for book ${bookId}: ${message}`);
        await this.writeLlmTaskStatus(sourceJob.id, 'RESTORE', {
          state: 'FAILED',
          label: '복원 실패',
          processed: 0,
          total: Math.max(snapshot.pageCount, 1),
          message
        });
      }
    });

    return {
      accepted: true,
      bookId,
      sourceJobId: sourceJob.id,
      task: {
        state: 'RUNNING',
        label: '복구 이전 상태로 되돌리는 중',
        processed: 0,
        total: Math.max(snapshot.pageCount, 1),
        message: `${snapshot.pageCount}개 페이지를 복원합니다.`
      }
    };
  }

  async assertBookWritable(user: UserContext, bookId: string) {
    const book = await this.prisma.book.findUnique({ where: { id: bookId } });
    if (!book) {
      throw new NotFoundException('Book not found');
    }
    if (user.role !== UserRole.ADMIN && book.ownerId !== user.sub) {
      throw new ForbiddenException('Access denied');
    }
    return book;
  }

  private async assertJobWritable(user: UserContext, bookId: string, jobId: string) {
    await this.assertBookWritable(user, bookId);
    const job = await this.prisma.bookUploadJob.findUnique({ where: { id: jobId } });
    if (!job || job.bookId !== bookId) {
      throw new NotFoundException('Upload job not found');
    }
    return job;
  }

  private findLatestCompletedSourceJob(bookId: string) {
    return this.prisma.bookUploadJob.findFirst({
      where: {
        bookId,
        type: { in: ['ZIP', 'IMAGES'] },
        pages: {
          some: {
            status: 'COMPLETED'
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
  }

  private async createJobEvent(jobId: string, type: string, payload: Record<string, unknown>) {
    try {
      await this.withPrismaRetry(
        () =>
          this.prisma.jobEvent.create({
            data: {
              jobId,
              type,
              payload: sanitizeJsonRecord(payload) as Prisma.JsonObject
            }
          }),
        `jobEvent.create(${type})`
      );
    } catch (error) {
      this.logger.warn(`Job event ${type} for ${jobId} was dropped after DB retry exhaustion: ${formatErrorMessage(error)}`);
    }
  }

  private async resolveSourceJobModelId(jobId: string): Promise<string | null> {
    const events = await this.prisma.jobEvent.findMany({
      where: {
        jobId,
        type: {
          in: ['JOB_STARTED', 'JOB_ENQUEUED', 'JOB_RESTARTED']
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

  private async readFailureSummariesForJobs(jobIds: string[]) {
    const grouped = new Map<string, UploadJobFailureSummary[]>();
    if (jobIds.length === 0) {
      return grouped;
    }

    const failedPages = await this.prisma.bookPage.findMany({
      where: {
        jobId: { in: jobIds },
        status: 'FAILED'
      },
      orderBy: [{ jobId: 'asc' }, { pageOrder: 'asc' }],
      select: {
        jobId: true,
        pageOrder: true,
        sourcePath: true,
        text: true
      }
    });

    for (const page of failedPages) {
      const current = grouped.get(page.jobId) ?? [];
      if (current.length >= 5) {
        continue;
      }
      current.push({
        pageOrder: page.pageOrder,
        sourcePath: page.sourcePath,
        reason: this.normalizeFailureReason(page.text)
      });
      grouped.set(page.jobId, current);
    }

    const missingJobIds = jobIds.filter((jobId) => !grouped.has(jobId));
    if (missingJobIds.length === 0) {
      return grouped;
    }

    const events = await this.prisma.jobEvent.findMany({
      where: {
        jobId: { in: missingJobIds },
        type: { in: ['JOB_FAILED', 'MODEL_UNAVAILABLE', 'MODEL_WARMUP_FAILED'] }
      },
      orderBy: { createdAt: 'desc' }
    });

    for (const event of events) {
      if (grouped.has(event.jobId)) {
        continue;
      }
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const reason =
        typeof payload.error === 'string'
          ? payload.error
          : typeof payload.reason === 'string'
            ? payload.reason
            : typeof payload.message === 'string'
              ? payload.message
              : typeof payload.status === 'number'
                ? `status ${payload.status}`
                : event.type;
      grouped.set(event.jobId, [
        {
          pageOrder: typeof payload.pageOrder === 'number' ? payload.pageOrder : null,
          sourcePath: typeof payload.sourcePath === 'string' ? payload.sourcePath : null,
          reason: this.normalizeFailureReason(reason)
        }
      ]);
    }

    return grouped;
  }

  private normalizeFailureReason(input: string | null | undefined) {
    const text = (input ?? '').trim();
    if (!text) {
      return '알 수 없는 오류';
    }
    return text.replace(/\s+/g, ' ').slice(0, 240);
  }

  private async repairPageMarkdownsWithLlm(
    sourceJobId: string,
    runId: string,
    modelId: string,
    pages: PageOcrOutput[],
    signal: AbortSignal,
    onProgress?: (progress: { processed: number; total: number; pageOrder: number; phase: 'started' | 'completed' | 'failed' | 'skipped' }) => Promise<void> | void
  ): Promise<{ pages: PageOcrOutput[]; repairedCount: number; targetedPages: number; failedPages: number }> {
    const pageStates = pages.map((page) => ({
      page,
      originalMarkdown: page.markdown,
      currentMarkdown: normalizeMarkdownForRepair(page.markdown),
      targeted: needsMarkdownRepair(page.markdown),
      done: false,
      success: false,
      finalMessage: '복구 실패',
      finalAttempt: 0,
      streamText: ''
    }));
    const targetedPages = pageStates.filter((state) => state.targeted);
    let processed = 0;
    let repairedCount = 0;
    let failedPages = 0;
    const pendingQueue = [...targetedPages];
    const activeFinalizations = new Set<Promise<void>>();

    for (const state of pageStates) {
      if (state.targeted) {
        continue;
      }
      state.done = true;
      state.success = true;
      state.finalMessage = '복구 불필요';
      await onProgress?.({
        processed,
        total: targetedPages.length,
        pageOrder: state.page.pageOrder,
        phase: 'skipped'
      });
      await this.writeRepairPageStatus(sourceJobId, runId, state.page, 'SKIPPED', 0, MAX_REPAIR_ATTEMPTS, state.finalMessage);
    }

    const finalizeAttempt = (state: (typeof pageStates)[number], attempt: number, candidateMarkdown: string | null, errorMessage?: string) => {
      const promise = (async () => {
        if (candidateMarkdown != null) {
          state.currentMarkdown = candidateMarkdown;
        }

        const validationAfter = validateMarkdownMathRenderability(state.currentMarkdown);
        if (validationAfter.ok) {
          state.done = true;
          state.success = true;
          state.finalMessage = attempt === 1 ? '검증 완료 (1회)' : `검증 완료 (${attempt}회)`;
          processed += 1;
          await onProgress?.({
            processed,
            total: targetedPages.length,
            pageOrder: state.page.pageOrder,
            phase: 'completed'
          });
          await this.writeRepairPageStatus(
            sourceJobId,
            runId,
            state.page,
            'COMPLETED',
            attempt,
            MAX_REPAIR_ATTEMPTS,
            state.finalMessage,
            state.streamText
          );
          return;
        }

        state.finalMessage = validationAfter.issues[0] ?? errorMessage ?? state.finalMessage ?? '렌더 검증 실패';
        if (attempt >= MAX_REPAIR_ATTEMPTS) {
          state.done = true;
          state.success = false;
          failedPages += 1;
          processed += 1;
          await onProgress?.({
            processed,
            total: targetedPages.length,
            pageOrder: state.page.pageOrder,
            phase: 'failed'
          });
          await this.writeRepairPageStatus(
            sourceJobId,
            runId,
            state.page,
            'FAILED',
            attempt,
            MAX_REPAIR_ATTEMPTS,
            state.finalMessage,
            state.streamText
          );
          return;
        }

        pendingQueue.push(state);
        await this.writeRepairPageStatus(
          sourceJobId,
          runId,
          state.page,
          'PENDING',
          attempt,
          MAX_REPAIR_ATTEMPTS,
          `재시도 대기: ${state.finalMessage}`,
          state.streamText
        );
      })().finally(() => {
        activeFinalizations.delete(promise);
      });
      activeFinalizations.add(promise);
    };

    while (pendingQueue.length > 0 || activeFinalizations.size > 0) {
      throwIfRepairCancelled(signal);

      if (pendingQueue.length === 0) {
        await Promise.race(activeFinalizations);
        continue;
      }

      const state = pendingQueue.shift();
      if (!state || state.done) {
        continue;
      }

      const attempt = state.finalAttempt + 1;
      state.finalAttempt = attempt;
      state.streamText = '응답 대기 중...';
      await this.writeRepairPageStatus(
        sourceJobId,
        runId,
        state.page,
        'RUNNING',
        attempt,
        MAX_REPAIR_ATTEMPTS,
        `복구 시도 ${attempt}/${MAX_REPAIR_ATTEMPTS}`,
        state.streamText
      );
      await onProgress?.({
        processed,
        total: targetedPages.length,
        pageOrder: state.page.pageOrder,
        phase: 'started'
      });

      const validationBefore = validateMarkdownMathRenderability(state.currentMarkdown);
      if (validationBefore.ok) {
        state.done = true;
        state.success = true;
        state.finalMessage = attempt === 1 ? '로컬 정규화로 검증 완료' : `검증 완료 (${attempt}회)`;
        processed += 1;
        await onProgress?.({
          processed,
          total: targetedPages.length,
          pageOrder: state.page.pageOrder,
          phase: 'completed'
        });
        await this.writeRepairPageStatus(sourceJobId, runId, state.page, 'COMPLETED', attempt, MAX_REPAIR_ATTEMPTS, state.finalMessage);
        continue;
      }

      let lastStreamWriteAt = 0;
      let latestStreamText = state.streamText;
      const writeStreamProgress = async (streamText: string, force = false) => {
        latestStreamText = streamText;
        const now = Date.now();
        if (!force && now - lastStreamWriteAt < REPAIR_STREAM_WRITE_INTERVAL_MS) {
          return;
        }
        lastStreamWriteAt = now;
        state.streamText = latestStreamText;
        await this.writeRepairPageStatus(
          sourceJobId,
          runId,
          state.page,
          'RUNNING',
          attempt,
          MAX_REPAIR_ATTEMPTS,
          `복구 시도 ${attempt}/${MAX_REPAIR_ATTEMPTS}`,
          latestStreamText
        );
      };

      try {
        const repairedMarkdown = await this.repairMaskedMathSegmentsWithLlm(
          modelId,
          state.page,
          state.currentMarkdown,
          validationBefore.issues,
          signal,
          async (streamText) => {
            await writeStreamProgress(streamText);
          }
        );
        await writeStreamProgress(latestStreamText, true);
        finalizeAttempt(state, attempt, repairedMarkdown);
      } catch (error) {
        state.finalMessage = error instanceof Error ? error.message : String(error);
        await writeStreamProgress(latestStreamText, true);
        finalizeAttempt(state, attempt, null, state.finalMessage);
      }
    }

    if (activeFinalizations.size > 0) {
      await Promise.all([...activeFinalizations]);
    }

    const repairedPages = pageStates.map((state) => ({
      ...state.page,
      markdown: state.currentMarkdown
    }));
    repairedCount = pageStates.filter((state) => state.success && state.currentMarkdown !== state.originalMarkdown).length;

    return {
      pages: repairedPages,
      repairedCount,
      targetedPages: targetedPages.length,
      failedPages
    };
  }

  private async extractOutlineWithLlm(modelId: string, pages: PageOcrOutput[]): Promise<OutlineDraft> {
    const localOutline = extractOutlineFromLocalToc(pages);
    if (localOutline.chapters.length >= 5) {
      this.logger.log(`Using local TOC outline directly (${localOutline.chapters.length} chapters detected).`);
      return localOutline;
    }

    const summaries = pages.map((page) => ({
      pageOrder: page.pageOrder,
      headings: extractHeadings(page.markdown)
        .slice(0, 8)
        .map((heading) => `${'#'.repeat(Math.min(heading.level, 4))} ${heading.title}`),
      preview: summarizeMarkdownForStructure(page.markdown, 900)
    }));

    const prompt = [
      'You are analyzing OCR output from a textbook.',
      'Return only the final JSON object. Do not reveal reasoning, analysis, or scratchpad.',
      'First identify front matter, table-of-contents pages, and the canonical body outline.',
      'Front matter includes foreword, preface, author note, introduction note, how to use this book, acknowledgements, and similar pages before the main body.',
      'Do not include table of contents itself as a chapter.',
      'For body chapters, use the canonical titles from table of contents if present.',
      'Do NOT treat examples, exercises, quizzes, summaries, notes, appendices mentioned in running text, or theorem labels as sub chapters.',
      'Return strict JSON only with this schema:',
      '{"tocPageOrders":[2,3],"frontMatter":[{"title":"머리말"}],"chapters":[{"majorTitle":"극한","subTitle":"함수의 극한","tocLocator":12}]}',
      'Rules:',
      '- frontMatter is ordered.',
      '- chapters is ordered by reading order.',
      '- If table of contents is absent, infer the best possible outline from actual headings.',
      '- majorTitle and subTitle must be concise.',
      '- Prefer the locally parsed TOC hint when it looks plausible.',
      '- Do not output reasoning, chain-of-thought, analysis, <think>, or reasoning_content.',
      '- If uncertain, return empty arrays or the safest valid JSON structure instead of commentary.',
      '',
      JSON.stringify({ localTocHint: localOutline }),
      '',
      JSON.stringify({ pages: summaries })
    ].join('\n');

    let response = '';
    try {
      response = await this.callOcrModel(modelId, [
        {
          role: 'system',
          content:
            'Return strict JSON only. Final answer only. No reasoning, no chain-of-thought, no analysis, no <think>, no reasoning_content, no markdown fences, no explanations.'
        },
        {
          role: 'user',
          content: prompt
        }
      ]);
    } catch (error) {
      if (localOutline.chapters.length >= 5) {
        this.logger.warn(`LLM outline draft fallback to local TOC: ${String(error)}`);
        return localOutline;
      }
      throw error;
    }

    const parsed = parseJsonObject<{
      tocPageOrders?: number[];
      frontMatter?: Array<{ title?: string | null }>;
      chapters?: Array<{ majorTitle?: string | null; subTitle?: string | null; tocLocator?: number | null }>;
    }>(response);

    if (!parsed) {
      throw new BadRequestException('LLM 목차 초안 응답을 해석하지 못했습니다.');
    }

    const frontMatterEntries = asObjectArray<{ title?: string | null }>(parsed.frontMatter);
    const chapterEntries = asObjectArray<{ majorTitle?: string | null; subTitle?: string | null; tocLocator?: number | null }>(
      parsed.chapters
    );
    const tocPageOrders = Array.isArray(parsed.tocPageOrders) ? parsed.tocPageOrders : [];

    const frontMatter = frontMatterEntries
      .map((entry) => normalizeTitle(entry.title ?? ''))
      .filter(Boolean)
      .filter((title, index, arr) => arr.indexOf(title) === index)
      .map((title) => ({ title }));

    const parsedChapters = chapterEntries
      .map((entry) => ({
        majorTitle: normalizeTitle(entry.majorTitle ?? ''),
        subTitle: normalizeTitle(entry.subTitle ?? ''),
        tocLocator: typeof entry.tocLocator === 'number' && Number.isFinite(entry.tocLocator) ? Math.floor(entry.tocLocator) : null
      }))
      .filter((entry) => entry.majorTitle && entry.subTitle)
      .filter(
        (entry, index, arr) =>
          arr.findIndex((candidate) => candidate.majorTitle === entry.majorTitle && candidate.subTitle === entry.subTitle) === index
      );

    const chapters =
      localOutline.chapters.length >= 5 &&
      (parsedChapters.length === 0 || parsedChapters.length < Math.ceil(localOutline.chapters.length * 0.4))
        ? localOutline.chapters
        : parsedChapters;

    const mergedFrontMatter = dedupeTitles([
      ...frontMatter.map((entry) => entry.title),
      ...localOutline.frontMatter.map((entry) => entry.title)
    ]).map((title) => ({ title }));

    const mergedTocPageOrders = dedupeNumbers([...tocPageOrders, ...localOutline.tocPageOrders]);

    if (mergedFrontMatter.length === 0 && chapters.length === 0) {
      throw new BadRequestException('LLM 목차 초안에서 유효한 구조를 찾지 못했습니다.');
    }

    return {
      tocPageOrders: mergedTocPageOrders.filter((pageOrder) => Number.isInteger(pageOrder) && pageOrder > 0),
      frontMatter: mergedFrontMatter,
      chapters
    };
  }

  private async resolveOutlineStartsWithLlm(
    modelId: string,
    pages: PageOcrOutput[],
    draft: OutlineDraft
  ): Promise<PlannedChapterOutlineEntry[]> {
    const localPlan = resolveOutlineStartsLocally(pages, draft);
    const localBodyStarts = localPlan.filter(
      (entry) => entry.chapterType === ChapterType.BODY && entry.startPage != null
    ).length;
    const hasTocLocators = draft.chapters.some((entry) => entry.tocLocator != null);
    const localDirectResolutionThreshold =
      draft.chapters.length >= 10
        ? Math.ceil(draft.chapters.length * 0.6)
        : Math.max(2, draft.chapters.length - 1);

    if (hasTocLocators && localBodyStarts >= localDirectResolutionThreshold) {
      this.logger.log(`Using TOC locator mapping directly (${localBodyStarts} body starts resolved).`);
      return localPlan;
    }
    if (draft.chapters.length >= 5 && localBodyStarts >= Math.ceil(draft.chapters.length * 0.4)) {
      this.logger.log(
        `Using local start-page resolution directly (${localBodyStarts}/${draft.chapters.length} body starts resolved).`
      );
      return localPlan;
    }

    const candidates = buildCandidateMatches(pages, draft, new Set(draft.tocPageOrders));
    const prompt = [
      'You are verifying whether a matched title occurrence is the real section start or just a mention.',
      'Return only the final JSON object. Do not reveal reasoning, analysis, or scratchpad.',
      'Use the canonical outline below and candidate OCR snippets.',
      'Classify starts carefully.',
      'A real start usually appears as a heading or page-top title and should not be just a reference inside body text.',
      'Candidates marked with toc-page are from table-of-contents pages and should not be used as real content starts.',
      'Examples, example problems, exercises, summaries, notes, and theorem labels are not sub chapter starts.',
      'Front matter items can appear before the first main chapter.',
      'Return strict JSON only with this schema:',
      '{"entries":[{"chapterType":"FRONT_MATTER","title":"머리말","majorTitle":"","subTitle":"","startPage":1},{"chapterType":"BODY","title":"극한 / 함수의 극한","majorTitle":"극한","subTitle":"함수의 극한","startPage":12}]}',
      'Do not output reasoning, chain-of-thought, analysis, <think>, or reasoning_content.',
      'If uncertain, return null startPage values in valid JSON rather than commentary.',
      '',
      JSON.stringify({ candidates })
    ].join('\n');

    let response = '';
    try {
      response = await this.callOcrModel(modelId, [
        {
          role: 'system',
          content:
            'Return strict JSON only. Final answer only. No reasoning, no chain-of-thought, no analysis, no <think>, no reasoning_content, no markdown fences, no explanations.'
        },
        {
          role: 'user',
          content: prompt
        }
      ]);
    } catch (error) {
      this.logger.warn(`LLM start-page resolution fallback to local matching: ${String(error)}`);
      return localPlan;
    }

    const parsed = parseJsonObject<{
      entries?: Array<{
        chapterType?: ChapterType | string;
        title?: string | null;
        majorTitle?: string | null;
        subTitle?: string | null;
        tocLocator?: number | null;
        startPage?: number | null;
      }>;
    }>(response);

    const entries = asObjectArray<{
      chapterType?: ChapterType | string;
      title?: string | null;
      majorTitle?: string | null;
      subTitle?: string | null;
      tocLocator?: number | null;
      startPage?: number | null;
    }>(parsed?.entries);
    if (entries.length === 0) {
      this.logger.warn('LLM start-page resolution returned no iterable entries, falling back to local matching.');
      return localPlan;
    }

    const plan: PlannedChapterOutlineEntry[] = [];
    for (const entry of entries) {
      const chapterType = entry.chapterType === 'FRONT_MATTER' ? ChapterType.FRONT_MATTER : ChapterType.BODY;
      const title = normalizeTitle(entry.title ?? '');
      const majorTitle = normalizeTitle(entry.majorTitle ?? '');
      const subTitle = normalizeTitle(entry.subTitle ?? '');
      const tocLocator =
        entry.tocLocator == null || !Number.isFinite(Number(entry.tocLocator)) ? null : Math.floor(Number(entry.tocLocator));
      const startPage =
        entry.startPage == null || entry.startPage === 0 ? null : Number.isInteger(entry.startPage) ? entry.startPage : null;

      if (chapterType === ChapterType.FRONT_MATTER) {
        if (!title) {
          continue;
        }
        if (plan.some((candidate) => candidate.chapterType === chapterType && candidate.title === title)) {
          continue;
        }
        plan.push({
          chapterType,
          title,
          majorTitle: '',
          subTitle: '',
          tocLocator: null,
          startPage
        });
        continue;
      }

      if (!majorTitle || !subTitle) {
        continue;
      }

      if (
        plan.some(
          (candidate) =>
            candidate.chapterType === ChapterType.BODY &&
            candidate.majorTitle === majorTitle &&
            candidate.subTitle === subTitle
        )
      ) {
        continue;
      }

      plan.push({
        chapterType: ChapterType.BODY,
        title: `${majorTitle} / ${subTitle}`,
        majorTitle,
        subTitle,
        tocLocator,
        startPage
      });
    }

    if (plan.length === 0) {
      return localPlan;
    }

    const normalized = normalizeResolvedPlan(plan, draft);
    const bodyStarts = normalized.filter((entry) => entry.chapterType === ChapterType.BODY && entry.startPage != null).length;
    if (draft.chapters.length >= 5 && bodyStarts < Math.ceil(draft.chapters.length * 0.25)) {
      this.logger.warn(`LLM start-page resolution produced too few body starts (${bodyStarts}/${draft.chapters.length}), falling back to local matching.`);
      return localPlan;
    }

    return normalized;
  }

  private async callOcrModel(
    modelId: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    signal?: AbortSignal
  ): Promise<string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (env.ocrApiKey) {
      headers.Authorization = `Bearer ${env.ocrApiKey}`;
    }

    const base = env.ocrBaseUrl.endsWith('/v1') ? env.ocrBaseUrl : `${env.ocrBaseUrl.replace(/\/$/, '')}/v1`;
    let response: Response;
    try {
      const requestSignal = signal ? AbortSignal.any([AbortSignal.timeout(120_000), signal]) : AbortSignal.timeout(120_000);
      response = await this.modelLock.runExclusive(() =>
        fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: modelId,
            temperature: 0,
            max_tokens: 4000,
            messages
          }),
          signal: requestSignal
        }),
        signal
      );
    } catch (error) {
      if (isRepairCancelledError(error) || (error instanceof Error && error.name === 'AbortError' && signal?.aborted)) {
        throw new RepairCancelledError('복구 작업이 중단되었습니다.');
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new BadRequestException('LLM 요청 시간 초과');
      }
      throw error;
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new BadRequestException(`LLM 구조 정리 요청 실패: ${response.status}${body ? ` - ${body.slice(0, 200)}` : ''}`);
    }

    const json = (await response.json()) as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string;
          reasoning_content?: string;
          provider_specific_fields?: {
            reasoning_content?: string;
          };
        };
      }>;
    };
    const firstChoice = json.choices?.[0];
    const message = firstChoice?.message;
    const content = sanitizeModelResponseContent(message?.content);
    if (!content) {
      const reasoning =
        message?.reasoning_content?.trim() ??
        message?.provider_specific_fields?.reasoning_content?.trim() ??
        '';
      if (reasoning) {
        throw new BadRequestException('LLM 후처리 응답에 reasoning만 있고 최종 content가 없습니다. thinking 비노출 모델을 사용하거나 후처리 모델을 변경하세요.');
      }
      throw new BadRequestException('LLM 구조 정리 응답이 비어 있습니다.');
    }
    return content;
  }

  private async callOcrModelStreaming(
    modelId: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    signal: AbortSignal,
    onStreamText?: (text: string) => Promise<void> | void
  ): Promise<string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (env.ocrApiKey) {
      headers.Authorization = `Bearer ${env.ocrApiKey}`;
    }

    const base = env.ocrBaseUrl.endsWith('/v1') ? env.ocrBaseUrl : `${env.ocrBaseUrl.replace(/\/$/, '')}/v1`;

    return this.modelLock.runExclusive(async () => {
      const requestSignal = AbortSignal.any([AbortSignal.timeout(120_000), signal]);
      let response: Response;
      try {
        response = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: modelId,
            temperature: 0,
            stream: true,
            messages
          }),
          signal: requestSignal
        });
      } catch (error) {
        if (isRepairCancelledError(error) || (error instanceof Error && error.name === 'AbortError' && signal.aborted)) {
          throw new RepairCancelledError('복구 작업이 중단되었습니다.');
        }
        if (error instanceof Error && error.name === 'TimeoutError') {
          throw new BadRequestException('LLM 요청 시간 초과');
        }
        throw error;
      }

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new BadRequestException(`LLM 구조 정리 요청 실패: ${response.status}${body ? ` - ${body.slice(0, 200)}` : ''}`);
      }

      if (!response.body) {
        throw new BadRequestException('LLM 스트리밍 응답 본문이 비어 있습니다.');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let rawContent = '';
      let rawReasoning = '';
      let sawReasoning = false;
      let lastEmitted = '';

      const emitPreview = async () => {
        const parts: string[] = [];
        if (rawReasoning.trim()) {
          parts.push(`[thinking]\n${rawReasoning.trim()}`);
        }
        const sanitizedContent = sanitizeModelMarkdownResponse(rawContent);
        if (sanitizedContent) {
          parts.push(`[final]\n${sanitizedContent}`);
        }
        const preview = parts.join('\n\n') || '응답 대기 중...';
        if (preview !== lastEmitted) {
          lastEmitted = preview;
          await onStreamText?.(preview);
        }
      };

      while (true) {
        throwIfRepairCancelled(signal);
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        let splitIndex = buffer.indexOf('\n\n');
        while (splitIndex >= 0) {
          const chunk = buffer.slice(0, splitIndex);
          buffer = buffer.slice(splitIndex + 2);

          for (const line of chunk.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) {
              continue;
            }

            const data = trimmed.slice(5).trim();
            if (!data || data === '[DONE]') {
              continue;
            }

            let parsed: {
              choices?: Array<{
                delta?: {
                  content?: string;
                  reasoning_content?: string;
                  provider_specific_fields?: { reasoning_content?: string };
                };
              }>;
            } | null = null;
            try {
              parsed = JSON.parse(data);
            } catch {
              continue;
            }

            const delta = parsed?.choices?.[0]?.delta;
            if (!delta) {
              continue;
            }

            const reasoningChunk =
              typeof delta.reasoning_content === 'string'
                ? delta.reasoning_content
                : typeof delta.provider_specific_fields?.reasoning_content === 'string'
                  ? delta.provider_specific_fields.reasoning_content
                  : '';
            if (reasoningChunk) {
              sawReasoning = true;
              rawReasoning += reasoningChunk;
              await emitPreview();
            }

            if (typeof delta.content === 'string' && delta.content.length > 0) {
              rawContent += delta.content;
              await emitPreview();
            }
          }

          splitIndex = buffer.indexOf('\n\n');
        }
      }

      const content = sanitizeModelMarkdownResponse(rawContent);
      if (!content) {
        if (sawReasoning) {
          throw new BadRequestException('LLM 후처리 응답에 reasoning만 있고 최종 content가 없습니다. thinking 비노출 모델을 사용하거나 후처리 모델을 변경하세요.');
        }
        throw new BadRequestException('LLM 후처리 응답이 비어 있습니다.');
      }

      return content;
    }, signal);
  }

  private async repairMaskedMathSegmentsWithLlm(
    modelId: string,
    page: Pick<PageOcrOutput, 'pageOrder' | 'sourcePath'>,
    currentMarkdown: string,
    validationIssues: string[],
    signal: AbortSignal,
    onStreamText?: (text: string) => Promise<void> | void
  ) {
    const repairTargets = getMaskedMathRepairSegments(currentMarkdown);
    if (repairTargets.length === 0) {
      return normalizeMarkdownForRepair(currentMarkdown);
    }

    const batches = this.chunkRepairSegments(repairTargets, MAX_REPAIR_SEGMENTS_PER_BATCH);
    let nextMarkdown = currentMarkdown;

    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      throwIfRepairCancelled(signal);
      const batch = batches[batchIndex];
      const requestPayload = {
        page: {
          pageOrder: page.pageOrder,
          sourcePath: page.sourcePath
        },
        maskFormat: {
          inline: `${LATEX_INLINE_OPEN}...${LATEX_INLINE_CLOSE}`,
          block: `${LATEX_BLOCK_OPEN}...${LATEX_BLOCK_CLOSE}`
        },
        segments: batch.map((segment) => ({
          id: segment.id,
          kind: segment.kind,
          latex: segment.content,
          issues: segment.validationIssues
        }))
      };

      await onStreamText?.(
        [
          `batch ${batchIndex + 1}/${batches.length}`,
          `page ${page.pageOrder} (${page.sourcePath})`,
          JSON.stringify(requestPayload, null, 2)
        ].join('\n\n')
      );

      const response = await this.callOcrModel(
        modelId,
        [
          {
            role: 'system',
            content:
              'Return strict JSON only. Final answer only. No reasoning, no chain-of-thought, no analysis, no markdown fences, no explanations.'
          },
          {
            role: 'user',
            content: [
              'You are repairing masked LaTeX snippets extracted from textbook OCR.',
              'Return strict JSON only with this schema:',
              '{"segments":[{"id":"masked-seg-1","kind":"inline","latex":"x \\\\to y"}]}',
              'Rules:',
              '- Only repair the provided latex values.',
              '- Do not add or remove segment ids.',
              '- Do not output prose, markdown, or code fences.',
              '- Preserve mathematical meaning.',
              '- Keep kind unchanged unless the current kind is invalid.',
              '- Use kind=block when the expression requires display math such as \\\\tag{...}, align/aligned environments, leading &, or multiline derivations.',
              '- Do not include the outer mask tokens in latex.',
              '- Do not include raw $...$, $$...$$, \\\\(...\\\\), or \\\\[...\\\\] delimiters around latex.',
              `Page: ${page.pageOrder} (${page.sourcePath})`,
              `Page validation issues: ${validationIssues.join(' | ')}`,
              '',
              JSON.stringify(requestPayload, null, 2)
            ].join('\n')
          }
        ],
        signal
      );

      await onStreamText?.(
        [
          `batch ${batchIndex + 1}/${batches.length} response`,
          response
        ].join('\n\n')
      );

      const parsed = parseJsonObject<{ segments?: Array<{ id?: string | null; kind?: 'inline' | 'block' | null; latex?: string | null }> }>(response);
      const repairedSegments = asObjectArray<{ id?: string | null; kind?: 'inline' | 'block' | null; latex?: string | null }>(
        parsed?.segments ?? []
      );

      if (repairedSegments.length === 0) {
        throw new BadRequestException(`LLM 수식 복구 응답이 비어 있습니다. batch ${batchIndex + 1}/${batches.length}`);
      }

      nextMarkdown = applyMaskedMathSegmentRepairs(nextMarkdown, batch, repairedSegments);
    }

    return normalizeMarkdownForRepair(nextMarkdown);
  }

  private chunkRepairSegments<T>(items: T[], size: number) {
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += size) {
      chunks.push(items.slice(index, index + size));
    }
    return chunks;
  }

  private async readLlmTaskStatuses(
    sourceJobId: string | null
  ): Promise<{ repair: LlmTaskStatusView; restructure: LlmTaskStatusView; restore: LlmTaskStatusView }> {
    if (!sourceJobId) {
      return {
        repair: defaultLlmTaskStatus('수식/Markdown 복구 대기'),
        restructure: defaultLlmTaskStatus('구조 정리 대기'),
        restore: defaultLlmTaskStatus('복구 이전 상태 되돌리기 대기')
      };
    }

    const [repair, restructure, restore] = await Promise.all([
      this.readSingleLlmTaskStatus(sourceJobId, 'REPAIR'),
      this.readSingleLlmTaskStatus(sourceJobId, 'STRUCTURE'),
      this.readSingleLlmTaskStatus(sourceJobId, 'RESTORE')
    ]);

    return { repair, restructure, restore };
  }

  private async readEmbeddingTaskStatus(sourceJobId: string | null): Promise<LlmTaskStatusView> {
    if (!sourceJobId) {
      return defaultLlmTaskStatus('페이지 임베딩 대기');
    }

    const event = await this.readLatestJobEventSafe(sourceJobId, ['EMBEDDING_STATUS']);
    if (!event) {
      return defaultLlmTaskStatus('페이지 임베딩 대기');
    }

    const payload = (event.payload ?? {}) as {
      state?: LlmTaskStatusView['state'];
      label?: string;
      processed?: number;
      total?: number;
      message?: string;
      modelId?: string;
    };

    return {
      state: payload.state ?? 'IDLE',
      label: payload.label ?? '페이지 임베딩 대기',
      processed: typeof payload.processed === 'number' ? payload.processed : 0,
      total: typeof payload.total === 'number' ? payload.total : 0,
      message: payload.message,
      modelId: payload.modelId,
      updatedAt: event.createdAt.toISOString()
    };
  }

  private async readConceptCloudTaskStatus(sourceJobId: string | null): Promise<LlmTaskStatusView> {
    if (!sourceJobId) {
      return defaultLlmTaskStatus('개념 워드 클라우드 대기');
    }

    const event = await this.readLatestJobEventSafe(sourceJobId, ['CONCEPT_CLOUD_STATUS']);
    if (!event) {
      return defaultLlmTaskStatus('개념 워드 클라우드 대기');
    }

    const payload = (event.payload ?? {}) as {
      state?: LlmTaskStatusView['state'];
      label?: string;
      processed?: number;
      total?: number;
      message?: string;
      modelId?: string;
    };

    return {
      state: payload.state ?? 'IDLE',
      label: payload.label ?? '개념 워드 클라우드 대기',
      processed: typeof payload.processed === 'number' ? payload.processed : 0,
      total: typeof payload.total === 'number' ? payload.total : 0,
      message: payload.message,
      modelId: payload.modelId,
      updatedAt: event.createdAt.toISOString()
    };
  }

  private async readSingleLlmTaskStatus(
    sourceJobId: string,
    taskType: 'REPAIR' | 'STRUCTURE' | 'RESTORE'
  ): Promise<LlmTaskStatusView> {
    let event = await this.readLatestJobEventSafe(sourceJobId, [`LLM_${taskType}_STATUS`]);

    if (!event) {
      return defaultLlmTaskStatus(
        taskType === 'REPAIR' ? '수식/Markdown 복구 대기' : taskType === 'STRUCTURE' ? '구조 정리 대기' : '복구 이전 상태 되돌리기 대기'
      );
    }

    const finalizedEvent = await this.finalizeStaleLlmTaskIfNeeded(sourceJobId, taskType, event);
    if (!finalizedEvent) {
      return defaultLlmTaskStatus(
        taskType === 'REPAIR' ? '수식/Markdown 복구 대기' : taskType === 'STRUCTURE' ? '구조 정리 대기' : '복구 이전 상태 되돌리기 대기'
      );
    }

    const payload = (finalizedEvent.payload ?? {}) as {
      state?: LlmTaskStatusView['state'];
      label?: string;
      processed?: number;
      total?: number;
      message?: string;
      modelId?: string;
    };

    return {
      state: payload.state ?? 'IDLE',
      label:
        payload.label ??
        (taskType === 'REPAIR' ? '수식/Markdown 복구 대기' : taskType === 'STRUCTURE' ? '구조 정리 대기' : '복구 이전 상태 되돌리기 대기'),
      processed: typeof payload.processed === 'number' ? payload.processed : 0,
      total: typeof payload.total === 'number' ? payload.total : 0,
      message: payload.message,
      modelId: payload.modelId,
      updatedAt: finalizedEvent.createdAt.toISOString()
    };
  }

  private async finalizeStaleLlmTaskIfNeeded(
    sourceJobId: string,
    taskType: 'REPAIR' | 'STRUCTURE' | 'RESTORE',
    event: { createdAt: Date; payload: Prisma.JsonValue | null }
  ): Promise<{ createdAt: Date; payload: Prisma.JsonValue | null } | null> {
    const payload = (event.payload ?? {}) as { state?: LlmTaskStatusView['state']; label?: string; processed?: number; total?: number; message?: string; modelId?: string };
    if (payload.state !== 'RUNNING') {
      return event;
    }

    const key = `${taskType.toLowerCase()}:${sourceJobId}`;
    const ageMs = Date.now() - event.createdAt.getTime();
    if (this.hasActiveBackgroundOperation(key) || ageMs < STALE_LLM_TASK_MS) {
      return event;
    }

    await this.writeLlmTaskStatus(sourceJobId, taskType, {
      state: 'CANCELED',
      label: `${payload.label ?? 'LLM 작업'} 중단됨`,
      processed: typeof payload.processed === 'number' ? payload.processed : 0,
      total: typeof payload.total === 'number' ? payload.total : 0,
      modelId: payload.modelId,
      message: '서버 재시작 또는 작업 추적 유실로 stale 실행 상태가 정리되었습니다.'
    });

    const nextEvent = await this.readLatestJobEventSafe(sourceJobId, [`LLM_${taskType}_STATUS`]);

    return nextEvent ?? event;
  }

  private async readLatestJobEventSafe(
    jobId: string,
    types: string[]
  ): Promise<{ createdAt: Date; payload: Prisma.JsonValue | null } | null> {
    const [event] = await this.readJobEventsSafe(jobId, types, 1);
    return event ? { createdAt: event.createdAt, payload: event.payload } : null;
  }

  private async readJobEventsSafe(jobId: string, types: string[], limit?: number): Promise<JobEventRow[]> {
    const rows = await this.prisma.$queryRaw<Array<{ createdAt: Date; type: string; payloadText: string | null }>>(Prisma.sql`
      SELECT "createdAt", "type", "payload"::text AS "payloadText"
      FROM "JobEvent"
      WHERE "jobId" = ${jobId}
        AND "type" IN (${Prisma.join(types)})
      ORDER BY "createdAt" DESC
      ${typeof limit === 'number' ? Prisma.sql`LIMIT ${limit}` : Prisma.empty}
    `);

    return parseJobEventRowsSafe(rows, {
      jobId,
      warn: (message) => this.logger.warn(message)
    });
  }

  private async writeLlmTaskStatus(
    sourceJobId: string,
    taskType: 'REPAIR' | 'STRUCTURE' | 'RESTORE',
    payload: Omit<LlmTaskStatusView, 'updatedAt'> & Record<string, unknown>
  ) {
    await this.createJobEvent(sourceJobId, `LLM_${taskType}_STATUS`, payload as Record<string, unknown>);
  }

  private async writeEmbeddingTaskStatus(
    sourceJobId: string,
    payload: Omit<LlmTaskStatusView, 'updatedAt'> & Record<string, unknown>
  ) {
    await this.createJobEvent(sourceJobId, 'EMBEDDING_STATUS', payload as Record<string, unknown>);
  }

  private async writeConceptCloudTaskStatus(
    sourceJobId: string,
    payload: Omit<LlmTaskStatusView, 'updatedAt'> & Record<string, unknown>
  ) {
    await this.createJobEvent(sourceJobId, 'CONCEPT_CLOUD_STATUS', payload as Record<string, unknown>);
  }

  private async invalidateEmbeddingIndex(bookId: string, sourceJobId: string, message: string) {
    await this.prisma.bookChunk.deleteMany({ where: { bookId } });
    await this.prisma.bookConceptSnapshot.deleteMany({ where: { bookId } });
    await this.writeEmbeddingTaskStatus(sourceJobId, {
      state: 'IDLE',
      label: '페이지 임베딩 대기',
      processed: 0,
      total: 0,
      message
    });
    await this.writeConceptCloudTaskStatus(sourceJobId, {
      state: 'IDLE',
      label: '개념 워드 클라우드 대기',
      processed: 0,
      total: 0,
      message: '페이지 임베딩이 초기화되어 개념 워드 클라우드도 다시 생성해야 합니다.'
    });
  }

  private async writeRepairPageStatus(
    sourceJobId: string,
    runId: string,
    page: Pick<PageOcrOutput, 'pageOrder' | 'sourcePath'>,
    status: RepairPageStatusView['status'],
    attempt: number,
    maxAttempts: number,
    message?: string,
    streamText?: string
  ) {
    await this.createJobEvent(sourceJobId, 'LLM_REPAIR_PAGE_STATUS', {
      runId,
      pageOrder: page.pageOrder,
      sourcePath: page.sourcePath,
      status,
      attempt,
      maxAttempts,
      message,
      streamText
    });
  }

  private async runBackgroundOperation(key: string, task: () => Promise<void>) {
    if (this.llmOperations.has(key)) {
      return this.llmOperations.get(key);
    }

    const promise = task().finally(() => {
      this.llmOperations.delete(key);
    });
    this.llmOperations.set(key, promise);
    return promise;
  }

  private hasActiveBackgroundOperation(key: string) {
    return this.llmOperations.has(key);
  }

  private async withPrismaRetry<T>(operation: () => Promise<T>, label: string): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= PRISMA_RETRY_ATTEMPTS; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (!isRetriablePrismaError(error) || attempt === PRISMA_RETRY_ATTEMPTS) {
          break;
        }
        this.logger.warn(`Transient Prisma error during ${label} (attempt ${attempt}/${PRISMA_RETRY_ATTEMPTS}): ${formatErrorMessage(error)}. Reconnecting...`);
        await this.prisma.reconnect().catch((reconnectError) => {
          this.logger.warn(`Prisma reconnect after ${label} failed: ${formatErrorMessage(reconnectError)}`);
        });
        await sleep(PRISMA_RETRY_DELAYS_MS[attempt - 1] ?? PRISMA_RETRY_DELAYS_MS[PRISMA_RETRY_DELAYS_MS.length - 1]);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`${label} failed`);
  }

  private async findLatestRepairSnapshot(sourceJobId: string): Promise<MarkdownRepairSnapshot | null> {
    const event = await this.prisma.jobEvent.findFirst({
      where: {
        jobId: sourceJobId,
        type: 'MARKDOWN_REPAIR_SNAPSHOT_CREATED'
      },
      orderBy: { createdAt: 'desc' }
    });

    if (!event) {
      return null;
    }

    const payload = (event.payload ?? {}) as {
      backupKey?: string;
      pageCount?: number;
      createdAt?: string;
    };
    if (!payload.backupKey) {
      return null;
    }

    return {
      backupKey: payload.backupKey,
      pageCount: typeof payload.pageCount === 'number' ? payload.pageCount : 0,
      createdAt: payload.createdAt
    };
  }

  private async rebuildStoredChapterMarkdowns(bookId: string, sourceJobId: string) {
    const chapters = await this.prisma.bookChapter.findMany({
      where: { sourceJobId },
      orderBy: { chapterOrder: 'asc' },
      select: {
        id: true,
        chapterType: true,
        title: true,
        markdownKey: true,
        hasContent: true
      }
    });

    for (const chapter of chapters) {
      if (!chapter.hasContent) {
        continue;
      }

      const chapterDir = chapter.markdownKey.replace(/\/index\.md$/, '');
      const pageMarkdowns = await this.prisma.bookPage.findMany({
        where: {
          jobId: sourceJobId,
          markdownKey: {
            startsWith: `${chapterDir}/page-`
          }
        },
        orderBy: { pageOrder: 'asc' },
        select: {
          text: true
        }
      });

      const markdown = pageMarkdowns
        .map((page) => page.text?.trim() ?? '')
        .filter(Boolean)
        .join('\n\n')
        .trim();

      if (!markdown) {
        continue;
      }

      await this.s3Service.putObject(chapter.markdownKey, markdown, 'text/markdown');
      await this.prisma.bookChapter.update({
        where: { id: chapter.id },
        data: { markdown }
      });
    }

    const refreshedChapters = await this.prisma.bookChapter.findMany({
      where: { sourceJobId },
      orderBy: { chapterOrder: 'asc' },
      select: {
        chapterType: true,
        title: true,
        markdown: true
      }
    });

    const fullMarkdown = refreshedChapters
      .map((chapter) => {
        if (chapter.chapterType === ChapterType.FRONT_MATTER) {
          return chapter.markdown.trim();
        }

        const [majorTitle, subTitle] = chapter.title.split(' / ');
        return `# ${majorTitle}\n\n## ${subTitle}\n\n${chapter.markdown}`.trim();
      })
      .filter(Boolean)
      .join('\n\n');

    if (!fullMarkdown) {
      return;
    }

    const fullKey = `book/${bookId}/full/book.md`;
    await this.s3Service.putObject(fullKey, fullMarkdown, 'text/markdown');
    await this.prisma.bookFullDocument.upsert({
      where: { bookId },
      create: {
        bookId,
        sourceJobId,
        markdown: fullMarkdown,
        markdownKey: fullKey
      },
      update: {
        sourceJobId,
        markdown: fullMarkdown,
        markdownKey: fullKey
      }
    });

    await this.invalidateEmbeddingIndex(bookId, sourceJobId, '책 본문이 변경되어 페이지 임베딩을 다시 생성해야 합니다.');
  }

  private async persistStructuredBook(bookId: string, sourceJobId: string, structuredBook: StructuredBookDocuments) {
    await this.prisma.bookChunk.deleteMany({ where: { bookId } });
    await this.prisma.bookChapter.deleteMany({ where: { bookId } });
    await this.prisma.bookPage.updateMany({
      where: { jobId: sourceJobId },
      data: { markdownKey: null }
    });

    for (const pageDoc of structuredBook.chapters.flatMap((chapter) => chapter.pages)) {
      await this.s3Service.putObject(pageDoc.markdownKey, pageDoc.markdown, 'text/markdown');
      await this.prisma.bookPage.update({
        where: {
          jobId_pageOrder: {
            jobId: sourceJobId,
            pageOrder: pageDoc.pageOrder
          }
        },
        data: {
          text: pageDoc.markdown,
          markdownKey: pageDoc.markdownKey
        }
      });
    }

    for (const chapter of structuredBook.chapters) {
      await this.s3Service.putObject(chapter.markdownKey, chapter.markdown, 'text/markdown');

      await this.prisma.bookChapter.create({
        data: {
          bookId,
          sourceJobId,
          chapterOrder: chapter.chapterOrder,
          chapterType: chapter.chapterType,
          slug: chapter.slug,
          title: chapter.title,
          hasContent: chapter.hasContent,
          markdownKey: chapter.markdownKey,
          markdown: chapter.markdown
        }
      });
    }

    const fullKey = `book/${bookId}/full/book.md`;
    await this.s3Service.putObject(fullKey, structuredBook.fullMarkdown, 'text/markdown');
    await this.prisma.bookFullDocument.upsert({
      where: { bookId },
      create: {
        bookId,
        sourceJobId,
        markdown: structuredBook.fullMarkdown,
        markdownKey: fullKey
      },
      update: {
        sourceJobId,
        markdown: structuredBook.fullMarkdown,
        markdownKey: fullKey
      }
    });

    await this.invalidateEmbeddingIndex(bookId, sourceJobId, '구조가 바뀌어 페이지 임베딩을 다시 생성해야 합니다.');
  }

  async searchBook(user: UserContext, bookId: string, query: string, mode: 'keyword' | 'semantic') {
    await this.assertBookWritable(user, bookId);

    if (mode === 'semantic') {
      const queryEmbedding = await this.embedQuery(query);
      const chunks = await this.prisma.bookChunk.findMany({
        where: { bookId },
        include: { chapter: true }
      });

      const scored = chunks
        .map((chunk) => {
          const emb = (chunk.embedding as number[] | null) ?? null;
          const score = emb ? cosineSimilarity(queryEmbedding, emb) : -1;
          return { chunk, score };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 20);

      return scored.map(({ chunk, score }) => ({
        id: chunk.id,
        chapterTitle: chunk.chapter.title,
        content: chunk.content,
        score
      }));
    }

    const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string; content: string; title: string; rank: number }>>(
      `
      SELECT c.id, c.content, ch.title, ts_rank_cd(c.tsv, plainto_tsquery('simple', $1)) AS rank
      FROM "BookChunk" c
      JOIN "BookChapter" ch ON ch.id = c."chapterId"
      WHERE c."bookId" = $2
        AND (c.tsv @@ plainto_tsquery('simple', $1) OR c.content ILIKE '%' || $1 || '%')
      ORDER BY rank DESC NULLS LAST
      LIMIT 20
      `,
      query,
      bookId
    );

    return rows.map((row) => ({
      id: row.id,
      chapterTitle: row.title,
      content: row.content,
      score: row.rank
    }));
  }

  private async embedQuery(input: string): Promise<number[]> {
    const embeddingModel = await this.systemService.resolveEmbeddingModel();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (env.embedApiKey) {
      headers.Authorization = `Bearer ${env.embedApiKey}`;
    }

    const base = env.embedBaseUrl.endsWith('/v1') ? env.embedBaseUrl : `${env.embedBaseUrl.replace(/\/$/, '')}/v1`;
    const response = await this.modelLock.runExclusive(() =>
      fetch(`${base}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: embeddingModel, input })
      })
    );

    if (!response.ok) {
      throw new Error(`Embedding request failed: ${response.status}`);
    }

    const json = (await response.json()) as { data: Array<{ embedding: number[] }> };
    return json.data[0]?.embedding ?? [];
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) {
    return -1;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) {
    return -1;
  }

  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
