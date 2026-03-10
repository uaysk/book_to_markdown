import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { env } from '../env';

export type QueueRemoveResult =
  | { removed: true; reason: 'removed' }
  | { removed: false; reason: 'not_found' | 'locked' | 'error'; message?: string };

@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly queue = new Queue('book-upload-jobs', {
    connection: { url: env.redisUrl }
  });
  private readonly embeddingQueue = new Queue('book-embedding-jobs', {
    connection: { url: env.redisUrl }
  });
  private readonly conceptCloudQueue = new Queue('book-concept-cloud-jobs', {
    connection: { url: env.redisUrl }
  });
  private readonly cleanupQueue = new Queue('s3-cleanup-jobs', {
    connection: { url: env.redisUrl }
  });

  async enqueueUpload(payload: Record<string, unknown>) {
    const job = await this.queue.add('process-upload-job', payload, {
      removeOnComplete: 200,
      removeOnFail: 200
    });
    return job.id?.toString() ?? null;
  }

  async removeQueuedJob(queueJobId: string): Promise<QueueRemoveResult> {
    const job = await this.queue.getJob(queueJobId);
    if (!job) {
      return { removed: false, reason: 'not_found' };
    }
    try {
      await job.remove();
      return { removed: true, reason: 'removed' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/locked by another worker/i.test(message)) {
        return { removed: false, reason: 'locked', message };
      }
      return { removed: false, reason: 'error', message };
    }
  }

  async getHealthSnapshot() {
    const [upload, embedding, conceptCloud] = await Promise.all([
      this.queue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed', 'paused'),
      this.embeddingQueue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed', 'paused'),
      this.conceptCloudQueue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed', 'paused')
    ]);

    const counts = {
      waiting: upload.waiting + embedding.waiting + conceptCloud.waiting,
      active: upload.active + embedding.active + conceptCloud.active,
      completed: upload.completed + embedding.completed + conceptCloud.completed,
      failed: upload.failed + embedding.failed + conceptCloud.failed,
      delayed: upload.delayed + embedding.delayed + conceptCloud.delayed,
      paused: upload.paused + embedding.paused + conceptCloud.paused
    };

    return {
      ...counts,
      upload,
      embedding,
      conceptCloud
    };
  }

  async enqueueEmbedding(payload: Record<string, unknown>) {
    const job = await this.embeddingQueue.add('process-book-embedding', payload, {
      removeOnComplete: 200,
      removeOnFail: 200
    });
    return job.id?.toString() ?? null;
  }

  async enqueueConceptCloud(payload: Record<string, unknown>) {
    const job = await this.conceptCloudQueue.add('process-book-concept-cloud', payload, {
      removeOnComplete: 200,
      removeOnFail: 200
    });
    return job.id?.toString() ?? null;
  }

  async enqueueS3Cleanup(keys: string[]) {
    const unique = [...new Set(keys.filter((key) => key && key.trim().length > 0))];
    if (unique.length === 0) {
      return null;
    }
    const job = await this.cleanupQueue.add(
      'cleanup-s3-keys',
      { keys: unique },
      {
        attempts: 10,
        backoff: {
          type: 'exponential',
          delay: 5_000
        },
        removeOnComplete: 200,
        removeOnFail: 200
      }
    );
    return job.id?.toString() ?? null;
  }

  async onModuleDestroy() {
    await this.queue.close();
    await this.embeddingQueue.close();
    await this.conceptCloudQueue.close();
    await this.cleanupQueue.close();
  }
}
