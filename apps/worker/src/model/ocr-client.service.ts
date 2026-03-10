import { Injectable } from '@nestjs/common';
import { maskLatexMarkdown } from '@book2md/shared';
import { env } from '../env';
import { ModelRequestLockService } from './model-request-lock.service';

function normalizeBase(baseUrl: string): string {
  return baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl.replace(/\/$/, '')}/v1`;
}

@Injectable()
export class OcrClientService {
  private readonly baseUrl = normalizeBase(env.ocrBaseUrl);

  constructor(private readonly modelLock: ModelRequestLockService) {}

  async listModelIds(): Promise<string[]> {
    const res = await this.modelLock.runExclusive(() => fetch(`${this.baseUrl}/models`, { headers: this.auth() }));
    if (!res.ok) {
      throw new Error(`Failed to list models: ${res.status}`);
    }

    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    return (json.data ?? []).map((m) => m.id).filter((id): id is string => !!id).sort();
  }

  async warmUpModel(modelId: string, externalSignal?: AbortSignal): Promise<{ ok: boolean; status?: number; error?: string }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const signal = mergeSignals(controller.signal, externalSignal);
      const res = await this.modelLock.runExclusive(() =>
        fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            ...this.auth(),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: modelId,
            temperature: 0,
            max_tokens: 1,
            messages: [
              {
                role: 'user',
                content: 'Reply with READY only.'
              }
            ]
          }),
          signal
        })
      );

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return {
          ok: false,
          status: res.status,
          error: body.slice(0, 300) || `Model warm-up failed: ${res.status}`
        };
      }

      await res.arrayBuffer();
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async ocrImage(
    modelId: string,
    imageBuffer: Buffer,
    onPartial?: (accumulated: string) => Promise<void> | void,
    externalSignal?: AbortSignal
  ): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    try {
      const signal = mergeSignals(controller.signal, externalSignal);
      const res = await this.modelLock.runExclusive(() =>
        fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            ...this.auth(),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: modelId,
            temperature: 0,
            stream: true,
            messages: [
              {
                role: 'system',
                content: [
                  'You are an OCR engine for textbook pages.',
                  'Return Markdown only.',
                  'Rules:',
                  '- Do not wrap the whole page in ```markdown or any code fence.',
                  '- Preserve reading order and visible headings only.',
                  '- Use # / ## headings only for actual page titles or section titles that are visually prominent.',
                  '- Do not promote example labels, exercise labels, theorem labels, summaries, notes, or worked examples to headings unless they are clearly the real section title.',
                  '- Preserve mathematical expressions as valid LaTeX.',
                  '- Never output raw $...$, $$...$$, \\(...\\), or \\[...\\] delimiters in the final page text.',
                  '- Wrap inline math as @@LATEX_INLINE_START@@...@@LATEX_INLINE_END@@.',
                  '- Wrap display math as @@LATEX_BLOCK_START@@ on its own line, then the LaTeX body, then @@LATEX_BLOCK_END@@ on its own line.',
                  '- Keep aligned/align/equation/cases/matrix environments valid and self-contained.',
                  '- If a derivation uses alignment markers like & and line breaks like \\\\, output it inside one @@LATEX_BLOCK_START@@ ... @@LATEX_BLOCK_END@@ block.',
                  '- Never output bare alignment rows that start with & outside a block marker.',
                  '- Do not split inline variables or short formulas onto their own lines when they belong to surrounding prose.',
                  '- Keep function notation such as f(x), Im(f), f(X), x_1, y_2 as intact expressions.',
                  '- If a display equation contains \\tag{...}, keep it inside a block marker, not an inline marker.',
                  '- Do not add explanations, guesses, or missing text.'
                ].join('\n')
              },
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: 'OCR this page. Output Markdown only. Math must use the @@LATEX_*@@ markers and must not use raw dollar delimiters.'
                  },
                  {
                    type: 'image_url',
                    image_url: {
                      url: `data:image/png;base64,${imageBuffer.toString('base64')}`
                    }
                  }
                ]
              }
            ]
          }),
          signal
        })
      );

      if (!res.ok) {
        throw new Error(`OCR request failed: ${res.status}`);
      }

      const contentType = res.headers.get('content-type') ?? '';
      if (!res.body || contentType.includes('application/json')) {
        const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const content = normalizeOcrMarkdownOutput(json.choices?.[0]?.message?.content ?? '');
        if (content) {
          await onPartial?.(content);
        }
        return content;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let accumulated = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() ?? '';

        for (const event of events) {
          for (const line of event.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) {
              continue;
            }

            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') {
              continue;
            }

            const json = JSON.parse(payload) as {
              choices?: Array<{
                delta?: { content?: string };
                message?: { content?: string };
              }>;
            };
            const delta = json.choices?.[0]?.delta?.content ?? json.choices?.[0]?.message?.content ?? '';
            if (!delta) {
              continue;
            }

            accumulated += delta;
            await onPartial?.(normalizeOcrMarkdownOutput(accumulated));
          }
        }
      }

      const finalText = normalizeOcrMarkdownOutput(accumulated);
      if (finalText && finalText !== accumulated) {
        await onPartial?.(finalText);
      }
      return finalText;
    } finally {
      clearTimeout(timeout);
    }
  }

  private auth() {
    const headers: Record<string, string> = {};
    if (env.ocrApiKey) {
      headers.Authorization = `Bearer ${env.ocrApiKey}`;
    }
    return headers;
  }
}

function mergeSignals(timeoutSignal: AbortSignal, externalSignal?: AbortSignal) {
  if (!externalSignal) {
    return timeoutSignal;
  }
  return AbortSignal.any([timeoutSignal, externalSignal]);
}

function normalizeOcrMarkdownOutput(content: string) {
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:markdown|md|latex|tex|math)?\n([\s\S]*?)\n```$/i);
  const unfenced = fenced ? fenced[1].trim() : trimmed;
  return maskLatexMarkdown(unfenced);
}
