import { Injectable } from '@nestjs/common';
import { env } from '../env';
import { ModelRequestLockService } from './model-request-lock.service';

function normalizeBase(baseUrl: string): string {
  return baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl.replace(/\/$/, '')}/v1`;
}

@Injectable()
export class EmbeddingClientService {
  private readonly baseUrl = normalizeBase(env.embedBaseUrl);
  private readonly timeoutMs = 20000;

  constructor(private readonly modelLock: ModelRequestLockService) {}

  async embed(text: string, modelId: string): Promise<number[]> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (env.embedApiKey) {
      headers.Authorization = `Bearer ${env.embedApiKey}`;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const res = await this.modelLock
      .runExclusive(() =>
        fetch(`${this.baseUrl}/embeddings`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: modelId, input: text }),
          signal: controller.signal
        })
      )
      .finally(() => clearTimeout(timeout));

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Embedding failed: ${res.status}${body ? ` - ${body.slice(0, 200)}` : ''}`);
    }

    const json = (await res.json()) as { data: Array<{ embedding: number[] }> };
    return json.data[0]?.embedding ?? [];
  }
}
