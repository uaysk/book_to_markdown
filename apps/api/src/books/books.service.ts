import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { UserRole } from '@book2md/shared';
import { ChapterType, Prisma, UploadJobStatus } from '@prisma/client';
import katex from 'katex';
import slugify from 'slugify';
import { env } from '../env';
import { PrismaService } from '../prisma.service';
import { QueueService } from '../queue/queue.service';
import { S3Service } from '../storage/s3.service';
import { ModelRequestLockService } from '../system/model-request-lock.service';
import { SystemService } from '../system/system.service';

interface UserContext {
  sub: string;
  role: UserRole;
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

interface PlannedChapterOutlineEntry {
  chapterType: ChapterType;
  title: string;
  majorTitle: string;
  subTitle: string;
  tocLocator: number | null;
  startPage: number | null;
}

interface OutlineDraft {
  tocPageOrders: number[];
  frontMatter: Array<{ title: string }>;
  chapters: Array<{ majorTitle: string; subTitle: string; tocLocator: number | null }>;
}

interface CandidateMatchEntry {
  chapterType: ChapterType;
  title: string;
  majorTitle: string;
  subTitle: string;
  tocLocator: number | null;
  candidates: Array<{
    pageOrder: number;
    signals: string[];
    snippet: string;
  }>;
}

export interface LlmTaskStatusView {
  state: 'IDLE' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELED';
  label: string;
  processed: number;
  total: number;
  message?: string;
  modelId?: string;
  updatedAt?: string;
}

interface MathRepairSegment {
  id: string;
  original: string;
}

interface RepairBatchUnit {
  requestId: string;
  pageOrder: number;
  sourcePath: string;
  validationIssues: string[];
  segments: MathRepairSegment[];
}

interface MarkdownRepairSnapshot {
  backupKey: string;
  pageCount: number;
  createdAt?: string;
}

const MAX_REPAIR_ATTEMPTS = 4;
const MAX_REPAIR_REQUEST_TOKENS = 10_000;
const REPAIR_REQUEST_PROMPT_RESERVE_TOKENS = 1_500;
const MAX_REPAIR_PAYLOAD_TOKENS = MAX_REPAIR_REQUEST_TOKENS - REPAIR_REQUEST_PROMPT_RESERVE_TOKENS;
const STALE_LLM_TASK_MS = 60_000;
const REPAIR_STREAM_WRITE_INTERVAL_MS = 150;
const PRISMA_RETRY_ATTEMPTS = 3;
const PRISMA_RETRY_DELAYS_MS = [150, 500, 1000] as const;

export interface ChapterPageView {
  id: string;
  pageOrder: number;
  sourcePath: string;
  imageKey: string | null;
  markdownKey: string | null;
  markdown: string;
}

export interface RepairPageStatusView {
  pageId: string;
  pageOrder: number;
  sourcePath: string;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SKIPPED';
  attempt: number;
  maxAttempts: number;
  message?: string;
  streamText?: string;
  updatedAt?: string;
}

export interface ChapterSummaryView {
  id: string;
  chapterOrder: number;
  chapterType: ChapterType;
  title: string;
  hasContent: boolean;
  markdown: string;
  markdownKey: string;
}

export interface BookChapterDetailView {
  id: string;
  title: string;
  chapters: ChapterSummaryView[];
  currentChapter: ChapterSummaryView;
  pages: ChapterPageView[];
}

export interface UploadJobFailureSummary {
  pageOrder: number | null;
  sourcePath: string | null;
  reason: string;
}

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
      const normalized = normalizeMarkdownForRepair(page.text?.trim() ?? '');
      const targeted = !validateMarkdownMathRenderability(normalized).ok;
      const status = latestByPageOrder.get(page.pageOrder);
      return {
        pageId: page.id,
        pageOrder: page.pageOrder,
        sourcePath: page.sourcePath,
        status: status?.status ?? (targeted ? 'PENDING' : 'SKIPPED'),
        attempt: status?.attempt ?? 0,
        maxAttempts: status?.maxAttempts ?? MAX_REPAIR_ATTEMPTS,
        message: status?.message ?? (targeted ? '대기 중' : '복구 불필요'),
        streamText: status?.streamText,
        updatedAt: status?.updatedAt
      };
    });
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

    const targetedPages = pageOutputs.filter((page) => !validateMarkdownMathRenderability(normalizeMarkdownForRepair(page.markdown)).ok).length;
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
      targeted: !validateMarkdownMathRenderability(normalizeMarkdownForRepair(page.markdown)).ok,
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
        const repairedMarkdown = await this.repairWholePageMarkdownWithLlm(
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
    if (hasTocLocators && localBodyStarts >= 2) {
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

  private async repairWholePageMarkdownWithLlm(
    modelId: string,
    page: Pick<PageOcrOutput, 'pageOrder' | 'sourcePath'>,
    currentMarkdown: string,
    validationIssues: string[],
    signal: AbortSignal,
    onStreamText?: (text: string) => Promise<void> | void
  ) {
    const prompt = [
      'You are repairing OCR markdown for a single textbook page.',
      'Return only the final corrected page markdown. Do not reveal reasoning, analysis, or scratchpad.',
      'Your job is to normalize LaTeX syntax and markdown formatting so KaTeX can render all math correctly.',
      'Preserve the original reading order, headings, prose, and mathematical meaning.',
      'Do not summarize, shorten, translate, paraphrase, or restructure the page.',
      'Do not invent missing content.',
      'Only make minimal edits needed to fix malformed LaTeX, broken inline/display math delimiters, broken aligned environments, and OCR-broken math/prose boundaries.',
      'If display math contains nested inline $...$, remove the inner dollar delimiters and keep a single valid display block.',
      'If you see align or align* environments, normalize them into one valid display math block.',
      'Do not leave raw \\begin{aligned}, \\begin{align}, or leading & rows outside display math.',
      'Keep inline math like $x \\to a$ only in prose, not inside display math blocks.',
      'If the page is already fine, return the page markdown unchanged.',
      'Do not output JSON.',
      'Do not output reasoning, chain-of-thought, analysis, <think>, or reasoning_content.',
      'Do not wrap the answer in code fences.',
      '',
      `Page: ${page.pageOrder} (${page.sourcePath})`,
      `Validation issues: ${validationIssues.join(' | ')}`,
      '',
      'Original page markdown:',
      currentMarkdown
    ].join('\n');

    const repaired = await this.callOcrModelStreaming(
      modelId,
      [
        {
          role: 'system',
          content:
            'Return only the final corrected markdown page. Final answer only. No reasoning, no chain-of-thought, no analysis, no <think>, no reasoning_content, no markdown fences, no JSON, no explanations.'
        },
        {
          role: 'user',
          content: prompt
        }
      ],
      signal,
      onStreamText
    );

    return normalizeMarkdownForRepair(repaired);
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

  private async readJobEventsSafe(
    jobId: string,
    types: string[],
    limit?: number
  ): Promise<Array<{ createdAt: Date; payload: Prisma.JsonValue | null; type: string }>> {
    const rows = await this.prisma.$queryRaw<Array<{ createdAt: Date; type: string; payloadText: string | null }>>(Prisma.sql`
      SELECT "createdAt", "type", "payload"::text AS "payloadText"
      FROM "JobEvent"
      WHERE "jobId" = ${jobId}
        AND "type" IN (${Prisma.join(types)})
      ORDER BY "createdAt" DESC
      ${typeof limit === 'number' ? Prisma.sql`LIMIT ${limit}` : Prisma.empty}
    `);

    const events: Array<{ createdAt: Date; payload: Prisma.JsonValue | null; type: string }> = [];
    for (const row of rows) {
      if (!row.payloadText) {
        events.push({ createdAt: row.createdAt, payload: null, type: row.type });
        continue;
      }

      try {
        events.push({
          createdAt: row.createdAt,
          payload: JSON.parse(row.payloadText) as Prisma.JsonValue,
          type: row.type
        });
      } catch (error) {
        this.logger.warn(`Skipping malformed job event payload for ${jobId}/${row.type}: ${formatErrorMessage(error)}`);
      }
    }

    return events;
  }

  private async writeLlmTaskStatus(
    sourceJobId: string,
    taskType: 'REPAIR' | 'STRUCTURE' | 'RESTORE',
    payload: Omit<LlmTaskStatusView, 'updatedAt'> & Record<string, unknown>
  ) {
    await this.createJobEvent(sourceJobId, `LLM_${taskType}_STATUS`, payload as Record<string, unknown>);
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

      const created = await this.prisma.bookChapter.create({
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

      if (!chapter.hasContent) {
        continue;
      }

      const paragraphs = chapter.markdown
        .split(/\n{2,}/)
        .map((paragraph) => paragraph.trim())
        .filter((paragraph) => paragraph.length > 0);

      let chunkOrder = 1;
      for (const paragraph of paragraphs) {
        let embedding: number[] | null = null;
        try {
          embedding = await this.embedQuery(paragraph);
        } catch (error) {
          this.logger.warn(`Embedding rebuild failed for ${bookId} chapter ${chapter.chapterOrder}: ${String(error)}`);
        }

        await this.prisma.bookChunk.create({
          data: {
            bookId,
            chapterId: created.id,
            chunkOrder,
            content: paragraph,
            embedding: embedding ?? undefined
          }
        });
        chunkOrder += 1;
      }
    }

    await this.prisma.$executeRawUnsafe(
      `UPDATE "BookChunk" SET tsv = to_tsvector('simple', coalesce(content, '')) WHERE "bookId" = $1`,
      bookId
    );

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

function parseImageKeys(sourceKey: string): string[] {
  try {
    const parsed = JSON.parse(sourceKey) as { keys?: string[] };
    return parsed.keys ?? [];
  } catch {
    return [];
  }
}

function shouldRepairMathMarkdown(markdown: string): boolean {
  if (!markdown.trim()) {
    return false;
  }

  return (
    markdown.includes('```') ||
    /\\begin\{|\\end\{|\\[A-Za-z]+|[$^_]/.test(markdown) ||
    /^\s*[$\\]/m.test(markdown)
  );
}

function defaultLlmTaskStatus(label: string): LlmTaskStatusView {
  return {
    state: 'IDLE',
    label,
    processed: 0,
    total: 0
  };
}

function normalizeMarkdownForRepair(markdown: string): string {
  const trimmed = markdown.trim();
  const fenced = trimmed.match(/^```(?:markdown|md|latex|tex|math)?\n([\s\S]*?)\n```$/i);
  const unfenced = fenced ? fenced[1].trim() : trimmed;
  return removeOrphanAlignedDelimiters(
    normalizeMalformedDisplayMath(
      normalizeMathEnvironments(
        collapseSplitAlignedBlocks(
          wrapBareAlignedRows(
          stripDisplayFencesAroundProse(
            promoteTaggedInlineMath(
              wrapBareInlineLatexLines(
                normalizeBrokenInlineMathReferences(unfenced)
              )
            )
          )
          )
        )
      )
    )
  );
}

function extractMathRepairSegments(markdown: string): MathRepairSegment[] {
  const lines = markdown.split('\n');
  const segments: MathRepairSegment[] = [];
  let start = -1;

  const flush = (end: number) => {
    if (start < 0) {
      return;
    }
    const original = lines.slice(start, end + 1).join('\n').trim();
    if (original && looksBrokenMathSegment(original)) {
      segments.push({
        id: `seg-${segments.length + 1}`,
        original
      });
    }
    start = -1;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    const previous = lines[index - 1]?.trim() ?? '';
    const next = lines[index + 1]?.trim() ?? '';
    const mathy =
      /\\begin\{|\\end\{|\\[A-Za-z]+/.test(line) ||
      ((line.includes('$') || line.includes('^') || line.includes('_')) && /[=(){}[\]]/.test(line)) ||
      /^\s*[\\$]/.test(line) ||
      isSuspiciousStandaloneMathLine(trimmed, previous, next);

    if (mathy) {
      if (start < 0) {
        start = index;
      }
      continue;
    }

    if (start >= 0 && !line.trim()) {
      continue;
    }

    flush(index - 1);
  }

  flush(lines.length - 1);
  return segments;
}

function extractFallbackMathRepairSegments(markdown: string): MathRepairSegment[] {
  const blocks = new Set<string>();
  for (const match of markdown.matchAll(/\$\$[\s\S]*?\$\$/g)) {
    const block = match[0].trim();
    if (block) {
      blocks.add(block);
    }
  }
  for (const match of markdown.matchAll(/(?:^|\n)(?:[^\n]*\\begin\{aligned\}[\s\S]*?\\end\{aligned\}[^\n]*)(?=\n|$)/g)) {
    const block = match[0].trim();
    if (block) {
      blocks.add(block);
    }
  }

  return [...blocks].map((original, index) => ({
    id: `fallback-${index + 1}`,
    original
  }));
}

function createRepairBatchUnits(
  entries: Array<{
    pageOrder: number;
    sourcePath: string;
    validationIssues: string[];
    segments: MathRepairSegment[];
  }>
) {
  const units: RepairBatchUnit[] = [];

  for (const entry of entries) {
    let currentSegments: MathRepairSegment[] = [];
    const preparedSegments = expandOversizedRepairSegments(entry.segments);

    const flush = () => {
      if (currentSegments.length === 0) {
        return;
      }
      units.push({
        requestId: randomUUID(),
        pageOrder: entry.pageOrder,
        sourcePath: entry.sourcePath,
        validationIssues: entry.validationIssues,
        segments: currentSegments
      });
      currentSegments = [];
    };

    for (const segment of preparedSegments) {
      const tentative = [...currentSegments, segment];
      const tentativeTokens = estimateRepairPayloadTokens({
        items: [
          {
            requestId: 'estimate',
            pageOrder: entry.pageOrder,
            sourcePath: entry.sourcePath,
            validationIssues: entry.validationIssues,
            segments: tentative
          }
        ]
      });

      if (currentSegments.length > 0 && tentativeTokens > MAX_REPAIR_PAYLOAD_TOKENS) {
        flush();
      }

      currentSegments.push(segment);
    }

    flush();
  }

  return units;
}

function groupRepairUnitsIntoBatches(units: RepairBatchUnit[]) {
  const batches: RepairBatchUnit[][] = [];
  let current: RepairBatchUnit[] = [];

  const flush = () => {
    if (current.length > 0) {
      batches.push(current);
      current = [];
    }
  };

  for (const unit of units) {
    const tentative = [...current, unit];
    const tentativeTokens = estimateRepairPayloadTokens({ items: tentative });
    if (current.length > 0 && tentativeTokens > MAX_REPAIR_PAYLOAD_TOKENS) {
      flush();
    }
    current.push(unit);
  }

  flush();
  return batches;
}

function estimateRepairPayloadTokens(payload: unknown) {
  return estimateTokenCount(JSON.stringify(payload));
}

function estimateTokenCount(text: string) {
  return Math.ceil(text.length / 3.5);
}

function expandOversizedRepairSegments(segments: MathRepairSegment[]) {
  return segments.flatMap((segment) => splitOversizedRepairSegment(segment));
}

function splitOversizedRepairSegment(segment: MathRepairSegment) {
  const segmentTokens = estimateTokenCount(segment.original);
  if (segmentTokens <= Math.floor(MAX_REPAIR_PAYLOAD_TOKENS * 0.6)) {
    return [segment];
  }

  const lines = segment.original.split('\n').filter(Boolean);
  if (lines.length <= 1) {
    return [segment];
  }

  const result: MathRepairSegment[] = [];
  let currentLines: string[] = [];
  let chunkIndex = 1;

  const flush = () => {
    if (currentLines.length === 0) {
      return;
    }
    result.push({
      id: `${segment.id}-part-${chunkIndex}`,
      original: currentLines.join('\n').trim()
    });
    currentLines = [];
    chunkIndex += 1;
  };

  for (const line of lines) {
    const tentative = [...currentLines, line].join('\n').trim();
    if (currentLines.length > 0 && estimateTokenCount(tentative) > Math.floor(MAX_REPAIR_PAYLOAD_TOKENS * 0.45)) {
      flush();
    }
    currentLines.push(line);
  }

  flush();
  return result.length > 0 ? result : [segment];
}

function looksBrokenMathSegment(segment: string): boolean {
  const dollarCount = (segment.match(/\$/g) ?? []).length;
  const beginCount = (segment.match(/\\begin\{/g) ?? []).length;
  const endCount = (segment.match(/\\end\{/g) ?? []).length;
  const hasLatexCommand = /\\[A-Za-z]+/.test(segment);
  const hasDisplayFence = /\$\$[\s\S]*\$\$/.test(segment);
  const hasInlineFence = /\$[^$]+\$/.test(segment);
  const hasMathEnv = /\\begin\{(?:aligned|align|equation|cases|matrix|pmatrix|bmatrix|vmatrix)/.test(segment);
  const hasAlignmentRows = /(^|\n)\s*&.+(?:\\\\|$)/.test(segment);

  if (dollarCount % 2 === 1) {
    return true;
  }
  if (beginCount !== endCount) {
    return true;
  }
  if (hasMathEnv && !hasDisplayFence) {
    return true;
  }
  if (hasAlignmentRows && !hasMathEnv) {
    return true;
  }
  if (hasLatexCommand && !hasDisplayFence && !hasInlineFence) {
    return true;
  }
  if (looksLikeBareMathNeedingDelimiters(segment)) {
    return true;
  }
  if (looksLikeBrokenInlineReferenceBlock(segment)) {
    return true;
  }
  if (containsMalformedDisplayMath(segment)) {
    return true;
  }
  return false;
}

function applyMathSegmentRepairs(
  markdown: string,
  segments: MathRepairSegment[],
  response: { segments?: Array<{ id?: string; repaired?: string | null }> } | null
): string {
  if (!response?.segments?.length) {
    return markdown;
  }

  const replacements = new Map(
    response.segments
      .filter((segment): segment is { id: string; repaired: string } => !!segment?.id && typeof segment.repaired === 'string')
      .map((segment) => [segment.id, normalizeMarkdownForRepair(segment.repaired)])
  );

  let next = markdown;
  for (const segment of segments) {
    const repaired = replacements.get(segment.id);
    if (!repaired || repaired === segment.original) {
      continue;
    }
    next = replaceFirst(next, segment.original, repaired);
  }
  return next;
}

function replaceFirst(source: string, target: string, replacement: string): string {
  const index = source.indexOf(target);
  if (index < 0) {
    return source;
  }
  return `${source.slice(0, index)}${replacement}${source.slice(index + target.length)}`;
}

function wrapBareInlineLatexLines(markdown: string): string {
  return markdown
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.includes('$') || isMarkdownStructuralLine(trimmed)) {
        return line;
      }

      if (!looksLikeBareMathNeedingDelimiters(trimmed)) {
        return line;
      }

      const leadingWhitespace = line.match(/^\s*/)?.[0] ?? '';
      return `${leadingWhitespace}$${trimmed}$`;
    })
    .join('\n');
}

function normalizeMalformedDisplayMath(markdown: string): string {
  let next = normalizeDanglingSingleDollarLines(markdown);
  next = next.replace(/\$\$\s*\n*\$\$/g, '\n');
  next = next.replace(/\$\$\s*\\(?:begin|end)\{(?:aligned|align\*?|gather\*?)\}\s*\$\$/g, '\n');
  next = next.replace(/\$\$\s*\n?\$([\s\S]*?)\$\s*\n?\$\$/g, (_, inner: string) => `$$\n${cleanDisplayMathInner(inner)}\n$$`);
  next = next.replace(/\$\$\s*\\begin\{aligned\}([\s\S]*?)\\end\{aligned\}\s*\$\$/g, (_, inner: string) => {
    const cleaned = cleanAlignedRows(inner);
    return `$$\n\\begin{aligned}\n${cleaned}\n\\end{aligned}\n$$`;
  });
  next = next.replace(/\$\$\s*\n([\s\S]*?)\n\$\$/g, (_, inner: string) => {
    if (!/\\begin\{aligned\}|(^|\n)\s*\$?&|(^|\n)\s*\$?=/.test(inner)) {
      return `$$\n${cleanDisplayMathInner(inner)}\n$$`;
    }
    const cleaned = cleanAlignedRows(inner);
    return `$$\n\\begin{aligned}\n${cleaned}\n\\end{aligned}\n$$`;
  });
  return next;
}

function normalizeMathEnvironments(markdown: string): string {
  let next = markdown;

  next = next.replace(/\\begin\{align\*?\}([\s\S]*?)\\end\{align\*?\}/g, (_, inner: string) => {
    const cleaned = cleanAlignedRows(inner);
    return `$$\n\\begin{aligned}\n${cleaned}\n\\end{aligned}\n$$`;
  });

  next = next.replace(/\\begin\{gather\*?\}([\s\S]*?)\\end\{gather\*?\}/g, (_, inner: string) => {
    const cleaned = cleanDisplayMathInner(inner)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join('\n');
    return `$$\n${cleaned}\n$$`;
  });

  return next;
}

function collapseSplitAlignedBlocks(markdown: string): string {
  let next = markdown;

  next = next.replace(
    /\$\$\s*\n([\s\S]*?)\n\$\$\s*\n((?:(?:\s*(?:&|=\s*&).*)(?:\n|$))+)\s*\$\$\s*\n\\end\{aligned\}\s*\$\$/g,
    (_match, prose: string, rows: string) => {
      const proseText = prose.trim();
      const cleanedRows = cleanAlignedRows(rows);
      const prosePrefix = proseText ? `${proseText}\n` : '';
      return `${prosePrefix}$$\n\\begin{aligned}\n${cleanedRows}\n\\end{aligned}\n$$`;
    }
  );

  next = next.replace(
    /(^|\n)((?:(?:\s*(?:&|=\s*&).*)(?:\n|$))+)\s*\$\$\s*\n\\end\{aligned\}\s*\$\$/g,
    (_match, prefix: string, rows: string) => {
      const cleanedRows = cleanAlignedRows(rows);
      return `${prefix}$$\n\\begin{aligned}\n${cleanedRows}\n\\end{aligned}\n$$`;
    }
  );

  return next;
}

function removeOrphanAlignedDelimiters(markdown: string): string {
  const displayBlocks: string[] = [];
  const masked = markdown.replace(/\$\$[\s\S]*?\$\$/g, (block) => {
    displayBlocks.push(block);
    return `@@DISPLAY_${displayBlocks.length - 1}@@`;
  });

  const cleaned = masked
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !/^\\(?:begin|end)\{(?:aligned|align\*?|gather\*?)\}$/.test(trimmed);
    })
    .join('\n')
    .replace(/@@DISPLAY_(\d+)@@/g, (_, index: string) => displayBlocks[Number(index)] ?? '');

  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

function cleanDisplayMathInner(inner: string): string {
  return inner
    .replace(/\$([^$\n]+)\$/g, '$1')
    .split('\n')
    .map((line) => line.replace(/\\\\\$/g, '\\\\'))
    .map((line) => line.replace(/^(\s*)\$(?!\$)/, '$1'))
    .map((line) => line.replace(/(?<!\$)\$(\s*)$/, '$1'))
    .join('\n')
    .trim();
}

function cleanAlignedRows(inner: string): string {
  return inner
    .replace(/\$([^$\n]+)\$/g, '$1')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && line !== '$$' && line !== '\\begin{aligned}' && line !== '\\end{aligned}')
    .map((line) => line.replace(/\\\\\$/g, '\\\\'))
    .map((line) => line.replace(/^\$/, ''))
    .map((line) => line.replace(/\$$/, ''))
    .join('\n')
    .trim();
}

function containsMalformedDisplayMath(segment: string): boolean {
  return (
    /\$\$[\s\S]*\$[\s\S]*\$\$/m.test(segment) ||
    /\\begin\{(?:aligned|align\*?|gather\*?)\}[\s\S]*\$\s*$/m.test(segment) ||
    /(^|\n)\s*\$\s*(?=\n\s*\$\$)/m.test(segment) ||
    /(?<=\$\$)\s*\n\s*\$\s*(?=\n|$)/m.test(segment) ||
    /\$\$\s*\n[^\n$\\]*[가-힣A-Za-z][^\n$\\]*\n\$\$/m.test(segment)
  );
}

function needsMarkdownRepair(markdown: string): boolean {
  const normalized = normalizeMarkdownForRepair(markdown);
  if (normalized !== markdown) {
    return true;
  }
  if (extractMathRepairSegments(normalized).length > 0) {
    return true;
  }
  return !validateMarkdownMathRenderability(normalized).ok;
}

function validateMarkdownMathRenderability(markdown: string): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const displays = [...markdown.matchAll(/\$\$([\s\S]*?)\$\$/g)].map((match) => match[1]);
  const withoutDisplays = markdown.replace(/\$\$[\s\S]*?\$\$/g, '\n');
  const inlines = [...withoutDisplays.matchAll(/(?<!\$)\$([^$\n]+)\$(?!\$)/g)].map((match) => match[1]);

  for (const expr of displays) {
    try {
      katex.renderToString(expr.trim(), { throwOnError: true, displayMode: true });
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
      break;
    }
  }

  if (issues.length === 0) {
    for (const expr of inlines) {
      try {
        katex.renderToString(expr.trim(), { throwOnError: true, displayMode: false });
      } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error));
        break;
      }
    }
  }

  if (
    issues.length === 0 &&
    /(^|\n)\s*(\\begin\{(?:aligned|align\*?|gather\*?)\}|\\end\{(?:aligned|align\*?|gather\*?)\}|[$]?&|[$]?= &)/m.test(
      withoutDisplays
    )
  ) {
    issues.push('display math 밖에 raw LaTeX 정렬식이 남아 있습니다.');
  }

  return {
    ok: issues.length === 0,
    issues
  };
}

function looksLikeBareMathNeedingDelimiters(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('$') || isMarkdownStructuralLine(trimmed)) {
    return false;
  }

  const hasLatexRelation =
    /\\(?:neq|Longrightarrow|Rightarrow|rightarrow|to|mapsto|in|ni|subseteq?|supseteq?|leq|geq|approx|sim|cong|iff)\b/.test(
      trimmed
    );
  const hasSubOrSup = /[A-Za-z0-9)}\]]\s*[_^]\s*\{?[A-Za-z0-9(\\]/.test(trimmed);
  const hasMathOperators = /[=<>+\-*/()]/.test(trimmed);
  const mostlyMathGlyphs = /^[A-Za-z0-9\\_^{},.=+\-*/()[\]<>|:;!\s]+$/.test(trimmed);

  if (hasLatexRelation && (hasSubOrSup || hasMathOperators) && trimmed.length <= 240) {
    return true;
  }

  if (mostlyMathGlyphs && hasSubOrSup && hasMathOperators && /\\[A-Za-z]+/.test(trimmed) && trimmed.length <= 180) {
    return true;
  }

  return false;
}

function isMarkdownStructuralLine(trimmed: string): boolean {
  return (
    /^#{1,6}\s/.test(trimmed) ||
    /^>\s/.test(trimmed) ||
    /^[-*+]\s/.test(trimmed) ||
    /^\d+\.\s/.test(trimmed) ||
    /^\|/.test(trimmed) ||
    /^```/.test(trimmed)
  );
}

function promoteTaggedInlineMath(markdown: string): string {
  return markdown.replace(/\$([^$\n]*\\tag\{[^}]+\}[^$\n]*)\$/g, (_match, body: string) => `\n$$\n${body.trim()}\n$$\n`);
}

function wrapBareAlignedRows(markdown: string): string {
  const lines = markdown.split('\n');
  const output: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const trimmed = lines[index].trim();
    if (looksLikeAlignedRow(trimmed)) {
      const block: string[] = [trimmed];
      index += 1;
      while (index < lines.length) {
        const next = lines[index].trim();
        if (!next) {
          block.push(next);
          index += 1;
          continue;
        }
        if (!looksLikeAlignedRow(next)) {
          break;
        }
        block.push(next);
        index += 1;
      }

      output.push('$$');
      output.push('\\begin{aligned}');
      output.push(...block.filter(Boolean));
      output.push('\\end{aligned}');
      output.push('$$');
      continue;
    }

    output.push(lines[index]);
    index += 1;
  }

  return output.join('\n');
}

function normalizeBrokenInlineMathReferences(markdown: string): string {
  const lines = markdown.split('\n');
  const normalized: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const current = lines[index];
    const currentTrimmed = current.trim();
    const nextTrimmed = lines[index + 1]?.trim() ?? '';
    const nextNextTrimmed = lines[index + 2]?.trim() ?? '';

    if (
      currentTrimmed &&
      !isMarkdownStructuralLine(currentTrimmed) &&
      isStandaloneInlineMathToken(nextTrimmed) &&
      startsWithRepeatedToken(nextNextTrimmed, nextTrimmed)
    ) {
      normalized.push(joinInlineTokenReference(current, nextTrimmed, nextNextTrimmed));
      index += 2;
      continue;
    }

    normalized.push(current);
  }

  return normalized.join('\n');
}

function joinInlineTokenReference(prefixLine: string, token: string, nextLine: string) {
  const prefix = prefixLine.replace(/\s+$/, '');
  const rest = nextLine.slice(token.length);
  const gap = prefix && !/\s$/.test(prefix) ? ' ' : '';
  return `${prefix}${gap}$${token}$${rest}`;
}

function looksLikeBrokenInlineReferenceBlock(segment: string) {
  return /(^|\n)\s*([A-Za-z][A-Za-z0-9()]*)\s*\n\s*\2(?:\b|[_^(])/.test(segment);
}

function looksLikeAlignedRow(line: string) {
  if (!line || line.includes('$$') || /^\\begin\{/.test(line) || /^\\end\{/.test(line)) {
    return false;
  }

  if (!/^(?:&|=\s*&)/.test(line)) {
    return false;
  }

  return /\\[A-Za-z]+|[=(){}_^]/.test(line);
}

function normalizeDanglingSingleDollarLines(markdown: string): string {
  const lines = markdown.split('\n');
  const normalized: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const current = lines[index].trim();
    const previous = normalized[normalized.length - 1]?.trim() ?? '';
    const next = lines[index + 1]?.trim() ?? '';

    if (current === '$' && (next === '$$' || previous === '$$')) {
      continue;
    }

    normalized.push(lines[index]);
  }

  return normalized.join('\n');
}

function stripDisplayFencesAroundProse(markdown: string): string {
  return markdown.replace(/\$\$\s*\n([\s\S]*?)\n\$\$/g, (block, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) {
      return '';
    }
    if (looksLikePureProseBlock(trimmed)) {
      return trimmed;
    }
    return block;
  });
}

function looksLikePureProseBlock(text: string): boolean {
  if (!text) {
    return false;
  }
  if (/\\(?:begin|end)\{/.test(text)) {
    return false;
  }
  if (/^\s*(?:&|=)/m.test(text)) {
    return false;
  }
  if (/\\\\/.test(text)) {
    return false;
  }
  if (/[=<>_^{}|]/.test(text)) {
    return false;
  }
  if (/\\(?:frac|sqrt|sum|int|lim|sin|cos|tan|sinh|cosh|tanh|varepsilon|delta|alpha|beta|gamma|theta|to|rightarrow|Longrightarrow|operatorname|text)\b/.test(text)) {
    return false;
  }
  return /[가-힣A-Za-z]/.test(text);
}

function sanitizeJsonRecord(record: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    output[key] = sanitizeJsonValue(value);
  }
  return output;
}

function sanitizeJsonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return sanitizeJsonString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (value && typeof value === 'object') {
    const next: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      next[key] = sanitizeJsonValue(nested);
    }
    return next;
  }
  return value;
}

function sanitizeJsonString(input: string): string {
  const strippedControls = input.replace(/\u0000/g, '').replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  let output = '';

  for (let index = 0; index < strippedControls.length; index += 1) {
    const code = strippedControls.charCodeAt(index);
    const char = strippedControls[index];

    if (code >= 0xd800 && code <= 0xdbff) {
      const nextCode = strippedControls.charCodeAt(index + 1);
      if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        output += char + strippedControls[index + 1];
        index += 1;
      }
      continue;
    }

    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }

    output += char;
  }

  return output;
}

function isSuspiciousStandaloneMathLine(current: string, previous: string, next: string) {
  if (!isStandaloneInlineMathToken(current)) {
    return false;
  }

  return startsWithRepeatedToken(next, current) || looksLikeProseCarrier(previous) || looksLikeProseCarrier(next);
}

function isStandaloneInlineMathToken(text: string) {
  if (!text || text.length > 24 || isMarkdownStructuralLine(text)) {
    return false;
  }

  return /^(?:[A-Za-z]|[A-Za-z]\([^)]+\)|[A-Za-z][A-Za-z]?|Im|Re|[A-Za-z0-9]+_[A-Za-z0-9]+|[(){}\[\],])$/.test(text);
}

function startsWithRepeatedToken(line: string, token: string) {
  return !!line && line.startsWith(token) && line !== token;
}

function looksLikeProseCarrier(line: string) {
  return !!line && !isMarkdownStructuralLine(line) && /[가-힣A-Za-z]/.test(line) && line.length > 2;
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

function guessImageContentType(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.tif') || lower.endsWith('.tiff')) return 'image/tiff';
  return 'application/octet-stream';
}

function buildStructuredBookDocuments(
  bookId: string,
  pages: PageOcrOutput[],
  outline: PlannedChapterOutlineEntry[],
  tocPageOrders: number[]
): StructuredBookDocuments {
  const excludedPages = new Set(tocPageOrders);
  const sortedPages = [...pages].filter((page) => !excludedPages.has(page.pageOrder)).sort((a, b) => a.pageOrder - b.pageOrder);
  const sortedOutline = [...outline];
  const chapters: StructuredChapterDocument[] = [];
  let currentMajorTitle = '';
  let currentMajorOrder = 0;
  let currentMajorSlug = '';
  let currentSubOrder = 0;
  let frontMatterOrder = 0;
  let consumedUntil = 0;

  for (let index = 0; index < sortedOutline.length; index += 1) {
    const entry = sortedOutline[index];
    const nextRealStart = sortedOutline.slice(index + 1).find((candidate) => candidate.startPage != null)?.startPage ?? null;
    const nextBodyEntry =
      sortedOutline.slice(index + 1).find((candidate) => candidate.chapterType === ChapterType.BODY && candidate.startPage != null) ?? null;
    const chapterPages =
      entry.startPage == null
        ? []
        : sortedPages.filter(
            (page) =>
              page.pageOrder >= Math.max(entry.startPage!, consumedUntil + 1) &&
              (nextRealStart == null || page.pageOrder < nextRealStart)
          );

    if (entry.chapterType === ChapterType.FRONT_MATTER) {
      frontMatterOrder += 1;
      const trimmedFrontMatterPages =
        chapterPages.length > 0 && nextBodyEntry ? trimTrailingMajorIntroPages(chapterPages, nextBodyEntry.majorTitle) : chapterPages;
      const fallbackFrontMatterPages =
        entry.startPage == null
          ? sortedPages.filter(
              (page) =>
                page.pageOrder > consumedUntil &&
                (nextRealStart == null || page.pageOrder < nextRealStart) &&
                !(nextBodyEntry && isLikelyMajorIntroPage(page.markdown, nextBodyEntry.majorTitle))
            )
          : [];
      const slug = makeSlug(entry.title, `front-${frontMatterOrder}`);
      const pageDocs = (trimmedFrontMatterPages.length > 0 ? trimmedFrontMatterPages : fallbackFrontMatterPages).map<StructuredPageDocument>((page) => ({
        ...page,
        majorOrder: 0,
        majorTitle: 'front-matter',
        majorSlug: 'front-matter',
        subOrder: frontMatterOrder,
        subTitle: entry.title,
        subSlug: slug,
        markdownKey: [`book/${bookId}/front-matter`, `${String(frontMatterOrder).padStart(2, '0')}-${slug}`, `page-${String(page.pageOrder).padStart(4, '0')}.md`].join('/')
      }));

      const hasContent = pageDocs.length > 0;
      const markdown = hasContent
        ? pageDocs.map((page) => page.markdown.trim()).filter(Boolean).join('\n\n').trim()
        : `# ${entry.title}\n\n_목차 또는 앞부분에서 감지되었지만 OCR 본문은 아직 없습니다._`;

      chapters.push({
        chapterOrder: chapters.length + 1,
        chapterType: ChapterType.FRONT_MATTER,
        title: entry.title,
        slug,
        hasContent,
        markdownKey: [`book/${bookId}/front-matter`, `${String(frontMatterOrder).padStart(2, '0')}-${slug}`, 'index.md'].join('/'),
        markdown,
        pages: pageDocs
      });
      if (pageDocs.length > 0) {
        consumedUntil = Math.max(consumedUntil, pageDocs[pageDocs.length - 1].pageOrder);
      }
      continue;
    }

    const majorChanged = entry.majorTitle !== currentMajorTitle;
    if (majorChanged) {
      currentMajorTitle = entry.majorTitle;
      currentMajorOrder += 1;
      currentMajorSlug = makeSlug(currentMajorTitle, `part-${currentMajorOrder}`);
      currentSubOrder = 0;
    }

    currentSubOrder += 1;
    const subSlug = makeSlug(entry.subTitle, `section-${currentSubOrder}`);
    const leadingMajorPages =
      majorChanged && entry.startPage != null
        ? collectLeadingMajorIntroPages(sortedPages, consumedUntil, entry.startPage, entry.majorTitle)
        : [];
    const pageDocs = [...leadingMajorPages, ...chapterPages].map<StructuredPageDocument>((page) => ({
      ...page,
      majorOrder: currentMajorOrder,
      majorTitle: currentMajorTitle,
      majorSlug: currentMajorSlug,
      subOrder: currentSubOrder,
      subTitle: entry.subTitle,
      subSlug,
      markdownKey: [
        `book/${bookId}/chapters`,
        `${String(currentMajorOrder).padStart(2, '0')}-${currentMajorSlug}`,
        `${String(currentSubOrder).padStart(2, '0')}-${subSlug}`,
        `page-${String(page.pageOrder).padStart(4, '0')}.md`
      ].join('/')
    }));

    const hasContent = pageDocs.length > 0;
    const markdown = hasContent
      ? pageDocs.map((page) => page.markdown.trim()).filter(Boolean).join('\n\n').trim()
      : `# ${currentMajorTitle}\n\n## ${entry.subTitle}\n\n_목차에서 감지되었지만 OCR 본문은 아직 없습니다._`;

    chapters.push({
      chapterOrder: chapters.length + 1,
      chapterType: ChapterType.BODY,
      title: `${currentMajorTitle} / ${entry.subTitle}`,
      slug: `${currentMajorSlug}-${subSlug}`,
      hasContent,
      markdownKey: [
        `book/${bookId}/chapters`,
        `${String(currentMajorOrder).padStart(2, '0')}-${currentMajorSlug}`,
        `${String(currentSubOrder).padStart(2, '0')}-${subSlug}`,
        'index.md'
      ].join('/'),
      markdown,
      pages: pageDocs
    });
    if (pageDocs.length > 0) {
      consumedUntil = Math.max(consumedUntil, pageDocs[pageDocs.length - 1].pageOrder);
    }
  }

  const fullMarkdown = chapters
    .map((chapter) => {
      if (chapter.chapterType === ChapterType.FRONT_MATTER) {
        return chapter.markdown.trim();
      }
      const [majorTitle, subTitle] = chapter.title.split(' / ');
      return `# ${majorTitle}\n\n## ${subTitle}\n\n${chapter.markdown}`.trim();
    })
    .join('\n\n');

  return { chapters, fullMarkdown };
}

function buildCandidateMatches(pages: PageOcrOutput[], draft: OutlineDraft, tocPageOrders: Set<number>): CandidateMatchEntry[] {
  const matches: CandidateMatchEntry[] = [];
  for (const entry of draft.frontMatter) {
    matches.push({
      chapterType: ChapterType.FRONT_MATTER,
      title: entry.title,
      majorTitle: '',
      subTitle: '',
      tocLocator: null,
      candidates: findPageCandidates(pages, entry.title, undefined, tocPageOrders)
    });
  }

  for (const entry of draft.chapters) {
    matches.push({
      chapterType: ChapterType.BODY,
      title: `${entry.majorTitle} / ${entry.subTitle}`,
      majorTitle: entry.majorTitle,
      subTitle: entry.subTitle,
      tocLocator: entry.tocLocator,
      candidates: findPageCandidates(pages, entry.subTitle, entry.majorTitle, tocPageOrders)
    });
  }

  return matches;
}

function resolveOutlineStartsLocally(pages: PageOcrOutput[], draft: OutlineDraft): PlannedChapterOutlineEntry[] {
  const tocPageOrders = new Set(draft.tocPageOrders);
  const candidates = buildCandidateMatches(pages, draft, tocPageOrders);
  const resolved: PlannedChapterOutlineEntry[] = [];
  const estimatedOffset = estimateTocToOcrOffset(candidates);
  const maxPageOrder = pages.reduce((max, page) => Math.max(max, page.pageOrder), 0);
  const firstContentPage = pages.find((page) => !tocPageOrders.has(page.pageOrder))?.pageOrder ?? 1;
  let lastAssignedPage = 0;

  for (const entry of candidates) {
    const orderedCandidates = [...entry.candidates]
      .filter((candidate) => !candidate.signals.includes('toc-page'))
      .sort((a, b) => {
        const scoreDiff = scoreLocalCandidate(b.signals) - scoreLocalCandidate(a.signals);
        if (scoreDiff !== 0) {
          return scoreDiff;
        }
        return a.pageOrder - b.pageOrder;
      });

    const selected = orderedCandidates.find((candidate) => candidate.pageOrder > lastAssignedPage) ?? orderedCandidates[0] ?? null;
    const hasLocatorMapping = estimatedOffset != null && entry.tocLocator != null;
    let startPage = hasLocatorMapping ? Number(entry.tocLocator) + estimatedOffset : null;

    if (startPage != null && (startPage < firstContentPage || startPage > maxPageOrder || tocPageOrders.has(startPage))) {
      startPage = null;
    }

    // If this TOC entry already has a printed-page locator, trust that locator.
    // When the mapped page falls outside the uploaded OCR range, keep it empty so
    // the chapter remains a placeholder until more pages are uploaded later.
    if (startPage == null && selected && entry.tocLocator == null) {
      startPage = selected.pageOrder;
    }

    if (startPage != null && startPage <= lastAssignedPage) {
      startPage = null;
    }

    if (entry.chapterType === ChapterType.FRONT_MATTER) {
      resolved.push({
        chapterType: ChapterType.FRONT_MATTER,
        title: entry.title,
        majorTitle: '',
        subTitle: '',
        tocLocator: null,
        startPage
      });
      if (startPage != null) {
        lastAssignedPage = Math.max(lastAssignedPage, startPage);
      }
      continue;
    }

    resolved.push({
      chapterType: ChapterType.BODY,
      title: entry.title,
      majorTitle: entry.majorTitle,
      subTitle: entry.subTitle,
      tocLocator: entry.tocLocator,
      startPage
    });
    if (startPage != null) {
      lastAssignedPage = Math.max(lastAssignedPage, startPage);
    }
  }

  return normalizeResolvedPlan(resolved, draft);
}

function estimateTocToOcrOffset(candidates: CandidateMatchEntry[]) {
  const offsets = candidates
    .filter((entry) => entry.chapterType === ChapterType.BODY && entry.tocLocator != null)
    .map((entry) => {
      const best = [...entry.candidates]
        .filter((candidate) => !candidate.signals.includes('toc-page'))
        .sort((a, b) => {
          const scoreDiff = scoreLocalCandidate(b.signals) - scoreLocalCandidate(a.signals);
          if (scoreDiff !== 0) {
            return scoreDiff;
          }
          return a.pageOrder - b.pageOrder;
        })[0];

      if (
        !best ||
        !best.signals.some(
          (signal) => signal === 'page-top-heading' || signal.startsWith('heading-l1') || signal.startsWith('heading-l2')
        )
      ) {
        return null;
      }

      const offset = best.pageOrder - entry.tocLocator!;
      if (!Number.isFinite(offset) || offset < 0 || offset > 40) {
        return null;
      }

      return offset;
    })
    .filter((offset): offset is number => offset != null)
    .sort((a, b) => a - b);

  if (offsets.length === 0) {
    return null;
  }

  return offsets[Math.floor(offsets.length / 2)];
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
      if (page.markdown.trimStart().toLowerCase().startsWith(`# ${primary}`) || page.markdown.trimStart().toLowerCase().startsWith(`## ${primary}`)) {
        signals.push('page-top-heading');
      }

      return {
        pageOrder: page.pageOrder,
        signals,
        snippet
      };
    })
    .filter((candidate) => candidate.signals.length > 0)
    .slice(0, 6);
}

function normalizeResolvedPlan(plan: PlannedChapterOutlineEntry[], draft: OutlineDraft): PlannedChapterOutlineEntry[] {
  const normalized: PlannedChapterOutlineEntry[] = [];

  for (const entry of draft.frontMatter) {
    const matched = plan.find(
      (candidate) => candidate.chapterType === ChapterType.FRONT_MATTER && candidate.title === entry.title
    );
    normalized.push(
      matched ?? {
        chapterType: ChapterType.FRONT_MATTER,
        title: entry.title,
        majorTitle: '',
        subTitle: '',
        tocLocator: null,
        startPage: null
      }
    );
  }

  for (const entry of draft.chapters) {
    const matched = plan.find(
      (candidate) =>
        candidate.chapterType === ChapterType.BODY &&
        candidate.majorTitle === entry.majorTitle &&
        candidate.subTitle === entry.subTitle
    );
    normalized.push(
      matched ?? {
        chapterType: ChapterType.BODY,
        title: `${entry.majorTitle} / ${entry.subTitle}`,
        majorTitle: entry.majorTitle,
        subTitle: entry.subTitle,
        tocLocator: entry.tocLocator,
        startPage: null
      }
    );
  }

  return normalized;
}

function extractOutlineFromLocalToc(pages: PageOcrOutput[]): OutlineDraft {
  const tocPages = pages.filter((page) => isLikelyTocPage(page.markdown));
  const tocPageOrders = tocPages.map((page) => page.pageOrder);
  const chapters: Array<{ majorTitle: string; subTitle: string; tocLocator: number | null }> = [];
  const seen = new Set<string>();
  let currentMajorTitle = '';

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
        currentMajorTitle = splitTocLocator(majorMatch[2]).title;
        continue;
      }

      const subMatch = line.match(/^(\d+)\.(\d+)\s+(.+?)$/);
      if (subMatch && currentMajorTitle) {
        const locator = splitTocLocator(subMatch[3]);
        const subTitle = locator.title;
        if (!subTitle) {
          continue;
        }
        const key = `${currentMajorTitle}::${subTitle}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        chapters.push({
          majorTitle: currentMajorTitle,
          subTitle,
          tocLocator: locator.page
        });
      }
    }
  }

  const frontMatter: Array<{ title: string }> = [];
  const firstTocPage = tocPageOrders[0] ?? null;
  if (firstTocPage) {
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
  }

  return {
    tocPageOrders,
    frontMatter,
    chapters
  };
}

function collectLeadingMajorIntroPages(
  pages: PageOcrOutput[],
  consumedUntil: number,
  startPage: number,
  majorTitle: string
) {
  const lookback = pages.filter((page) => page.pageOrder > consumedUntil && page.pageOrder < startPage);
  const collected: PageOcrOutput[] = [];
  for (let index = lookback.length - 1; index >= 0; index -= 1) {
    const page = lookback[index];
    if (!isLikelyMajorIntroPage(page.markdown, majorTitle)) {
      break;
    }
    collected.unshift(page);
  }
  return collected;
}

function trimTrailingMajorIntroPages(pages: PageOcrOutput[], nextMajorTitle: string) {
  const trimmed = [...pages];
  while (trimmed.length > 0 && isLikelyMajorIntroPage(trimmed[trimmed.length - 1].markdown, nextMajorTitle)) {
    trimmed.pop();
  }
  return trimmed;
}

function isLikelyMajorIntroPage(markdown: string, majorTitle: string) {
  const normalizedMajor = normalizeTitle(majorTitle).toLowerCase();
  if (!normalizedMajor) {
    return false;
  }
  const trimmed = markdown.trim();
  const head = trimmed.slice(0, 240).toLowerCase();
  if (!head.includes(normalizedMajor)) {
    return false;
  }
  return /^#\s*\d+\s*장(?:\s|$)/m.test(trimmed) || /^#\s*[ivxlcdm]+(?:\s|$)/m.test(trimmed) || /^#\s*부록(?:\s|$)/m.test(trimmed);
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

function splitTocLocator(input: string) {
  const normalized = normalizeTitle(input);
  const match = normalized.match(/^(.*?)(?:\s+(\d+|[ivxlcdm]+))$/i);
  if (!match) {
    return { title: normalized, page: null as number | null };
  }

  const locator = match[2];
  const page = /^\d+$/.test(locator) ? Number(locator) : null;
  return {
    title: normalizeTitle(match[1]),
    page
  };
}

function validateStructuredBookDraft(structuredBook: StructuredBookDocuments, draft: OutlineDraft) {
  const expectedBodyCount = draft.chapters.length;
  if (expectedBodyCount === 0) {
    return;
  }

  const actualBodyCount = structuredBook.chapters.filter((chapter) => chapter.chapterType === ChapterType.BODY).length;
  const minimumAcceptable = expectedBodyCount >= 8 ? Math.max(4, Math.ceil(expectedBodyCount * 0.4)) : Math.max(1, Math.ceil(expectedBodyCount * 0.5));

  if (actualBodyCount < minimumAcceptable) {
    throw new BadRequestException(
      `구조 정리 결과가 비정상적으로 적습니다. 예상 본문 챕터 ${expectedBodyCount}개 중 ${actualBodyCount}개만 생성되었습니다.`
    );
  }
}

function validateStructureAgainstExisting(structuredBook: StructuredBookDocuments, existingChapterCount: number) {
  if (existingChapterCount <= 1) {
    return;
  }

  const actualChapterCount = structuredBook.chapters.length;
  const minimumAcceptable = Math.max(2, Math.ceil(existingChapterCount * 0.5));
  if (actualChapterCount < minimumAcceptable) {
    throw new BadRequestException(
      `구조 정리 결과가 기존 구조보다 비정상적으로 적습니다. 기존 ${existingChapterCount}개 대비 ${actualChapterCount}개만 생성되었습니다.`
    );
  }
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

function summarizeMarkdownForStructure(markdown: string, maxLength: number) {
  const compact = markdown
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 12)
    .join(' | ');
  return compact.slice(0, maxLength);
}

function normalizeTitle(input: string): string {
  return input.replace(/\s+/g, ' ').replace(/^[-*#\s]+/, '').trim();
}

function makeSlug(input: string, fallback: string): string {
  return slugify(input, { lower: true, strict: true }) || fallback;
}

function parseJsonObject<T>(raw: string): T | null {
  const trimmed = raw.trim();
  const direct = safeJsonParse<T>(trimmed);
  if (direct) {
    return direct;
  }

  const match = trimmed.match(/\{[\s\S]*\}/);
  if (!match) {
    return null;
  }

  return safeJsonParse<T>(match[0]);
}

function safeJsonParse<T>(raw: string): T | null {
  try {
    const parsed = JSON.parse(raw) as T;
    if (!isPlainObject(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObjectArray<T extends Record<string, unknown>>(value: unknown): T[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is T => isPlainObject(entry));
  }

  if (isPlainObject(value)) {
    return [value as T];
  }

  return [];
}

function dedupeTitles(values: string[]) {
  return values.filter((value, index, array) => value && array.indexOf(value) === index);
}

function dedupeNumbers(values: number[]) {
  return values.filter((value, index, array) => Number.isInteger(value) && value > 0 && array.indexOf(value) === index);
}

function sanitizeModelResponseContent(content?: string | null) {
  if (!content) {
    return '';
  }

  return content
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json|markdown|md|latex|tex)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function sanitizeModelMarkdownResponse(content?: string | null) {
  return sanitizeModelResponseContent(content);
}

class RepairCancelledError extends Error {
  constructor(message = '복구 작업이 중단되었습니다.') {
    super(message);
    this.name = 'RepairCancelledError';
  }
}

function isRepairCancelledError(error: unknown): error is RepairCancelledError {
  return error instanceof RepairCancelledError || (error instanceof Error && error.name === 'RepairCancelledError');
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
    /server has closed the connection/i.test(message) ||
    /can't reach database server/i.test(message) ||
    /connection error/i.test(message) ||
    /read ECONNRESET/i.test(message)
  );
}

function formatErrorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function throwIfRepairCancelled(signal?: AbortSignal) {
  if (!signal?.aborted) {
    return;
  }

  const reason = signal.reason;
  if (isRepairCancelledError(reason)) {
    throw reason;
  }

  if (reason instanceof Error) {
    throw new RepairCancelledError(reason.message);
  }

  throw new RepairCancelledError(typeof reason === 'string' ? reason : '복구 작업이 중단되었습니다.');
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
