import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { SupabaseAuthGuard, SupabaseAuthenticatedRequest as Request } from '../auth/supabase-auth.guard';
import { HomeworkDeviceGuard, HomeworkDeviceRequest } from '../edu/homework-device.guard';
import { LifeChange, MacReport } from './life';
import { LifeService } from './life.service';

@Controller('api/life')
export class LifeController {
  constructor(private readonly life: LifeService) {}

  @Get(':id')
  @UseGuards(SupabaseAuthGuard)
  overview(@Req() req: Request, @Param('id') id: string) {
    return this.life.home(req, id);
  }

  @Post()
  @UseGuards(SupabaseAuthGuard)
  change(@Req() req: Request, @Body() body: LifeChange) {
    return this.life.home(req, body?.childId, body);
  }

  @Post('mac')
  @UseGuards(HomeworkDeviceGuard)
  report(@Req() req: HomeworkDeviceRequest, @Body() body: MacReport) {
    return this.life.report(req, body);
  }
}
