import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BooksModule } from '../books/books.module';
import { PrismaService } from '../prisma.service';
import { QueueService } from '../queue/queue.service';
import { S3Service } from '../storage/s3.service';
import { SystemModule } from '../system/system.module';
import { UploadsController } from './uploads.controller';
import { UploadsService } from './uploads.service';

@Module({
  imports: [AuthModule, BooksModule, SystemModule],
  controllers: [UploadsController],
  providers: [UploadsService, PrismaService, S3Service, QueueService]
})
export class UploadsModule {}
