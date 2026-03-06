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

  async getObject(key: string): Promise<Buffer> {
    const data = await this.s3.getObject({ Bucket: env.s3Bucket, Key: key }).promise();
    const body = data.Body;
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

  async putObject(key: string, body: Buffer | string, contentType = 'text/plain') {
    await this.s3
      .putObject({
        Bucket: env.s3Bucket,
        Key: key,
        Body: body,
        ContentType: contentType
      })
      .promise();
  }
}
