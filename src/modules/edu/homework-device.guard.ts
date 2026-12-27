import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { HomeworkService } from './homework.service';

export type HomeworkDevice = { familyId: string; childId: string; hash: string };
export type HomeworkDeviceRequest = Request & { homeworkDevice: HomeworkDevice };

@Injectable()
export class HomeworkDeviceGuard implements CanActivate {
  constructor(private readonly homework: HomeworkService) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<HomeworkDeviceRequest>();
    const token = /^Bearer (hw_[a-f0-9]{64})$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException('家庭设备未配对');
    req.homeworkDevice = await this.homework.deviceScope(
      createHash('sha256').update(token).digest('hex'),
    );
    return true;
  }
}
