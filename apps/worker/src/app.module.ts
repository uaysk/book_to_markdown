import { Module } from '@nestjs/common';
import { EmbeddingClientService } from './model/embedding-client.service';
import { ModelRequestLockService } from './model/model-request-lock.service';
import { OcrClientService } from './model/ocr-client.service';
import { PrismaService } from './prisma.service';
import { EmbeddingWorkerService } from './processing/embedding-worker.service';
import { S3CleanupWorkerService } from './processing/s3-cleanup-worker.service';
import { UploadWorkerService } from './processing/upload-worker.service';
import { S3Service } from './storage/s3.service';

@Module({
  providers: [
    PrismaService,
    S3Service,
    ModelRequestLockService,
    OcrClientService,
    EmbeddingClientService,
    UploadWorkerService,
    EmbeddingWorkerService,
    S3CleanupWorkerService
  ]
})
export class AppModule {}
