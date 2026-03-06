import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { QueueService } from '../queue/queue.service';
import { S3Service } from '../storage/s3.service';
import { SystemService } from '../system/system.service';

@Injectable()
export class UploadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly s3Service: S3Service,
    private readonly queueService: QueueService,
    private readonly systemService: SystemService
  ) {}

  async enqueueZipUpload(userId: string, bookId: string, file: Express.Multer.File) {
    const modelId = await this.systemService.resolveConfiguredOcrModel();
    if (!modelId) {
      throw new BadRequestException('No OCR default model is configured');
    }

    const job = await this.prisma.bookUploadJob.create({
      data: {
        bookId,
        type: 'ZIP',
        sourceKey: `uploads/${bookId}/__pending__/source.zip`,
        status: 'PENDING',
        pauseRequested: false,
        cancelRequested: false
      }
    });

    const sourceKey = `uploads/${bookId}/${job.id}/source.zip`;
    await this.s3Service.putObject(sourceKey, file.buffer, file.mimetype || 'application/zip');

    await this.prisma.bookUploadJob.update({
      where: { id: job.id },
      data: { sourceKey }
    });

    await this.prisma.jobEvent.create({
      data: {
        jobId: job.id,
        type: 'JOB_ENQUEUED',
        payload: { modelId, type: 'ZIP', userId }
      }
    });

    const queueJobId = await this.queueService.enqueueUpload({
      jobId: job.id,
      type: 'ZIP',
      sourceKey,
      modelId
    });

    if (queueJobId) {
      await this.prisma.bookUploadJob.update({
        where: { id: job.id },
        data: { queueJobId }
      });
    }

    return { jobId: job.id };
  }

  async enqueueImageUpload(userId: string, bookId: string, files: Express.Multer.File[]) {
    const modelId = await this.systemService.resolveConfiguredOcrModel();
    if (!modelId) {
      throw new BadRequestException('No OCR default model is configured');
    }

    const sorted = [...files].sort((a, b) =>
      a.originalname.localeCompare(b.originalname, undefined, { numeric: true, sensitivity: 'base' })
    );

    const job = await this.prisma.bookUploadJob.create({
      data: {
        bookId,
        type: 'IMAGES',
        sourceKey: `uploads/${bookId}/${crypto.randomUUID()}/images/`,
        status: 'PENDING',
        pauseRequested: false,
        cancelRequested: false
      }
    });

    const keys: string[] = [];
    for (const file of sorted) {
      const key = `uploads/${bookId}/${job.id}/images/${file.originalname}`;
      await this.s3Service.putObject(key, file.buffer, file.mimetype);
      keys.push(key);
    }

    await this.prisma.bookUploadJob.update({
      where: { id: job.id },
      data: {
        sourceKey: JSON.stringify({ keys })
      }
    });

    await this.prisma.jobEvent.create({
      data: {
        jobId: job.id,
        type: 'JOB_ENQUEUED',
        payload: { modelId, type: 'IMAGES', userId, keysCount: keys.length }
      }
    });

    const queueJobId = await this.queueService.enqueueUpload({
      jobId: job.id,
      type: 'IMAGES',
      sourceKeys: keys,
      modelId
    });

    if (queueJobId) {
      await this.prisma.bookUploadJob.update({
        where: { id: job.id },
        data: { queueJobId }
      });
    }

    return { jobId: job.id };
  }
}
