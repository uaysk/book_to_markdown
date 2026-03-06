import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Job, Worker } from 'bullmq';
import { env } from '../env';
import { S3Service } from '../storage/s3.service';

type S3CleanupPayload = {
  keys: string[];
};

@Injectable()
export class S3CleanupWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(S3CleanupWorkerService.name);
  private worker: Worker<S3CleanupPayload> | null = null;

  constructor(private readonly s3Service: S3Service) {}

  async onModuleInit() {
    this.worker = new Worker<S3CleanupPayload>(
      's3-cleanup-jobs',
      async (job) => this.process(job),
      {
        connection: { url: env.redisUrl },
        concurrency: 1
      }
    );
  }

  async onModuleDestroy() {
    await this.worker?.close();
  }

  private async process(job: Job<S3CleanupPayload>) {
    const failedKeys = await this.s3Service.deleteObjects(job.data.keys ?? []);
    if (failedKeys.length > 0) {
      this.logger.warn(`S3 cleanup retry pending for ${failedKeys.length} keys on cleanup job ${job.id}`);
      throw new Error(`S3 cleanup incomplete: ${failedKeys.length} keys remain`);
    }
  }
}
