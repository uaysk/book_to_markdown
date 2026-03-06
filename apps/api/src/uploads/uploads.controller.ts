import {
  BadRequestException,
  Controller,
  Param,
  Post,
  Req,
  UploadedFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors
} from '@nestjs/common';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { AuthUser } from '../common/types';
import { env } from '../env';
import { BooksService } from '../books/books.service';
import { UploadsService } from './uploads.service';

@ApiTags('uploads')
@ApiBearerAuth()
@Controller('books/:id/uploads')
@UseGuards(JwtAuthGuard)
export class UploadsController {
  constructor(
    private readonly uploadsService: UploadsService,
    private readonly booksService: BooksService
  ) {}

  @Post('zip')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file'))
  async uploadZip(
    @Req() req: { user: AuthUser },
    @Param('id') bookId: string,
    @UploadedFile() file?: Express.Multer.File
  ) {
    if (!file) {
      throw new BadRequestException('file is required');
    }
    if (file.size > env.maxZipSizeBytes) {
      throw new BadRequestException('zip exceeds size limit');
    }

    await this.booksService.assertBookWritable(req.user, bookId);
    return this.uploadsService.enqueueZipUpload(req.user.sub, bookId, file);
  }

  @Post('images')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FilesInterceptor('files', 500))
  async uploadImages(
    @Req() req: { user: AuthUser },
    @Param('id') bookId: string,
    @UploadedFiles() files?: Express.Multer.File[]
  ) {
    if (!files || files.length === 0) {
      throw new BadRequestException('files are required');
    }

    for (const file of files) {
      if (file.size > env.maxImageSizeBytes) {
        throw new BadRequestException(`${file.originalname} exceeds image size limit`);
      }
      if (!env.allowedImageMime.includes(file.mimetype)) {
        throw new BadRequestException(`${file.originalname} has unsupported mime type`);
      }
    }

    await this.booksService.assertBookWritable(req.user, bookId);
    return this.uploadsService.enqueueImageUpload(req.user.sub, bookId, files);
  }
}
