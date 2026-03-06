import { config } from 'dotenv';
config();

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

for (const key of required) {
  if (!process.env[key]) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

export const env = {
  databaseUrl: process.env.DATABASE_URL!,
  redisUrl: process.env.REDIS_URL!,
  s3Endpoint: process.env.S3_ENDPOINT!,
  s3Bucket: process.env.S3_BUCKET!,
  s3AccessKey: process.env.S3_ACCESS_KEY!,
  s3SecretKey: process.env.S3_SECRET_KEY!,
  ocrBaseUrl: process.env.OCR_BASE_URL!,
  ocrApiKey: process.env.OCR_API_KEY,
  ocrDefaultModel: process.env.OCR_DEFAULT_MODEL,
  embedBaseUrl: process.env.EMBED_BASE_URL!,
  embedApiKey: process.env.EMBED_API_KEY,
  embeddingModel: process.env.EMBEDDING_MODEL!,
  modelRequestConcurrency: Number(process.env.MODEL_REQUEST_CONCURRENCY ?? 1),
  jwtAccessSecret: process.env.JWT_ACCESS_SECRET!,
  jwtRefreshSecret: process.env.JWT_REFRESH_SECRET!,
  maxZipSizeBytes: Number(process.env.MAX_ZIP_SIZE_BYTES ?? 10 * 1024 * 1024 * 1024),
  maxImageSizeBytes: Number(process.env.MAX_IMAGE_SIZE_BYTES ?? 20 * 1024 * 1024),
  allowedImageMime: (process.env.ALLOWED_IMAGE_MIME ?? 'image/png,image/jpeg,image/webp')
    .split(',')
    .map((s) => s.trim())
};
