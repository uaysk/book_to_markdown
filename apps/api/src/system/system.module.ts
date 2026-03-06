import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { QueueService } from '../queue/queue.service';
import { LlamaCppOpenAIProvider } from './llama-cpp.provider';
import { ModelRequestLockService } from './model-request-lock.service';
import { SystemController } from './system.controller';
import { SystemService } from './system.service';

@Module({
  controllers: [SystemController],
  providers: [SystemService, PrismaService, QueueService, LlamaCppOpenAIProvider, ModelRequestLockService],
  exports: [SystemService, ModelRequestLockService]
})
export class SystemModule {}
