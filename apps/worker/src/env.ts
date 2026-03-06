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
  'EMBEDDING_MODEL'
];

for (const key of required) {
  if (!process.env[key]) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

export const env = {
  redisUrl: process.env.REDIS_URL!,
  s3Endpoint: process.env.S3_ENDPOINT!,
  s3Bucket: process.env.S3_BUCKET!,
  s3AccessKey: process.env.S3_ACCESS_KEY!,
  s3SecretKey: process.env.S3_SECRET_KEY!,
  ocrBaseUrl: process.env.OCR_BASE_URL!,
  ocrApiKey: process.env.OCR_API_KEY,
  embedBaseUrl: process.env.EMBED_BASE_URL!,
  embedApiKey: process.env.EMBED_API_KEY,
  embeddingModel: process.env.EMBEDDING_MODEL!,
  modelRequestConcurrency: Number(process.env.MODEL_REQUEST_CONCURRENCY ?? 1)
};
