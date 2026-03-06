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
