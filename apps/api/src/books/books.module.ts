import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaService } from '../prisma.service';
import { QueueService } from '../queue/queue.service';
import { S3Service } from '../storage/s3.service';
import { SystemModule } from '../system/system.module';
import { BooksController } from './books.controller';
import { BooksService } from './books.service';

@Module({
  imports: [AuthModule, SystemModule],
  controllers: [BooksController],
  providers: [BooksService, PrismaService, QueueService, S3Service],
  exports: [BooksService]
})
export class BooksModule {}
