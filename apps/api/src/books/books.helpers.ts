import slugify from 'slugify';

import type { LlmTaskStatusView } from './books.types';

export function parseImageKeys(sourceKey: string): string[] {
  try {
    const parsed = JSON.parse(sourceKey) as { keys?: string[] };
    return parsed.keys ?? [];
  } catch {
    return [];
  }
}

export function defaultLlmTaskStatus(label: string): LlmTaskStatusView {
  return {
    state: 'IDLE',
    label,
    processed: 0,
    total: 0
  };
}

export function guessImageContentType(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.tif') || lower.endsWith('.tiff')) return 'image/tiff';
  return 'application/octet-stream';
}

export function normalizeTitle(input: string): string {
  return input.replace(/\s+/g, ' ').replace(/^[-*#\s]+/, '').trim();
}

export function makeSlug(input: string, fallback: string): string {
  return slugify(input, { lower: true, strict: true }) || fallback;
}

export function parseJsonObject<T>(raw: string): T | null {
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

export function safeJsonParse<T>(raw: string): T | null {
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

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asObjectArray<T extends Record<string, unknown>>(value: unknown): T[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is T => isPlainObject(entry));
  }

  if (isPlainObject(value)) {
    return [value as T];
  }

  return [];
}

export function dedupeTitles(values: string[]) {
  return values.filter((value, index, array) => value && array.indexOf(value) === index);
}

export function dedupeNumbers(values: number[]) {
  return values.filter((value, index, array) => Number.isInteger(value) && value > 0 && array.indexOf(value) === index);
}

export function sanitizeModelResponseContent(content?: string | null) {
  if (!content) {
    return '';
  }

  return content
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json|markdown|md|latex|tex)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

export function sanitizeModelMarkdownResponse(content?: string | null) {
  return sanitizeModelResponseContent(content);
}

export class RepairCancelledError extends Error {
  constructor(message = '복구 작업이 중단되었습니다.') {
    super(message);
    this.name = 'RepairCancelledError';
  }
}

export function isRepairCancelledError(error: unknown): error is RepairCancelledError {
  return error instanceof RepairCancelledError || (error instanceof Error && error.name === 'RepairCancelledError');
}

export function isRetriablePrismaError(error: unknown) {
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

export function formatErrorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
