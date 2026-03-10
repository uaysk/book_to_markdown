import { Injectable } from '@nestjs/common';
import { env } from '../env';
import { ModelRequestLockService } from './model-request-lock.service';

type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

function normalizeBase(baseUrl: string): string {
  return baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl.replace(/\/$/, '')}/v1`;
}

@Injectable()
export class TextModelClientService {
  private readonly baseUrl = normalizeBase(env.ocrBaseUrl);

  constructor(private readonly modelLock: ModelRequestLockService) {}

  async complete(modelId: string, messages: ChatMessage[], maxTokens = 1200): Promise<string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (env.ocrApiKey) {
      headers.Authorization = `Bearer ${env.ocrApiKey}`;
    }

    const response = await this.modelLock.runExclusive(() =>
      fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: modelId,
          temperature: 0,
          max_tokens: maxTokens,
          messages
        }),
        signal: AbortSignal.timeout(120_000)
      })
    );

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Text completion failed: ${response.status}${body ? ` - ${body.slice(0, 200)}` : ''}`);
    }

    const json = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string;
          reasoning_content?: string;
          provider_specific_fields?: {
            reasoning_content?: string;
          };
        };
      }>;
    };

    const message = json.choices?.[0]?.message;
    const content = sanitizeModelContent(message?.content);
    if (content) {
      return content;
    }

    const reasoning =
      message?.reasoning_content?.trim() ??
      message?.provider_specific_fields?.reasoning_content?.trim() ??
      '';

    if (reasoning) {
      throw new Error('Model returned reasoning without final content');
    }

    throw new Error('Model returned empty content');
  }
}

function sanitizeModelContent(value: string | null | undefined) {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim();
}
