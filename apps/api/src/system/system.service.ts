import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ModelCapabilitiesCache, Prisma } from '@book2md/database';
import { SystemSettingsResponse, VlmModel } from '@book2md/shared';
import { env } from '../env';
import { PrismaService } from '../prisma.service';
import { QueueService } from '../queue/queue.service';
import { LlamaCppOpenAIProvider } from './llama-cpp.provider';
import { ListedModel } from './ocr-model.provider';

const CACHE_TTL_MS = 5 * 60 * 1000;
const CAPABILITY_CACHE_TTL_MS = 365 * 24 * 60 * 60 * 1000;

@Injectable()
export class SystemService {
  private readonly logger = new Logger(SystemService.name);
  private memoryCache: { expiresAt: number; models: VlmModel[] } | null = null;
  private openAiModelCache: { expiresAt: number; models: ListedModel[] } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queueService: QueueService,
    private readonly modelProvider: LlamaCppOpenAIProvider
  ) {}

  async getOpenAiModelsWithCapabilities(forceRefresh = false): Promise<
    Array<{
      id: string;
      isVlm: boolean;
    }>
  > {
    const listed = await this.listOpenAiModels(forceRefresh);
    const cached = await this.getCachedCapabilities(listed.map((model) => model.id));
    const cacheById = new Map(cached.map((item) => [item.modelId, item]));

    return listed
      .map((model) => ({
        id: model.id,
        isVlm: cacheById.get(model.id)?.isVlm ?? false
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async getOpenAiModels(forceRefresh = false): Promise<Array<{ id: string }>> {
    const listed = await this.listOpenAiModels(forceRefresh);
    return listed
      .map((model) => ({ id: model.id }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async getVlmModels(forceRefresh = false): Promise<VlmModel[]> {
    const now = Date.now();
    if (!forceRefresh && this.memoryCache && this.memoryCache.expiresAt > now) {
      return this.memoryCache.models;
    }

    const listed = await this.listOpenAiModels(forceRefresh);
    const cached = await this.getCachedCapabilities(listed.map((model) => model.id));
    const vlmModels = cached
      .filter((item) => item.isVlm)
      .map((item) => ({
        id: item.modelId,
        source: item.source as 'hint' | 'probe' | 'cache',
        checkedAt: item.checkedAt.toISOString()
      }));
    vlmModels.sort((a, b) => a.id.localeCompare(b.id));
    this.memoryCache = { expiresAt: now + CACHE_TTL_MS, models: vlmModels };
    return vlmModels;
  }

  async probeVlmModels() {
    const listed = await this.listOpenAiModels(true);
    const checkedAt = new Date();
    const ttlUntil = new Date(Date.now() + CAPABILITY_CACHE_TTL_MS);
    const probed: Array<{ id: string; isVlm: boolean }> = [];

    for (const model of listed.sort((a, b) => a.id.localeCompare(b.id))) {
      const isVlm = await this.modelProvider.probeVision(model.id);
      await this.prisma.modelCapabilitiesCache.upsert({
        where: { modelId: model.id },
        create: {
          modelId: model.id,
          isVlm,
          source: 'probe',
          checkedAt,
          ttlUntil
        },
        update: {
          isVlm,
          source: 'probe',
          checkedAt,
          ttlUntil
        }
      });
      probed.push({ id: model.id, isVlm });
    }

    this.memoryCache = null;
    return {
      models: probed,
      vlmCount: probed.filter((model) => model.isVlm).length
    };
  }

  async getSystemSettings(): Promise<SystemSettingsResponse> {
    const resolved = await this.resolveDefaultOcrModel();
    const llmDefaultModel = await this.resolveDefaultLlmModel();
    const embeddingModel = await this.resolveEmbeddingModel();
    const modelRequestConcurrency = await this.resolveModelRequestConcurrency();
    return {
      ocrDefaultModel: resolved,
      llmDefaultModel,
      embeddingModel,
      modelRequestConcurrency
    };
  }

  async getSystemHealth() {
    const db = await this.readDatabaseHealth();
    const queue = await this.readQueueHealth();
    const worker = await this.readWorkerHealth();
    const status = db.ok && queue.ok && worker.ok ? 'ok' : 'degraded';

    return {
      status,
      checkedAt: new Date().toISOString(),
      database: db,
      queue,
      worker
    };
  }

  async setDefaultOcrModel(modelId: string, updatedBy: string) {
    const models = await this.getOpenAiModels(true);
    const exists = models.some((model) => model.id === modelId);
    if (!exists) {
      throw new BadRequestException('Requested model is not available from OpenAI-compatible endpoint');
    }

    await this.prisma.systemSetting.upsert({
      where: { key: 'ocr_default_model' },
      create: {
        key: 'ocr_default_model',
        valueJson: { modelId } as Prisma.JsonObject,
        updatedBy
      },
      update: {
        valueJson: { modelId } as Prisma.JsonObject,
        updatedBy
      }
    });

    return { ocrDefaultModel: modelId };
  }

  async setEmbeddingModel(modelId: string, updatedBy: string) {
    const models = await this.getOpenAiModels(true);
    const exists = models.some((model) => model.id === modelId);
    if (!exists) {
      throw new BadRequestException('Requested embedding model is not available');
    }

    await this.prisma.systemSetting.upsert({
      where: { key: 'embedding_model' },
      create: {
        key: 'embedding_model',
        valueJson: { modelId } as Prisma.JsonObject,
        updatedBy
      },
      update: {
        valueJson: { modelId } as Prisma.JsonObject,
        updatedBy
      }
    });

    return { embeddingModel: modelId };
  }

  async setDefaultLlmModel(modelId: string, updatedBy: string) {
    const models = await this.getOpenAiModels(true);
    const exists = models.some((model) => model.id === modelId);
    if (!exists) {
      throw new BadRequestException('Requested LLM model is not available from OpenAI-compatible endpoint');
    }

    await this.prisma.systemSetting.upsert({
      where: { key: 'llm_default_model' },
      create: {
        key: 'llm_default_model',
        valueJson: { modelId } as Prisma.JsonObject,
        updatedBy
      },
      update: {
        valueJson: { modelId } as Prisma.JsonObject,
        updatedBy
      }
    });

    return { llmDefaultModel: modelId };
  }

  async setModelRequestConcurrency(value: number, updatedBy: string) {
    await this.prisma.systemSetting.upsert({
      where: { key: 'model_request_concurrency' },
      create: {
        key: 'model_request_concurrency',
        valueJson: { value } as Prisma.JsonObject,
        updatedBy
      },
      update: {
        valueJson: { value } as Prisma.JsonObject,
        updatedBy
      }
    });

    return { modelRequestConcurrency: value };
  }

  async resolveDefaultOcrModel(): Promise<string | null> {
    const openAiModels = await this.getOpenAiModels();
    const available = new Set(openAiModels.map((m) => m.id));

    const row = await this.prisma.systemSetting.findUnique({ where: { key: 'ocr_default_model' } });
    const dbModel = (row?.valueJson as { modelId?: string } | null)?.modelId;

    if (dbModel && available.has(dbModel)) {
      return dbModel;
    }

    if (dbModel && !available.has(dbModel)) {
      this.logger.error(`Configured OCR model ${dbModel} is unavailable`);
      return null;
    }

    if (env.ocrDefaultModel && available.has(env.ocrDefaultModel)) {
      return env.ocrDefaultModel;
    }

    if (openAiModels.length === 0) {
      return null;
    }

    const selected = openAiModels[0].id;
    await this.prisma.systemSetting.upsert({
      where: { key: 'ocr_default_model' },
      create: {
        key: 'ocr_default_model',
        valueJson: { modelId: selected } as Prisma.JsonObject,
        updatedBy: null
      },
      update: {
        valueJson: { modelId: selected } as Prisma.JsonObject
      }
    });

    return selected;
  }

  async resolveConfiguredOcrModel(): Promise<string | null> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: 'ocr_default_model' } });
    const dbModel = (row?.valueJson as { modelId?: string } | null)?.modelId;

    if (dbModel) {
      return dbModel;
    }

    if (env.ocrDefaultModel) {
      return env.ocrDefaultModel;
    }

    return null;
  }

  async resolveDefaultLlmModel(): Promise<string | null> {
    const openAiModels = await this.getOpenAiModels();
    const available = new Set(openAiModels.map((m) => m.id));

    const row = await this.prisma.systemSetting.findUnique({ where: { key: 'llm_default_model' } });
    const dbModel = (row?.valueJson as { modelId?: string } | null)?.modelId;

    if (dbModel && available.has(dbModel)) {
      return dbModel;
    }

    if (dbModel && !available.has(dbModel)) {
      this.logger.error(`Configured LLM model ${dbModel} is unavailable`);
      return null;
    }

    return this.resolveDefaultOcrModel();
  }

  async resolveModelRequestConcurrency(): Promise<number> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: 'model_request_concurrency' } });
    const value = (row?.valueJson as { value?: unknown } | null)?.value;
    const parsed = Number(value ?? env.modelRequestConcurrency ?? 1);

    if (!Number.isFinite(parsed) || parsed < 1) {
      return 1;
    }

    return Math.max(1, Math.floor(parsed));
  }

  async resolveEmbeddingModel(): Promise<string> {
    const openAiModels = await this.getOpenAiModels();
    const available = new Set(openAiModels.map((model) => model.id));
    const row = await this.prisma.systemSetting.findUnique({ where: { key: 'embedding_model' } });
    const dbModel = (row?.valueJson as { modelId?: string } | null)?.modelId;

    if (dbModel && available.has(dbModel)) {
      return dbModel;
    }
    if (dbModel && !available.has(dbModel)) {
      this.logger.error(`Configured embedding model ${dbModel} is unavailable`);
    }

    if (env.embeddingModel && available.has(env.embeddingModel)) {
      return env.embeddingModel;
    }
    if (env.embeddingModel) {
      return env.embeddingModel;
    }

    const selected = openAiModels.find((model) => model.id.toLowerCase().includes('embed'))?.id ?? openAiModels[0]?.id;
    if (!selected) {
      throw new BadRequestException('No model is available for embedding');
    }

    await this.prisma.systemSetting.upsert({
      where: { key: 'embedding_model' },
      create: {
        key: 'embedding_model',
        valueJson: { modelId: selected } as Prisma.JsonObject,
        updatedBy: null
      },
      update: {
        valueJson: { modelId: selected } as Prisma.JsonObject
      }
    });
    return selected;
  }

  private async listOpenAiModels(forceRefresh = false): Promise<ListedModel[]> {
    const now = Date.now();
    if (!forceRefresh && this.openAiModelCache && this.openAiModelCache.expiresAt > now) {
      return this.openAiModelCache.models;
    }

    const listed = await this.modelProvider.listModels();
    this.openAiModelCache = {
      expiresAt: now + CACHE_TTL_MS,
      models: listed
    };
    return listed;
  }

  private async getCachedCapabilities(modelIds: string[]): Promise<ModelCapabilitiesCache[]> {
    if (modelIds.length === 0) {
      return [];
    }

    return this.prisma.modelCapabilitiesCache.findMany({
      where: {
        modelId: { in: modelIds },
        ttlUntil: { gt: new Date() }
      }
    });
  }

  private async readDatabaseHealth() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private async readQueueHealth() {
    try {
      const counts = await this.queueService.getHealthSnapshot();
      return {
        ok: true,
        counts
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private async readWorkerHealth() {
    try {
      const heartbeat = await this.prisma.systemSetting.findUnique({
        where: { key: 'worker_heartbeat' }
      });
      const payload = heartbeat?.valueJson as { instanceId?: string; seenAt?: string } | null;
      const seenAt = payload?.seenAt ?? null;
      const seenAtMs = seenAt ? Date.parse(seenAt) : NaN;
      const ageMs = Number.isFinite(seenAtMs) ? Date.now() - seenAtMs : null;
      const ok = typeof ageMs === 'number' && ageMs <= 45_000;

      return {
        ok,
        instanceId: payload?.instanceId ?? null,
        seenAt,
        ageMs
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }
}
