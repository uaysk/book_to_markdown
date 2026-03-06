import { Injectable } from '@nestjs/common';
import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { env } from '../env';

@Injectable()
export class S3Service {
  private readonly s3: S3Client;

  constructor() {
    this.s3 = new S3Client({
      endpoint: env.s3Endpoint,
      forcePathStyle: true,
      region: 'us-east-1',
      credentials: {
        accessKeyId: env.s3AccessKey,
        secretAccessKey: env.s3SecretKey
      }
    });
  }

  async putObject(key: string, body: Buffer | string, contentType?: string): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: env.s3Bucket,
        Key: key,
        Body: body,
        ContentType: contentType
      })
    );
  }

  async getObject(key: string): Promise<Buffer> {
    const output = await this.s3.send(
      new GetObjectCommand({
        Bucket: env.s3Bucket,
        Key: key
      })
    );

    return toBuffer(output.Body, key);
  }

  async deleteObject(key: string): Promise<void> {
    await this.s3.send(
      new DeleteObjectCommand({
        Bucket: env.s3Bucket,
        Key: key
      })
    );
  }

  async deleteObjects(keys: string[]): Promise<string[]> {
    const unique = [...new Set(keys.filter((key) => key && key.trim().length > 0))];
    if (unique.length === 0) {
      return [];
    }

    const failedKeys = new Set<string>();

    // S3 deleteObjects max batch is 1000.
    for (let i = 0; i < unique.length; i += 1000) {
      const batch = unique.slice(i, i + 1000);
      try {
        const output = await this.s3.send(
          new DeleteObjectsCommand({
            Bucket: env.s3Bucket,
            Delete: {
              Objects: batch.map((Key) => ({ Key }))
            }
          })
        );
        for (const error of output.Errors ?? []) {
          if (error.Key) {
            failedKeys.add(error.Key);
          }
        }
      } catch {
        for (const key of batch) {
          failedKeys.add(key);
        }
      }
    }

    return [...failedKeys];
  }
}

async function toBuffer(body: unknown, key: string): Promise<Buffer> {
  if (!body) {
    throw new Error(`Missing S3 body for key ${key}`);
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (typeof body === 'string') {
    return Buffer.from(body);
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (
    typeof body === 'object' &&
    'transformToByteArray' in body &&
    typeof body.transformToByteArray === 'function'
  ) {
    return Buffer.from(await body.transformToByteArray());
  }

  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array | Buffer | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
