import { config } from 'dotenv';
import { assertRequiredEnv, readCsvEnv, readNumberEnv, readOptionalEnv, readRequiredEnv } from '@book2md/shared';
config({ quiet: true });

const required = [
  'DATABASE_URL',
  'REDIS_URL',
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
  'OCR_BASE_URL',
  'EMBED_BASE_URL',
  'EMBEDDING_MODEL',
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET'
];

assertRequiredEnv(required);

export const env = {
  databaseUrl: readRequiredEnv('DATABASE_URL'),
  redisUrl: readRequiredEnv('REDIS_URL'),
  s3Endpoint: readRequiredEnv('S3_ENDPOINT'),
  s3Bucket: readRequiredEnv('S3_BUCKET'),
  s3AccessKey: readRequiredEnv('S3_ACCESS_KEY'),
  s3SecretKey: readRequiredEnv('S3_SECRET_KEY'),
  ocrBaseUrl: readRequiredEnv('OCR_BASE_URL'),
  ocrApiKey: readOptionalEnv('OCR_API_KEY'),
  ocrDefaultModel: readOptionalEnv('OCR_DEFAULT_MODEL'),
  embedBaseUrl: readRequiredEnv('EMBED_BASE_URL'),
  embedApiKey: readOptionalEnv('EMBED_API_KEY'),
  embeddingModel: readRequiredEnv('EMBEDDING_MODEL'),
  modelRequestConcurrency: readNumberEnv('MODEL_REQUEST_CONCURRENCY', 1),
  jwtAccessSecret: readRequiredEnv('JWT_ACCESS_SECRET'),
  jwtRefreshSecret: readRequiredEnv('JWT_REFRESH_SECRET'),
  maxZipSizeBytes: readNumberEnv('MAX_ZIP_SIZE_BYTES', 10 * 1024 * 1024 * 1024),
  maxImageSizeBytes: readNumberEnv('MAX_IMAGE_SIZE_BYTES', 20 * 1024 * 1024),
  allowedImageMime: readCsvEnv('ALLOWED_IMAGE_MIME', 'image/png,image/jpeg,image/webp')
};
