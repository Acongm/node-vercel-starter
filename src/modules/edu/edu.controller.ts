import { Body, Controller, Get, Header, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { z } from 'zod';
import { SupabaseAuthGuard, SupabaseAuthenticatedRequest as Request } from '../auth/supabase-auth.guard';
import {
  EduBook,
  EduInput,
  EduProgress,
  EduReview,
  EduRunEdit,
  assignment,
  childInput,
  marking,
  membership,
  paper,
} from './education';
import { EduService } from './edu.service';
import { HomeworkService } from './homework.service';
import type { HomeworkChange, HomeworkDeviceChange } from './homework';

type EduPaper=z.output<typeof paper>;
type EduAssignment=z.output<typeof assignment>;
type EduChildinput=z.output<typeof childInput>;
type EduMembership=z.output<typeof membership>;
type EduMarking=z.output<typeof marking>;

@Controller('api/edu/catalog')
@UseGuards(SupabaseAuthGuard)
export class CatalogController {
  constructor(private readonly edu: EduService) {}
  @Get()
  catalog(@Req() req: Request) {
    return this.edu.catalog(req);
  }
  @Get(':id/history')
  history(@Req() req: Request, @Param('id') id: string) {
    return this.edu.history(req, id);
  }
  @Post('books')
  addBook(@Req() req: Request, @Body() data: { book: EduBook }) {
    return this.edu.addBook(req, data?.book);
  }
  @Post('questions')
  question(@Req() req: Request, @Body() data: { question: EduInput }) {
    return this.edu.saveQuestion(req, data?.question);
  }
  @Post('review')
  review(@Req() req: Request, @Body() data: EduReview) {
    return this.edu.review(req, data);
  }
  @Post('papers')
  compose(@Req() req: Request, @Body() data: EduPaper) {
    return this.edu.compose(req, data);
  }
}

@Controller('api/edu/family')
@UseGuards(SupabaseAuthGuard)
export class FamilyController {
  constructor(private readonly edu: EduService, private readonly homeworkService: HomeworkService) {}
  @Get('homework/:id/history/:date')
  homeworkHistory(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('date') date: string,
    @Query('before') before?: string,
  ) {
    return this.homeworkService.history(req, id, date, before);
  }
  @Get('homework/:id')
  homework(@Req() req: Request, @Param('id') id: string, @Query('before') before?: string) {
    return this.homeworkService.list(req, id, before);
  }
  @Post('homework')
  changeHomework(@Req() req: Request, @Body() data: HomeworkChange) {
    return this.homeworkService.change(req, data);
  }
  @Post('homework/device')
  homeworkDevice(@Req() req: Request, @Body() data: HomeworkDeviceChange) {
    return this.homeworkService.device(req, data);
  }
  @Get()
  family(@Req() req: Request) {
    return this.edu.family(req);
  }
  @Get('default-pack')
  @Header('Cache-Control', 'private, no-store')
  defaultPack(@Req() req: Request) {
    return this.edu.defaultPack(req);
  }
  @Post('membership')
  membership(@Req() req: Request, @Body() data: EduMembership) {
    return this.edu.membership(req, data);
  }
  @Post('members/:id/remove')
  removeMember(@Req() req: Request, @Param('id') id: string) {
    return this.edu.removeMember(req, id);
  }
  @Post('children')
  createChild(@Req() req: Request, @Body() data: EduChildinput) {
    return this.edu.createChild(req, data);
  }
  @Post('questions')
  saveQuestion(@Req() req: Request, @Body() data: { question: EduInput }) {
    return this.edu.saveQuestion(req, data?.question, true);
  }
  @Post('papers')
  compose(@Req() req: Request, @Body() data: EduPaper) {
    return this.edu.compose(req, data, true);
  }
  @Post('assign')
  assign(@Req() req: Request, @Body() data: EduAssignment) {
    return this.edu.assign(req, data);
  }
  @Post('runs')
  saveRun(@Req() req: Request, @Body() data: EduRunEdit) {
    return this.edu.saveRun(req, data);
  }
  @Post('mark')
  mark(@Req() req: Request, @Body() data: EduMarking) {
    return this.edu.mark(req, data);
  }
  @Get('progress/:id')
  listProgress(@Req() req: Request, @Param('id') id: string) {
    return this.edu.listProgress(req, id);
  }
  @Post('progress')
  saveProgress(@Req() req: Request, @Body() data: EduProgress) {
    return this.edu.saveProgress(req, data);
  }
}
