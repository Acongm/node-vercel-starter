import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { HomeworkDeviceGuard, HomeworkDeviceRequest } from './homework-device.guard';
import { HomeworkService } from './homework.service';
import type { MacDraft, PrintResult, PrintValidation } from './homework';

@Controller('api/edu/family/homework/mac')
@UseGuards(HomeworkDeviceGuard)
export class HomeworkMacController {
  constructor(private readonly homework: HomeworkService) {}
  @Get('draft/:date')
  draft(@Req() req: HomeworkDeviceRequest, @Param('date') date: string) {
    return this.homework.published(req.homeworkDevice, date);
  }
  @Post('draft')
  importDraft(@Req() req: HomeworkDeviceRequest, @Body() data: MacDraft) {
    return this.homework.importDraft(req.homeworkDevice, data);
  }
  @Post('claim')
  claim(@Req() req: HomeworkDeviceRequest) {
    return this.homework.claim(req.homeworkDevice);
  }
  @Post('validate')
  validate(@Req() req: HomeworkDeviceRequest, @Body() data: PrintValidation) {
    return this.homework.validate(req.homeworkDevice, data);
  }
  @Post('result')
  result(@Req() req: HomeworkDeviceRequest, @Body() data: PrintResult) {
    return this.homework.result(req.homeworkDevice, data);
  }
}
