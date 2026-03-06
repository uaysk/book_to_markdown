import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Job, Worker } from 'bullmq';
import AdmZip from 'adm-zip';
import naturalCompare from 'natural-compare-lite';
import slugify from 'slugify';
import { env } from '../env';
import { PrismaService } from '../prisma.service';
import { EmbeddingClientService } from '../model/embedding-client.service';
import { OcrClientService } from '../model/ocr-client.service';
import { S3Service } from '../storage/s3.service';

type UploadJobPayload = {
  jobId: string;
  type: 'ZIP' | 'IMAGES';
  sourceKey?: string;
  sourceKeys?: string[];
  modelId: string;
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
  title: string;
  slug: string;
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
  private readonly logger = new Logger(UploadWorkerService.name);
  private worker: Worker | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
    private readonly ocrClient: OcrClientService,
    private readonly embeddingClient: EmbeddingClientService
  ) {}

  async onModuleInit() {
    this.worker = new Worker(
      'book-upload-jobs',
      async (job) => this.process(job as Job<UploadJobPayload>),
      {
        connection: { url: env.redisUrl },
        concurrency: 1
      }
    );
  }

  async onModuleDestroy() {
    await this.worker?.close();
  }

  private async process(job: Job<UploadJobPayload>) {
    const payload = job.data;
    const dbJob = await this.prisma.bookUploadJob.findUnique({ where: { id: payload.jobId } });
    if (!dbJob) {
      this.logger.warn(`Job ${payload.jobId} not found, skipping`);
      return;
    }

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

      const pages = await this.loadPages(payload, dbJob);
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
        data: { totalPages: pages.length }
      });

      await this.event(payload.jobId, 'MODEL_WARMUP_STARTED', { modelId: payload.modelId });
      const warmUp = await this.ocrClient.warmUpModel(payload.modelId);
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

      const embeddingModel = await this.resolveEmbeddingModel();

      let processedPages = 0;
      let failedPages = 0;
      const pageOutputs: PageOcrOutput[] = [];

      for (let i = 0; i < pages.length; i += 1) {
        const shouldStop = await this.handleControlRequest(payload.jobId, processedPages, failedPages);
        if (shouldStop) {
          return;
        }

        const page = pages[i];
        try {
          await this.prisma.bookPage.update({
            where: {
              jobId_pageOrder: {
                jobId: payload.jobId,
                pageOrder: i + 1
              }
            },
            data: {
              status: 'PROCESSING',
              text: ''
            }
          });

          let lastPersistedText = '';
          let lastPersistedAt = 0;
          const markdown = await this.ocrClient.ocrImage(payload.modelId, page.buffer, async (partial) => {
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
                  pageOrder: i + 1
                }
              },
              data: {
                status: 'PROCESSING',
                text: normalized
              }
            });
          });
          pageOutputs.push({
            pageOrder: i + 1,
            sourcePath: page.sourcePath,
            markdown
          });

          await this.prisma.bookPage.update({
            where: {
              jobId_pageOrder: {
                jobId: payload.jobId,
                pageOrder: i + 1
              }
            },
            data: {
              text: markdown,
              status: 'COMPLETED'
            }
          });

          processedPages += 1;
        } catch (error) {
          failedPages += 1;
          await this.prisma.bookPage.update({
            where: {
              jobId_pageOrder: {
                jobId: payload.jobId,
                pageOrder: i + 1
              }
            },
            data: {
              text: String(error),
              status: 'FAILED'
            }
          });

          await this.event(payload.jobId, 'PAGE_FAILED', {
            pageOrder: i + 1,
            sourcePath: page.sourcePath,
            error: String(error)
          });
        }

        await this.prisma.bookUploadJob.update({
          where: { id: payload.jobId },
          data: { processedPages, failedPages }
        });
      }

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
            slug: chapter.slug,
            title: chapter.title,
            markdownKey: chapter.markdownKey,
            markdown: chapter.markdown
          }
        });

        const paragraphs = chapter.markdown
          .split(/\n{2,}/)
          .map((p) => p.trim())
          .filter((p) => p.length > 0);

        let chunkOrder = 1;
        for (const paragraph of paragraphs) {
          let embedding: number[] | null = null;
          try {
            embedding = await this.embeddingClient.embed(paragraph, embeddingModel);
          } catch (error) {
            await this.event(payload.jobId, 'EMBEDDING_FAILED', {
              chapterOrder: chapter.chapterOrder,
              chunkOrder,
              error: String(error)
            });
          }

          await this.prisma.bookChunk.create({
            data: {
              bookId: dbJob.bookId,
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
        dbJob.bookId
      );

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

      await this.event(payload.jobId, 'JOB_FINISHED', {
        status,
        processedPages,
        failedPages,
        chapters: structuredBook.chapters.length
      });
    } catch (error) {
      this.logger.error(`Job ${payload.jobId} crashed`, error instanceof Error ? error.stack : String(error));
      await this.prisma.bookUploadJob.update({
        where: { id: payload.jobId },
        data: {
          status: 'FAILED',
          errorCode: 'WORKER_EXCEPTION',
          finishedAt: new Date(),
          queueJobId: null,
          pauseRequested: false,
          cancelRequested: false
        }
      });
      await this.event(payload.jobId, 'JOB_FAILED', {
        reason: 'WORKER_EXCEPTION',
        error: String(error)
      });
      return;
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
    await this.prisma.jobEvent.create({
      data: {
        jobId,
        type,
        payload: payload as Prisma.JsonObject
      }
    });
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

  private async resolveEmbeddingModel(): Promise<string> {
    const setting = await this.prisma.systemSetting.findUnique({ where: { key: 'embedding_model' } });
    const dbModel = (setting?.valueJson as { modelId?: string } | null)?.modelId;
    return dbModel ?? env.embeddingModel;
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

function buildStructuredBookDocuments(bookId: string, pages: PageOcrOutput[]): StructuredBookDocuments {
  const ctx = {
    majorOrder: 0,
    majorTitle: '',
    majorSlug: '',
    subOrder: 0,
    subTitle: '',
    subSlug: ''
  };
  const grouped = new Map<string, StructuredChapterDocument>();

  for (const page of pages.sort((a, b) => a.pageOrder - b.pageOrder)) {
    const headings = extractHeadings(page.markdown);
    const majorHeading = headings.find((heading) => heading.level === 1) ?? null;
    const subHeading = headings.find((heading) => heading.level >= 2) ?? null;

    if (majorHeading) {
      activateMajor(ctx, majorHeading.title);
    } else if (!ctx.majorTitle) {
      activateMajor(ctx, 'Part 1');
    }

    if (subHeading) {
      activateSub(ctx, subHeading.title);
    } else if (!ctx.subTitle) {
      activateSub(ctx, `${ctx.majorTitle} - Section 1`);
    }

    const markdownKey = [
      `book/${bookId}/chapters`,
      `${String(ctx.majorOrder).padStart(2, '0')}-${ctx.majorSlug}`,
      `${String(ctx.subOrder).padStart(2, '0')}-${ctx.subSlug}`,
      `page-${String(page.pageOrder).padStart(4, '0')}.md`
    ].join('/');

    const pageDoc: StructuredPageDocument = {
      ...page,
      majorOrder: ctx.majorOrder,
      majorTitle: ctx.majorTitle,
      majorSlug: ctx.majorSlug,
      subOrder: ctx.subOrder,
      subTitle: ctx.subTitle,
      subSlug: ctx.subSlug,
      markdownKey
    };

    const groupKey = `${ctx.majorOrder}:${ctx.subOrder}`;
    const existing = grouped.get(groupKey);
    if (existing) {
      existing.pages.push(pageDoc);
      existing.markdown = `${existing.markdown}\n\n${page.markdown}`.trim();
      continue;
    }

    grouped.set(groupKey, {
      chapterOrder: grouped.size + 1,
      title: `${ctx.majorTitle} / ${ctx.subTitle}`,
      slug: `${ctx.majorSlug}-${ctx.subSlug}`,
      markdownKey: [
        `book/${bookId}/chapters`,
        `${String(ctx.majorOrder).padStart(2, '0')}-${ctx.majorSlug}`,
        `${String(ctx.subOrder).padStart(2, '0')}-${ctx.subSlug}`,
        'index.md'
      ].join('/'),
      markdown: page.markdown.trim(),
      pages: [pageDoc]
    });
  }

  const chapters = [...grouped.values()];
  const fullMarkdown = chapters
    .map((chapter) => {
      const [majorTitle, subTitle] = chapter.title.split(' / ');
      return `# ${majorTitle}\n\n## ${subTitle}\n\n${chapter.markdown}`.trim();
    })
    .join('\n\n');

  return { chapters, fullMarkdown };
}

function activateMajor(
  ctx: { majorOrder: number; majorTitle: string; majorSlug: string; subOrder: number; subTitle: string; subSlug: string },
  title: string
) {
  const normalizedTitle = normalizeTitle(title);
  if (normalizedTitle === ctx.majorTitle) {
    return;
  }

  ctx.majorOrder += 1;
  ctx.majorTitle = normalizedTitle;
  ctx.majorSlug = makeSlug(normalizedTitle, `part-${ctx.majorOrder}`);
  ctx.subOrder = 0;
  ctx.subTitle = '';
  ctx.subSlug = '';
}

function activateSub(
  ctx: { majorOrder: number; majorTitle: string; majorSlug: string; subOrder: number; subTitle: string; subSlug: string },
  title: string
) {
  const normalizedTitle = normalizeTitle(title);
  if (normalizedTitle === ctx.subTitle) {
    return;
  }

  ctx.subOrder += 1;
  ctx.subTitle = normalizedTitle;
  ctx.subSlug = makeSlug(normalizedTitle, `section-${ctx.subOrder}`);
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

function makeSlug(input: string, fallback: string): string {
  return slugify(input, { lower: true, strict: true }) || fallback;
}
