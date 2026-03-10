export enum UserRole {
  USER = 'USER',
  ADMIN = 'ADMIN'
}

export enum UploadJobStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  PAUSED = 'PAUSED',
  CANCELED = 'CANCELED',
  PARTIAL_SUCCESS = 'PARTIAL_SUCCESS',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED'
}

export enum ErrorCode {
  MODEL_UNAVAILABLE = 'MODEL_UNAVAILABLE',
  UNAUTHORIZED = 'UNAUTHORIZED',
  FORBIDDEN = 'FORBIDDEN',
  INVALID_REQUEST = 'INVALID_REQUEST'
}

export interface SystemSettingsResponse {
  ocrDefaultModel: string | null;
  llmDefaultModel: string | null;
  embeddingModel: string;
  modelRequestConcurrency: number;
}

export interface VlmModel {
  id: string;
  source: 'hint' | 'probe' | 'cache';
  checkedAt: string;
}

export {
  LATEX_BLOCK_CLOSE,
  LATEX_BLOCK_OPEN,
  LATEX_INLINE_CLOSE,
  LATEX_INLINE_OPEN,
  extractLatexMaskedSegments,
  hasLatexMask,
  maskLatexMarkdown,
  renderMaskedLatexMarkdown,
  stripLatexMaskTokens
} from './latex-mask';

export function assertRequiredEnv(keys: readonly string[], source: NodeJS.ProcessEnv = process.env) {
  for (const key of keys) {
    if (!source[key]) {
      throw new Error(`Missing required environment variable: ${key}`);
    }
  }
}

export function readRequiredEnv(key: string, source: NodeJS.ProcessEnv = process.env) {
  const value = source[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

export function readOptionalEnv(key: string, source: NodeJS.ProcessEnv = process.env) {
  const value = source[key];
  return value && value.length > 0 ? value : undefined;
}

export function readNumberEnv(key: string, fallback: number, source: NodeJS.ProcessEnv = process.env) {
  const raw = source[key];
  if (raw == null || raw.trim() === '') {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid numeric environment variable: ${key}`);
  }

  return value;
}

export function readCsvEnv(key: string, fallback: string, source: NodeJS.ProcessEnv = process.env) {
  return (source[key] ?? fallback)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}
