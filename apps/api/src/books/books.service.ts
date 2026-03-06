import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException
} from '@nestjs/common';
import { UserRole } from '@book2md/shared';
import { ChapterType, Prisma, UploadJobStatus } from '@prisma/client';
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
  startPage: number | null;
}

interface OutlineDraft {
  tocPageOrders: number[];
  frontMatter: Array<{ title: string }>;
  chapters: Array<{ majorTitle: string; subTitle: string }>;
}

interface CandidateMatchEntry {
  chapterType: ChapterType;
  title: string;
  majorTitle: string;
  subTitle: string;
  candidates: Array<{
    pageOrder: number;
    signals: string[];
    snippet: string;
  }>;
}

export interface LlmTaskStatusView {
  state: 'IDLE' | 'RUNNING' | 'COMPLETED' | 'FAILED';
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

interface MarkdownRepairSnapshot {
  backupKey: string;
  pageCount: number;
  createdAt?: string;
}

export interface ChapterPageView {
  id: string;
  pageOrder: number;
  sourcePath: string;
  imageKey: string | null;
  markdownKey: string | null;
  markdown: string;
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

@Injectable()
export class BooksService {
  private readonly logger = new Logger(BooksService.name);
  private readonly llmOperations = new Map<string, Promise<void>>();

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

    return {
      ...book,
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

    const modelId = await this.systemService.resolveDefaultOcrModel();
    if (!modelId) {
      throw new BadRequestException('No OCR model is available');
    }

    const nextJob = await this.prisma.bookUploadJob.create({
      data: {
        bookId,
        type: prevJob.type,
        sourceKey: prevJob.sourceKey,
        status: UploadJobStatus.PENDING,
        restartFromJobId: prevJob.id,
        pauseRequested: false,
        cancelRequested: false
      }
    });

    const payload: Record<string, unknown> = {
      jobId: nextJob.id,
      type: prevJob.type,
      modelId
    };
    if (prevJob.type === 'ZIP') {
      payload.sourceKey = prevJob.sourceKey;
    } else {
      payload.sourceKeys = parseImageKeys(prevJob.sourceKey);
    }

    const queueJobId = await this.queueService.enqueueUpload(payload);
    await this.prisma.bookUploadJob.update({
      where: { id: nextJob.id },
      data: { queueJobId: queueJobId ?? null }
    });
    await this.createJobEvent(nextJob.id, 'JOB_RESTARTED', { fromJobId: prevJob.id, modelId });

    return { restarted: true, jobId: nextJob.id };
  }

  async deleteUploadJob(user: UserContext, bookId: string, jobId: string) {
    const job = await this.assertJobWritable(user, bookId, jobId);
    if (job.status === UploadJobStatus.PROCESSING) {
      throw new ConflictException('Cannot delete processing job. Pause or cancel first.');
    }

    if (job.status === UploadJobStatus.PENDING && job.queueJobId) {
      const removeResult = await this.queueService.removeQueuedJob(job.queueJobId);
      if (removeResult.reason === 'locked') {
        throw new ConflictException('Cannot delete processing job. Pause or cancel first.');
      }
      if (removeResult.reason === 'error') {
        throw new ConflictException('Failed to remove queued job safely. Try again.');
      }
    }

    const pages = await this.prisma.bookPage.findMany({
      where: { jobId: job.id },
      select: { imageKey: true, markdownKey: true }
    });
    const chapters = await this.prisma.bookChapter.findMany({
      where: { sourceJobId: job.id },
      select: { markdownKey: true }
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

    try {
      await this.s3Service.deleteObjects(s3Keys);
    } catch {
      // Continue deleting DB rows even if object cleanup is partially unavailable.
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.bookFullDocument.deleteMany({ where: { sourceJobId: job.id } });
      await tx.bookChapter.deleteMany({ where: { sourceJobId: job.id } });
      await tx.bookPage.deleteMany({ where: { jobId: job.id } });
      await tx.jobEvent.deleteMany({ where: { jobId: job.id } });
      await tx.bookUploadJob.delete({ where: { id: job.id } });
    });

    return { deleted: true, jobId: job.id, removedS3Objects: s3Keys.length };
  }

  async rebuildBookStructure(user: UserContext, bookId: string) {
    await this.assertBookWritable(user, bookId);

    const sourceJob = await this.findLatestCompletedSourceJob(bookId);

    if (!sourceJob) {
      throw new BadRequestException('LLM 구조 정리를 실행할 OCR 결과가 없습니다.');
    }

    const modelId = await this.resolveSourceJobModelId(sourceJob.id);
    if (!modelId) {
      throw new BadRequestException('이전 OCR 작업의 모델 정보를 찾을 수 없습니다.');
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
    if (currentTask.state === 'RUNNING') {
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

    const modelId = await this.resolveSourceJobModelId(sourceJob.id);
    if (!modelId) {
      throw new BadRequestException('이전 OCR 작업의 모델 정보를 찾을 수 없습니다.');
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

    if (pageOutputs.length === 0) {
      throw new BadRequestException('복구할 OCR 텍스트가 없습니다.');
    }

    const targetedPages = pageOutputs.filter((page) => extractMathRepairSegments(normalizeMarkdownForRepair(page.markdown)).length > 0).length;
    const currentTask = await this.readSingleLlmTaskStatus(sourceJob.id, 'REPAIR');
    if (currentTask.state === 'RUNNING') {
      return {
        accepted: true,
        bookId,
        sourceJobId: sourceJob.id,
        modelId,
        task: currentTask
      };
    }

    await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
      state: 'RUNNING',
      label: '수식 복구 준비 중',
      processed: 0,
      total: Math.max(targetedPages, 1),
      modelId,
      message: targetedPages > 0 ? `${targetedPages}개 페이지의 수식 구간을 검사합니다.` : '복구가 필요한 수식 구간을 찾는 중입니다.'
    });

    void this.runBackgroundOperation(`repair:${sourceJob.id}`, async () => {
      try {
        const repairResult = await this.repairPageMarkdownsWithLlm(modelId, pageOutputs, async (progress) => {
          await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
            state: 'RUNNING',
            label: '수식/Markdown 복구 중',
            processed: progress.processed,
            total: Math.max(progress.total, 1),
            modelId,
            message: `페이지 ${progress.pageOrder} 복구 중`
          });
        });

        const changedPages = repairResult.pages
          .map((page) => {
            const original = pages.find((candidate) => candidate.pageOrder === page.pageOrder);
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

        for (const page of repairResult.pages) {
          const original = pages.find((candidate) => candidate.pageOrder === page.pageOrder);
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

          if (original?.markdownKey) {
            await this.s3Service.putObject(original.markdownKey, page.markdown, 'text/markdown');
          }
        }

        await this.rebuildStoredChapterMarkdowns(bookId, sourceJob.id);
        await this.createJobEvent(sourceJob.id, 'MARKDOWN_REPAIRED', {
          modelId,
          pages: repairResult.pages.length,
          repairedPages: repairResult.repairedCount,
          targetedPages: repairResult.targetedPages
        });
        await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
          state: 'COMPLETED',
          label: '수식/Markdown 복구 완료',
          processed: Math.max(repairResult.targetedPages, 1),
          total: Math.max(repairResult.targetedPages, 1),
          modelId,
          message:
            repairResult.targetedPages > 0
              ? `${repairResult.repairedCount}개 페이지를 수정했습니다.`
              : '복구가 필요한 수식 구간이 없었습니다.'
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`LLM markdown repair failed for book ${bookId}: ${message}`);
        await this.writeLlmTaskStatus(sourceJob.id, 'REPAIR', {
          state: 'FAILED',
          label: '수식/Markdown 복구 실패',
          processed: 0,
          total: Math.max(targetedPages, 1),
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
        label: '수식 복구 준비 중',
        processed: 0,
        total: Math.max(targetedPages, 1),
        modelId,
        message: targetedPages > 0 ? `${targetedPages}개 페이지의 수식 구간을 검사합니다.` : '복구가 필요한 수식 구간을 찾는 중입니다.'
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
    if (currentTask.state === 'RUNNING') {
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
    await this.prisma.jobEvent.create({
      data: {
        jobId,
        type,
        payload: payload as Prisma.JsonObject
      }
    });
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

  private async repairPageMarkdownsWithLlm(
    modelId: string,
    pages: PageOcrOutput[],
    onProgress?: (progress: { processed: number; total: number; pageOrder: number }) => Promise<void> | void
  ): Promise<{ pages: PageOcrOutput[]; repairedCount: number; targetedPages: number }> {
    const repairedPages: PageOcrOutput[] = [];
    const targetedPages = pages.filter((page) => extractMathRepairSegments(normalizeMarkdownForRepair(page.markdown)).length > 0);
    let processed = 0;
    let repairedCount = 0;

    for (const page of pages) {
      const normalizedMarkdown = normalizeMarkdownForRepair(page.markdown);
      const segments = extractMathRepairSegments(normalizedMarkdown);

      if (!shouldRepairMathMarkdown(page.markdown) && normalizedMarkdown === page.markdown) {
        repairedPages.push(page);
        continue;
      }

      if (segments.length === 0) {
        if (normalizedMarkdown !== page.markdown) {
          repairedCount += 1;
        }
        repairedPages.push({
          ...page,
          markdown: normalizedMarkdown
        });
        continue;
      }

      const prompt = [
        'You are repairing malformed LaTeX segments extracted from OCR markdown.',
        'Only repair the provided segments. Do not rewrite prose or headings.',
        'Rules:',
        '- Preserve mathematical meaning.',
        '- Return strict JSON only.',
        '- Each repaired segment must be valid standalone LaTeX or valid math markdown content.',
        '- If a segment contains aligned/align/equation/cases/matrix environments, make them valid and self-contained.',
        '- Do not add code fences or explanations.',
        '',
        JSON.stringify({
          pageOrder: page.pageOrder,
          segments
        })
      ].join('\n');

      try {
        const repairedResponse = parseJsonObject<{ segments?: Array<{ id?: string; repaired?: string | null }> }>(
          await this.callOcrModel(modelId, [
            {
              role: 'system',
              content: 'Return strict JSON only. No markdown fences. No explanations.'
            },
            {
              role: 'user',
              content: prompt
            }
          ])
        );
        const repairedMarkdown = applyMathSegmentRepairs(normalizedMarkdown, segments, repairedResponse);
        processed += 1;
        await onProgress?.({
          processed,
          total: targetedPages.length,
          pageOrder: page.pageOrder
        });
        if (repairedMarkdown !== page.markdown) {
          repairedCount += 1;
        }

        repairedPages.push({
          ...page,
          markdown: repairedMarkdown || normalizedMarkdown
        });
      } catch (error) {
        this.logger.warn(`LLM markdown repair failed for page ${page.pageOrder}: ${String(error)}`);
        processed += 1;
        await onProgress?.({
          processed,
          total: targetedPages.length,
          pageOrder: page.pageOrder
        });
        repairedPages.push({
          ...page,
          markdown: normalizedMarkdown
        });
      }
    }

    return {
      pages: repairedPages,
      repairedCount,
      targetedPages: targetedPages.length
    };
  }

  private async extractOutlineWithLlm(modelId: string, pages: PageOcrOutput[]): Promise<OutlineDraft> {
    const summaries = pages.map((page) => ({
      pageOrder: page.pageOrder,
      headings: extractHeadings(page.markdown)
        .slice(0, 8)
        .map((heading) => `${'#'.repeat(Math.min(heading.level, 4))} ${heading.title}`),
      preview: summarizeMarkdownForStructure(page.markdown, 900)
    }));

    const prompt = [
      'You are analyzing OCR output from a textbook.',
      'First identify front matter, table-of-contents pages, and the canonical body outline.',
      'Front matter includes foreword, preface, author note, introduction note, how to use this book, acknowledgements, and similar pages before the main body.',
      'Do not include table of contents itself as a chapter.',
      'For body chapters, use the canonical titles from table of contents if present.',
      'Do NOT treat examples, exercises, quizzes, summaries, notes, appendices mentioned in running text, or theorem labels as sub chapters.',
      'Return strict JSON only with this schema:',
      '{"tocPageOrders":[2,3],"frontMatter":[{"title":"머리말"}],"chapters":[{"majorTitle":"극한","subTitle":"함수의 극한"}]}',
      'Rules:',
      '- frontMatter is ordered.',
      '- chapters is ordered by reading order.',
      '- If table of contents is absent, infer the best possible outline from actual headings.',
      '- majorTitle and subTitle must be concise.',
      '',
      JSON.stringify({ pages: summaries })
    ].join('\n');

    const response = await this.callOcrModel(modelId, [
      {
        role: 'system',
        content: 'Return strict JSON only. No markdown fences. No explanations.'
      },
      {
        role: 'user',
        content: prompt
      }
    ]);

    const parsed = parseJsonObject<{
      tocPageOrders?: number[];
      frontMatter?: Array<{ title?: string | null }>;
      chapters?: Array<{ majorTitle?: string | null; subTitle?: string | null }>;
    }>(response);

    if (!parsed) {
      throw new BadRequestException('LLM 목차 초안 응답을 해석하지 못했습니다.');
    }

    const frontMatter = (parsed.frontMatter ?? [])
      .map((entry) => normalizeTitle(entry.title ?? ''))
      .filter(Boolean)
      .filter((title, index, arr) => arr.indexOf(title) === index)
      .map((title) => ({ title }));

    const chapters = (parsed.chapters ?? [])
      .map((entry) => ({
        majorTitle: normalizeTitle(entry.majorTitle ?? ''),
        subTitle: normalizeTitle(entry.subTitle ?? '')
      }))
      .filter((entry) => entry.majorTitle && entry.subTitle)
      .filter(
        (entry, index, arr) =>
          arr.findIndex((candidate) => candidate.majorTitle === entry.majorTitle && candidate.subTitle === entry.subTitle) === index
      );

    if (frontMatter.length === 0 && chapters.length === 0) {
      throw new BadRequestException('LLM 목차 초안에서 유효한 구조를 찾지 못했습니다.');
    }

    return {
      tocPageOrders: (parsed.tocPageOrders ?? []).filter((pageOrder) => Number.isInteger(pageOrder) && pageOrder > 0),
      frontMatter,
      chapters
    };
  }

  private async resolveOutlineStartsWithLlm(
    modelId: string,
    pages: PageOcrOutput[],
    draft: OutlineDraft
  ): Promise<PlannedChapterOutlineEntry[]> {
    const candidates = buildCandidateMatches(pages, draft, new Set(draft.tocPageOrders));
    const prompt = [
      'You are verifying whether a matched title occurrence is the real section start or just a mention.',
      'Use the canonical outline below and candidate OCR snippets.',
      'Classify starts carefully.',
      'A real start usually appears as a heading or page-top title and should not be just a reference inside body text.',
      'Candidates marked with toc-page are from table-of-contents pages and should not be used as real content starts.',
      'Examples, example problems, exercises, summaries, notes, and theorem labels are not sub chapter starts.',
      'Front matter items can appear before the first main chapter.',
      'Return strict JSON only with this schema:',
      '{"entries":[{"chapterType":"FRONT_MATTER","title":"머리말","majorTitle":"","subTitle":"","startPage":1},{"chapterType":"BODY","title":"극한 / 함수의 극한","majorTitle":"극한","subTitle":"함수의 극한","startPage":12}]}',
      '',
      JSON.stringify({ candidates })
    ].join('\n');

    const response = await this.callOcrModel(modelId, [
      {
        role: 'system',
        content: 'Return strict JSON only. No markdown fences. No explanations.'
      },
      {
        role: 'user',
        content: prompt
      }
    ]);

    const parsed = parseJsonObject<{
      entries?: Array<{
        chapterType?: ChapterType | string;
        title?: string | null;
        majorTitle?: string | null;
        subTitle?: string | null;
        startPage?: number | null;
      }>;
    }>(response);

    if (!parsed?.entries) {
      throw new BadRequestException('LLM 시작 페이지 판정 응답을 해석하지 못했습니다.');
    }

    const plan: PlannedChapterOutlineEntry[] = [];
    for (const entry of parsed.entries) {
      const chapterType = entry.chapterType === 'FRONT_MATTER' ? ChapterType.FRONT_MATTER : ChapterType.BODY;
      const title = normalizeTitle(entry.title ?? '');
      const majorTitle = normalizeTitle(entry.majorTitle ?? '');
      const subTitle = normalizeTitle(entry.subTitle ?? '');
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
        startPage
      });
    }

    if (plan.length === 0) {
      throw new BadRequestException('LLM 시작 페이지 판정 결과가 비어 있습니다.');
    }

    return normalizeResolvedPlan(plan, draft);
  }

  private async callOcrModel(
    modelId: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
  ): Promise<string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (env.ocrApiKey) {
      headers.Authorization = `Bearer ${env.ocrApiKey}`;
    }

    const base = env.ocrBaseUrl.endsWith('/v1') ? env.ocrBaseUrl : `${env.ocrBaseUrl.replace(/\/$/, '')}/v1`;
    const response = await this.modelLock.runExclusive(() =>
      fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: modelId,
          temperature: 0,
          max_tokens: 4000,
          messages
        })
      })
    );

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new BadRequestException(`LLM 구조 정리 요청 실패: ${response.status}${body ? ` - ${body.slice(0, 200)}` : ''}`);
    }

    const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = json.choices?.[0]?.message?.content?.trim();
    if (!content) {
      throw new BadRequestException('LLM 구조 정리 응답이 비어 있습니다.');
    }
    return content;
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
    const event = await this.prisma.jobEvent.findFirst({
      where: {
        jobId: sourceJobId,
        type: `LLM_${taskType}_STATUS`
      },
      orderBy: { createdAt: 'desc' }
    });

    if (!event) {
      return defaultLlmTaskStatus(
        taskType === 'REPAIR' ? '수식/Markdown 복구 대기' : taskType === 'STRUCTURE' ? '구조 정리 대기' : '복구 이전 상태 되돌리기 대기'
      );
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
      label:
        payload.label ??
        (taskType === 'REPAIR' ? '수식/Markdown 복구 대기' : taskType === 'STRUCTURE' ? '구조 정리 대기' : '복구 이전 상태 되돌리기 대기'),
      processed: typeof payload.processed === 'number' ? payload.processed : 0,
      total: typeof payload.total === 'number' ? payload.total : 0,
      message: payload.message,
      modelId: payload.modelId,
      updatedAt: event.createdAt.toISOString()
    };
  }

  private async writeLlmTaskStatus(
    sourceJobId: string,
    taskType: 'REPAIR' | 'STRUCTURE' | 'RESTORE',
    payload: Omit<LlmTaskStatusView, 'updatedAt'>
  ) {
    await this.createJobEvent(sourceJobId, `LLM_${taskType}_STATUS`, payload as Record<string, unknown>);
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
  return fenced ? fenced[1].trim() : trimmed;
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
    const mathy =
      /\\begin\{|\\end\{|\\[A-Za-z]+/.test(line) ||
      ((line.includes('$') || line.includes('^') || line.includes('_')) && /[=(){}[\]]/.test(line)) ||
      /^\s*[\\$]/.test(line);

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

function looksBrokenMathSegment(segment: string): boolean {
  const dollarCount = (segment.match(/\$/g) ?? []).length;
  const beginCount = (segment.match(/\\begin\{/g) ?? []).length;
  const endCount = (segment.match(/\\end\{/g) ?? []).length;
  const hasLatexCommand = /\\[A-Za-z]+/.test(segment);
  const hasDisplayFence = /\$\$[\s\S]*\$\$/.test(segment);
  const hasInlineFence = /\$[^$]+\$/.test(segment);
  const hasMathEnv = /\\begin\{(?:aligned|align|equation|cases|matrix|pmatrix|bmatrix|vmatrix)/.test(segment);

  if (dollarCount % 2 === 1) {
    return true;
  }
  if (beginCount !== endCount) {
    return true;
  }
  if (hasMathEnv && !hasDisplayFence) {
    return true;
  }
  if (hasLatexCommand && !hasDisplayFence && !hasInlineFence) {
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

  for (let index = 0; index < sortedOutline.length; index += 1) {
    const entry = sortedOutline[index];
    const nextRealStart = sortedOutline.slice(index + 1).find((candidate) => candidate.startPage != null)?.startPage ?? null;
    const chapterPages =
      entry.startPage == null
        ? []
        : sortedPages.filter(
            (page) => page.pageOrder >= entry.startPage! && (nextRealStart == null || page.pageOrder < nextRealStart)
          );

    if (entry.chapterType === ChapterType.FRONT_MATTER) {
      frontMatterOrder += 1;
      const slug = makeSlug(entry.title, `front-${frontMatterOrder}`);
      const pageDocs = chapterPages.map<StructuredPageDocument>((page) => ({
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
      continue;
    }

    if (entry.majorTitle !== currentMajorTitle) {
      currentMajorTitle = entry.majorTitle;
      currentMajorOrder += 1;
      currentMajorSlug = makeSlug(currentMajorTitle, `part-${currentMajorOrder}`);
      currentSubOrder = 0;
    }

    currentSubOrder += 1;
    const subSlug = makeSlug(entry.subTitle, `section-${currentSubOrder}`);
    const pageDocs = chapterPages.map<StructuredPageDocument>((page) => ({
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
      candidates: findPageCandidates(pages, entry.title, undefined, tocPageOrders)
    });
  }

  for (const entry of draft.chapters) {
    matches.push({
      chapterType: ChapterType.BODY,
      title: `${entry.majorTitle} / ${entry.subTitle}`,
      majorTitle: entry.majorTitle,
      subTitle: entry.subTitle,
      candidates: findPageCandidates(pages, entry.subTitle, entry.majorTitle, tocPageOrders)
    });
  }

  return matches;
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
        startPage: null
      }
    );
  }

  return normalized;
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
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
