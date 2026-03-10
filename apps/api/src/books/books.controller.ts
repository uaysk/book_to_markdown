import { Body, Controller, Delete, Get, Param, ParseIntPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { JwtAuthGuard } from '../common/jwt-auth.guard';
import { AuthUser } from '../common/types';
import { BooksService } from './books.service';
import { CreateBookDto, SearchBookDto } from './dto';

@ApiTags('books')
@ApiBearerAuth()
@Controller('books')
@UseGuards(JwtAuthGuard)
export class BooksController {
  constructor(private readonly booksService: BooksService) {}

  @Post()
  createBook(@Req() req: { user: AuthUser }, @Body() dto: CreateBookDto) {
    return this.booksService.createBook(req.user, dto.title);
  }

  @Get()
  listBooks(@Req() req: { user: AuthUser }) {
    return this.booksService.listBooks(req.user);
  }

  @Get(':id')
  getBook(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.getBook(req.user, id);
  }

  @Get(':id/concept-cloud')
  getConceptCloud(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.getConceptCloud(req.user, id);
  }

  @Get(':id/chapters/:chapterOrder')
  getBookChapter(
    @Req() req: { user: AuthUser },
    @Param('id') id: string,
    @Param('chapterOrder', ParseIntPipe) chapterOrder: number
  ) {
    return this.booksService.getBookChapter(req.user, id, chapterOrder);
  }

  @Delete(':id')
  deleteBook(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.deleteBook(req.user, id);
  }

  @Get(':id/search')
  search(@Req() req: { user: AuthUser }, @Param('id') id: string, @Query() query: SearchBookDto) {
    return this.booksService.searchBook(req.user, id, query.query, query.mode ?? 'keyword');
  }

  @Get(':id/jobs')
  listJobs(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.listBookJobs(req.user, id);
  }

  @Get(':id/jobs/:jobId/pages')
  listJobPages(@Req() req: { user: AuthUser }, @Param('id') id: string, @Param('jobId') jobId: string) {
    return this.booksService.listJobPages(req.user, id, jobId);
  }

  @Get(':id/repair-pages')
  listRepairPages(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.listRepairPages(req.user, id);
  }

  @Get(':id/jobs/:jobId/pages/:pageOrder/image')
  async getJobPageImage(
    @Req() req: { user: AuthUser },
    @Param('id') id: string,
    @Param('jobId') jobId: string,
    @Param('pageOrder', ParseIntPipe) pageOrder: number,
    @Res() res: Response
  ) {
    const image = await this.booksService.getJobPageImage(req.user, id, jobId, pageOrder);
    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.send(image.buffer);
  }

  @Post(':id/jobs/:jobId/pause')
  pauseJob(@Req() req: { user: AuthUser }, @Param('id') id: string, @Param('jobId') jobId: string) {
    return this.booksService.pauseUploadJob(req.user, id, jobId);
  }

  @Post(':id/jobs/:jobId/cancel')
  cancelJob(@Req() req: { user: AuthUser }, @Param('id') id: string, @Param('jobId') jobId: string) {
    return this.booksService.cancelUploadJob(req.user, id, jobId);
  }

  @Post(':id/jobs/:jobId/restart')
  restartJob(@Req() req: { user: AuthUser }, @Param('id') id: string, @Param('jobId') jobId: string) {
    return this.booksService.restartUploadJob(req.user, id, jobId);
  }

  @Delete(':id/jobs/:jobId')
  deleteJob(@Req() req: { user: AuthUser }, @Param('id') id: string, @Param('jobId') jobId: string) {
    return this.booksService.deleteUploadJob(req.user, id, jobId);
  }

  @Post(':id/repair-markdown')
  repairBookMarkdown(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.repairBookMarkdown(req.user, id);
  }

  @Post(':id/repair-markdown/stop')
  stopRepairMarkdown(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.stopRepairMarkdown(req.user, id);
  }

  @Post(':id/restore-markdown-repair')
  restoreMarkdownRepair(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.restoreMarkdownRepair(req.user, id);
  }

  @Post(':id/restructure')
  restructureBook(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.rebuildBookStructure(req.user, id);
  }

  @Post(':id/embeddings')
  runPageEmbedding(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.runPageEmbedding(req.user, id);
  }

  @Post(':id/concept-cloud')
  buildConceptCloud(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.booksService.buildConceptCloud(req.user, id);
  }
}
