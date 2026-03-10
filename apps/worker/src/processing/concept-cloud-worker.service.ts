import { randomUUID } from 'crypto';
import { Prisma } from '@book2md/database';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Job, Queue, Worker } from 'bullmq';
import { env } from '../env';
import { TextModelClientService } from '../model/text-model-client.service';
import { EmbeddingClientService } from '../model/embedding-client.service';
import { PrismaService } from '../prisma.service';
import { buildConceptGraph, buildSnippet, mergeConceptCandidates, parseConceptCandidates } from './concept-cloud.helpers';

type ConceptCloudJobPayload = {
  bookId: string;
  sourceJobId: string;
  modelId: string;
  embeddingModelId: string;
};

type ChunkRow = {
  id: string;
  chunkOrder: number;
  pageOrder: number | null;
  sourcePath: string | null;
  content: string;
  chapterId: string;
  chapter: {
    chapterOrder: number;
    title: string;
  };
};

@Injectable()
export class ConceptCloudWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConceptCloudWorkerService.name);
  private readonly instanceId = randomUUID();
  private worker: Worker<ConceptCloudJobPayload> | null = null;
  private queue: Queue<ConceptCloudJobPayload> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly textModelClient: TextModelClientService,
    private readonly embeddingClient: EmbeddingClientService
  ) {}

  async onModuleInit() {
    this.queue = new Queue<ConceptCloudJobPayload>('book-concept-cloud-jobs', {
      connection: { url: env.redisUrl }
    });
    this.worker = new Worker<ConceptCloudJobPayload>(
      'book-concept-cloud-jobs',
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

  private async process(job: Job<ConceptCloudJobPayload>) {
    const { bookId, sourceJobId, modelId, embeddingModelId } = job.data;

    const sourceJob = await this.prisma.bookUploadJob.findUnique({
      where: { id: sourceJobId },
      select: {
        id: true,
        bookId: true
      }
    });

    if (!sourceJob || sourceJob.bookId !== bookId) {
      this.logger.warn(`Concept cloud source job ${sourceJobId} not found for book ${bookId}`);
      return;
    }

    const chunks = await this.prisma.bookChunk.findMany({
      where: {
        bookId,
        chapter: {
          sourceJobId
        }
      },
      orderBy: [{ chapter: { chapterOrder: 'asc' } }, { chunkOrder: 'asc' }],
      select: {
        id: true,
        chunkOrder: true,
        pageOrder: true,
        sourcePath: true,
        content: true,
        chapterId: true,
        chapter: {
          select: {
            chapterOrder: true,
            title: true
          }
        }
      }
    });

    await this.writeConceptCloudStatus(sourceJobId, {
      state: 'RUNNING',
      label: '개념 워드 클라우드 생성 중',
      processed: 0,
      total: chunks.length,
      modelId,
      message: `${chunks.length}개 청크에서 주요 개념을 추출합니다.`
    });

    await this.prisma.bookConceptSnapshot.upsert({
      where: { bookId },
      create: {
        bookId,
        sourceJobId,
        status: 'RUNNING',
        modelId,
        embeddingModelId,
        payload: Prisma.JsonNull
      },
      update: {
        sourceJobId,
        status: 'RUNNING',
        modelId,
        embeddingModelId,
        payload: Prisma.JsonNull
      }
    });

    if (chunks.length === 0) {
      await this.completeWithPayload(bookId, sourceJobId, modelId, embeddingModelId, {
        generatedAt: new Date().toISOString(),
        sourceJobId,
        modelId,
        embeddingModelId,
        graph: {
          nodes: [],
          links: [],
          summary: {
            totalNodes: 0,
            totalLinks: 0,
            totalChunks: 0
          }
        }
      });
      return;
    }

    try {
      const occurrences: Array<{
        candidate: ReturnType<typeof parseConceptCandidates>[number];
        chunkId: string;
        pageOrder: number;
        sourcePath: string;
        chapterId: string;
        chapterOrder: number;
        chapterTitle: string;
        snippet: string;
      }> = [];
      let processed = 0;

      for (const chunk of chunks) {
        try {
          const response = await this.extractChunkConcepts(modelId, chunk);
          const candidates = parseConceptCandidates(response);
          for (let index = 0; index < candidates.length; index += 1) {
            for (let targetIndex = index + 1; targetIndex < candidates.length; targetIndex += 1) {
              const source = candidates[index];
              const target = candidates[targetIndex];
              source.relations.push({ target: target.name, weight: 0.35 });
              target.relations.push({ target: source.name, weight: 0.35 });
            }
          }
          for (const candidate of candidates) {
            occurrences.push({
              candidate,
              chunkId: chunk.id,
              pageOrder: chunk.pageOrder ?? chunk.chunkOrder,
              sourcePath: chunk.sourcePath ?? `page-${String(chunk.pageOrder ?? chunk.chunkOrder).padStart(4, '0')}`,
              chapterId: chunk.chapterId,
              chapterOrder: chunk.chapter.chapterOrder,
              chapterTitle: chunk.chapter.title,
              snippet: buildSnippet(chunk.content, candidate.name)
            });
          }
        } catch (error) {
          await this.createJobEvent(sourceJobId, 'CONCEPT_CLOUD_CHUNK_FAILED', {
            chunkId: chunk.id,
            chapterOrder: chunk.chapter.chapterOrder,
            chunkOrder: chunk.chunkOrder,
            error: error instanceof Error ? error.message : String(error)
          });
        }

        processed += 1;
        await this.writeConceptCloudStatus(sourceJobId, {
          state: 'RUNNING',
          label: '개념 워드 클라우드 생성 중',
          processed,
          total: chunks.length,
          modelId,
          message: `${processed}/${chunks.length} 청크 분석`
        });
      }

      const labels = [...new Set(occurrences.flatMap((item) => [item.candidate.name, ...item.candidate.aliases]))];
      const embeddingsByLabel = new Map<string, number[]>();

      for (const label of labels) {
        try {
          const embedding = await this.embeddingClient.embed(label, embeddingModelId);
          embeddingsByLabel.set(label.toLocaleLowerCase(), embedding);
        } catch (error) {
          this.logger.warn(`Concept label embedding failed for "${label}": ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      const clusters = mergeConceptCandidates(occurrences, embeddingsByLabel);
      const graph = buildConceptGraph(clusters, chunks.length);

      await this.completeWithPayload(bookId, sourceJobId, modelId, embeddingModelId, {
        generatedAt: new Date().toISOString(),
        sourceJobId,
        modelId,
        embeddingModelId,
        graph
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Concept cloud job failed for ${sourceJobId}`, error instanceof Error ? error.stack : message);
      await this.prisma.bookConceptSnapshot.upsert({
        where: { bookId },
        create: {
          bookId,
          sourceJobId,
          status: 'FAILED',
          modelId,
          embeddingModelId,
          payload: Prisma.JsonNull
        },
        update: {
          sourceJobId,
          status: 'FAILED',
          modelId,
          embeddingModelId,
          payload: Prisma.JsonNull
        }
      });
      await this.writeConceptCloudStatus(sourceJobId, {
        state: 'FAILED',
        label: '개념 워드 클라우드 실패',
        processed: 0,
        total: chunks.length,
        modelId,
        message
      });
    }
  }

  private async completeWithPayload(
    bookId: string,
    sourceJobId: string,
    modelId: string,
    embeddingModelId: string,
    payload: Record<string, unknown>
  ) {
    const graph = (payload.graph ?? {}) as {
      nodes?: unknown[];
      links?: unknown[];
      summary?: {
        totalChunks?: number;
      };
    };

    await this.prisma.bookConceptSnapshot.upsert({
      where: { bookId },
      create: {
        bookId,
        sourceJobId,
        status: 'COMPLETED',
        modelId,
        embeddingModelId,
        payload: payload as Prisma.JsonObject
      },
      update: {
        sourceJobId,
        status: 'COMPLETED',
        modelId,
        embeddingModelId,
        payload: payload as Prisma.JsonObject
      }
    });

    await this.createJobEvent(sourceJobId, 'CONCEPT_CLOUD_FINISHED', {
      modelId,
      embeddingModelId,
      nodeCount: Array.isArray(graph.nodes) ? graph.nodes.length : 0,
      linkCount: Array.isArray(graph.links) ? graph.links.length : 0,
      totalChunks: graph.summary?.totalChunks ?? 0
    });

    await this.writeConceptCloudStatus(sourceJobId, {
      state: 'COMPLETED',
      label: '개념 워드 클라우드 완료',
      processed: graph.summary?.totalChunks ?? 0,
      total: graph.summary?.totalChunks ?? 0,
      modelId,
      message: `${Array.isArray(graph.nodes) ? graph.nodes.length : 0}개 개념 노드 생성 완료`
    });
  }

  private async extractChunkConcepts(modelId: string, chunk: ChunkRow) {
    const excerpt = chunk.content.replace(/\s+/g, ' ').trim().slice(0, 2600);

    return this.textModelClient.complete(
      modelId,
      [
        {
          role: 'system',
          content: [
            'You extract the most important textbook concepts for a 3D concept cloud.',
            'Return JSON only.',
            'Schema:',
            '{"concepts":[{"name":"string","summary":"string","weight":0.0,"aliases":["string"],"relations":[{"target":"string","weight":0.0}]}]}',
            'Rules:',
            '- Return 0 to 6 concepts only.',
            '- Focus on durable concepts, theories, named methods, structures, and technical terms.',
            '- Skip generic words, section labels, and obvious filler nouns.',
            '- Keep names concise and preserve the source language.',
            '- summary must be under 120 characters.',
            '- relations must target another concept in the same response.',
            '- weight is between 0.1 and 1.0.',
            '- No markdown fences, prose, or commentary.'
          ].join('\n')
        },
        {
          role: 'user',
          content: [
            `Chapter: ${chunk.chapter.title}`,
            `Chunk order: ${chunk.chunkOrder}`,
            'Text:',
            excerpt
          ].join('\n\n')
        }
      ],
      900
    );
  }

  private async writeConceptCloudStatus(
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
    await this.createJobEvent(sourceJobId, 'CONCEPT_CLOUD_STATUS', payload);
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
