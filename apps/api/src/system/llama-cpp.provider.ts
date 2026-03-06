import { Injectable, Logger } from '@nestjs/common';
import { env } from '../env';
import { ModelRequestLockService } from './model-request-lock.service';
import { ListedModel, OcrModelProvider } from './ocr-model.provider';

const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl9xSUAAAAASUVORK5CYII=';

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl.replace(/\/$/, '')}/v1`;
}

@Injectable()
export class LlamaCppOpenAIProvider implements OcrModelProvider {
  private readonly logger = new Logger(LlamaCppOpenAIProvider.name);
  private readonly baseUrl = normalizeBaseUrl(env.ocrBaseUrl);

  constructor(private readonly modelLock: ModelRequestLockService) {}

  async listModels(): Promise<ListedModel[]> {
    const response = await this.modelLock.runExclusive(() =>
      fetch(`${this.baseUrl}/models`, {
        headers: this.authHeader()
      })
    );

    if (!response.ok) {
      throw new Error(`Failed to fetch models: ${response.status}`);
    }

    const data = (await response.json()) as { data?: Array<Record<string, unknown>> };
    return (data.data ?? [])
      .filter((model) => typeof model.id === 'string')
      .map((model) => ({ id: model.id as string, raw: model }));
  }

  async probeVision(modelId: string): Promise<boolean> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const body = {
        model: modelId,
        temperature: 0,
        max_tokens: 8,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Reply with OK only.' },
              {
                type: 'image_url',
                image_url: { url: `data:image/png;base64,${ONE_BY_ONE_PNG_BASE64}` }
              }
            ]
          }
        ]
      };

      const response = await this.modelLock.runExclusive(() =>
        fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            ...this.authHeader(),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body),
          signal: controller.signal
        })
      );

      if (!response.ok) {
        return false;
      }

      const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
      return Boolean(json.choices?.[0]?.message?.content);
    } catch (error) {
      this.logger.warn(`Vision probe failed for model ${modelId}: ${String(error)}`);
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  private authHeader() {
    const headers: Record<string, string> = {};
    if (env.ocrApiKey) {
      headers.Authorization = `Bearer ${env.ocrApiKey}`;
    }
    return headers;
  }
}
