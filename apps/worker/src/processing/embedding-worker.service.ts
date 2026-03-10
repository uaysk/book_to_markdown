import { randomUUID } from 'crypto';
import { Prisma } from '@book2md/database';
import { renderMaskedLatexMarkdown } from '@book2md/shared';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Job, Queue, Worker } from 'bullmq';
import { env } from '../env';
import { PrismaService } from '../prisma.service';
import { EmbeddingClientService } from '../model/embedding-client.service';

type EmbeddingJobPayload = {
  bookId: string;
  sourceJobId: string;
  modelId: string;
};

type ChapterRow = {
  id: string;
  chapterOrder: number;
  title: string;
  markdownKey: string;
  hasContent: boolean;
};

type PageRow = {
  pageOrder: number;
  sourcePath: string;
  text: string | null;
  markdownKey: string | null;
};

@Injectable()
export class EmbeddingWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmbeddingWorkerService.name);
  private readonly instanceId = randomUUID();
  private worker: Worker<EmbeddingJobPayload> | null = null;
  private queue: Queue<EmbeddingJobPayload> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly embeddingClient: EmbeddingClientService
  ) {}

  async onModuleInit() {
    this.queue = new Queue<EmbeddingJobPayload>('book-embedding-jobs', {
      connection: { url: env.redisUrl }
    });
    this.worker = new Worker<EmbeddingJobPayload>(
      'book-embedding-jobs',
      async (job) => this.process(job),
      {
        connection: { url: env.redisUrl },
        concurrency: 1
      }
    );
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
  }

  private async process(job: Job<EmbeddingJobPayload>) {
    const { bookId, sourceJobId, modelId } = job.data;
    const sourceJob = await this.prisma.bookUploadJob.findUnique({
      where: { id: sourceJobId },
      select: {
        id: true,
        bookId: true,
        status: true
      }
    });

    if (!sourceJob || sourceJob.bookId !== bookId) {
      this.logger.warn(`Embedding source job ${sourceJobId} not found for book ${bookId}`);
      return;
    }

    const [chapters, pages] = await Promise.all([
      this.prisma.bookChapter.findMany({
        where: {
          bookId,
          sourceJobId,
          hasContent: true
        },
        orderBy: { chapterOrder: 'asc' },
        select: {
          id: true,
          chapterOrder: true,
          title: true,
          markdownKey: true,
          hasContent: true
        }
      }),
      this.prisma.bookPage.findMany({
        where: {
          jobId: sourceJobId,
          status: 'COMPLETED',
          markdownKey: { not: null },
          text: { not: null }
        },
        orderBy: { pageOrder: 'asc' },
        select: {
          pageOrder: true,
          sourcePath: true,
          text: true,
          markdownKey: true
        }
      })
    ]);

    const targetPages = this.matchPagesToChapters(chapters, pages);

    await this.writeEmbeddingStatus(sourceJobId, {
      state: 'RUNNING',
      label: '페이지 임베딩 생성 중',
      processed: 0,
      total: targetPages.length,
      modelId,
      message: `${targetPages.length}개 페이지를 인덱싱합니다.`
    });

    try {
      await this.prisma.bookChunk.deleteMany({ where: { bookId } });

      if (targetPages.length === 0) {
        await this.writeEmbeddingStatus(sourceJobId, {
          state: 'COMPLETED',
          label: '페이지 임베딩 완료',
          processed: 0,
          total: 0,
          modelId,
          message: '임베딩할 페이지가 없습니다.'
        });
        return;
      }

      const chunkOrderByChapter = new Map<string, number>();
      let processed = 0;
      let failed = 0;

      for (const page of targetPages) {
        const searchableText = renderMaskedLatexMarkdown(page.text.trim());
        const nextChunkOrder = (chunkOrderByChapter.get(page.chapterId) ?? 0) + 1;
        chunkOrderByChapter.set(page.chapterId, nextChunkOrder);

        let embedding: number[] | null = null;
        try {
          embedding = await this.embeddingClient.embed(searchableText, modelId);
        } catch (error) {
          failed += 1;
          await this.createJobEvent(sourceJobId, 'EMBEDDING_PAGE_FAILED', {
            pageOrder: page.pageOrder,
            chapterOrder: page.chapterOrder,
            error: String(error)
          });
        }

        await this.prisma.bookChunk.create({
          data: {
            bookId,
            chapterId: page.chapterId,
            chunkOrder: nextChunkOrder,
            pageOrder: page.pageOrder,
            sourcePath: page.sourcePath,
            content: searchableText,
            embedding: embedding ?? undefined
          }
        });

        processed += 1;
        await this.writeEmbeddingStatus(sourceJobId, {
          state: 'RUNNING',
          label: '페이지 임베딩 생성 중',
          processed,
          total: targetPages.length,
          modelId,
          message: `${processed}/${targetPages.length} 페이지 인덱싱`
        });
      }

      await this.prisma.$executeRawUnsafe(
        `UPDATE "BookChunk" SET tsv = to_tsvector('simple', coalesce(content, '')) WHERE "bookId" = $1`,
        bookId
      );

      await this.createJobEvent(sourceJobId, 'EMBEDDING_FINISHED', {
        modelId,
        pages: processed,
        failedPages: failed,
        chunkCount: processed
      });

      await this.writeEmbeddingStatus(sourceJobId, {
        state: 'COMPLETED',
        label: failed > 0 ? '페이지 임베딩 완료 (일부 실패)' : '페이지 임베딩 완료',
        processed,
        total: targetPages.length,
        modelId,
        message:
          failed > 0
            ? `${processed}개 페이지 인덱싱, ${failed}개 페이지 임베딩 실패`
            : `${processed}개 페이지 인덱싱 완료`
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Embedding job failed for ${sourceJobId}`, error instanceof Error ? error.stack : message);
      await this.writeEmbeddingStatus(sourceJobId, {
        state: 'FAILED',
        label: '페이지 임베딩 실패',
        processed: 0,
        total: targetPages.length,
        modelId,
        message
      });
    }
  }

  private matchPagesToChapters(chapters: ChapterRow[], pages: PageRow[]) {
    const pagesByPrefix = chapters
      .map((chapter) => ({
        chapterId: chapter.id,
        chapterOrder: chapter.chapterOrder,
        prefix: chapter.markdownKey.replace(/\/index\.md$/, '/page-')
      }))
      .sort((a, b) => b.prefix.length - a.prefix.length);

    return pages
      .map((page) => {
        const markdownKey = page.markdownKey ?? '';
        const chapter = pagesByPrefix.find((candidate) => markdownKey.startsWith(candidate.prefix));
        if (!chapter || !page.text?.trim()) {
          return null;
        }
        return {
          chapterId: chapter.chapterId,
          chapterOrder: chapter.chapterOrder,
          pageOrder: page.pageOrder,
          sourcePath: page.sourcePath,
          text: page.text
        };
      })
      .filter((page): page is { chapterId: string; chapterOrder: number; pageOrder: number; sourcePath: string; text: string } => !!page);
  }

  private async writeEmbeddingStatus(
    sourceJobId: string,
    payload: {
      state: 'IDLE' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELED';
      label: string;
      processed: number;
      total: number;
      message?: string;
      modelId?: string;
    }
  ) {
    await this.createJobEvent(sourceJobId, 'EMBEDDING_STATUS', payload);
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
}
