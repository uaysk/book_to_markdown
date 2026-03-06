import { Injectable } from '@nestjs/common';
import AWS from 'aws-sdk';
import { env } from '../env';

@Injectable()
export class S3Service {
  private readonly s3: AWS.S3;

  constructor() {
    this.s3 = new AWS.S3({
      endpoint: env.s3Endpoint,
      s3ForcePathStyle: true,
      accessKeyId: env.s3AccessKey,
      secretAccessKey: env.s3SecretKey,
      signatureVersion: 'v4'
    });
  }

  async putObject(key: string, body: Buffer | string, contentType?: string): Promise<void> {
    await this.s3
      .putObject({
        Bucket: env.s3Bucket,
        Key: key,
        Body: body,
        ContentType: contentType
      })
      .promise();
  }

  async getObject(key: string): Promise<Buffer> {
    const output = await this.s3
      .getObject({
        Bucket: env.s3Bucket,
        Key: key
      })
      .promise();

    const body = output.Body;
    if (Buffer.isBuffer(body)) {
      return body;
    }
    if (typeof body === 'string') {
      return Buffer.from(body);
    }
    if (body instanceof Uint8Array) {
      return Buffer.from(body);
    }
    throw new Error(`Unsupported S3 body type for key ${key}`);
  }

  async deleteObject(key: string): Promise<void> {
    await this.s3
      .deleteObject({
        Bucket: env.s3Bucket,
        Key: key
      })
      .promise();
  }

  async deleteObjects(keys: string[]): Promise<void> {
    const unique = [...new Set(keys.filter((key) => key && key.trim().length > 0))];
    if (unique.length === 0) {
      return;
    }

    // S3 deleteObjects max batch is 1000.
    for (let i = 0; i < unique.length; i += 1000) {
      const batch = unique.slice(i, i + 1000);
      await this.s3
        .deleteObjects({
          Bucket: env.s3Bucket,
          Delete: {
            Objects: batch.map((Key) => ({ Key }))
          }
        })
        .promise();
    }
  }
}
