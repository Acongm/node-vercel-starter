import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createClient, PostgrestError, SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { APP_CONFIG } from '../../common/tokens';
import { AppConfig } from '../../config/app-config';
import { SupabaseAuthenticatedRequest } from '../auth/supabase-auth.guard';
import { HomeworkDeviceRequest } from '../edu/homework-device.guard';
import { HomeworkService } from '../edu/homework.service';
import { parse } from '../edu/education';
import { LifeChange, LifeOverview, MacReply, MacReport, lifeChange, reportInput } from './life';

@Injectable()
export class LifeService {
  private store?: SupabaseClient;
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly homework: HomeworkService,
  ) {}

  private get db() {
    const { url, serviceRoleKey } = this.config.supabase;
    if (!url || !serviceRoleKey) throw new ServiceUnavailableException('家庭数据服务尚未配置');
    return (this.store ??= createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    }));
  }

  private async call<T>(name: 'life_home' | 'life_mac', input: Record<string, unknown>): Promise<T> {
    const { data, error }: { data: T | null; error: PostgrestError | null } = await this.db.rpc(name, input);
    if (error?.code === '42501') throw new ForbiddenException();
    if (error?.code === '28000') throw new UnauthorizedException();
    if (error?.code === '55000') throw new ConflictException('请检查 Mac 是否在线并允许远程操作');
    if (error?.code === '23505' || error?.code === 'PT409')
      throw new ConflictException('数据已变化，请刷新后重试');
    if (error?.code === '22023') throw new BadRequestException('请核对家庭事项');
    if (error || !data) throw new ServiceUnavailableException('家庭数据暂时不可用');
    return data;
  }

  async home(req: SupabaseAuthenticatedRequest, id: string, change?: LifeChange) {
    const command = change && parse(lifeChange, change);
    const allowChild = !command || command.action === 'check';
    const scope = await this.homework.authorize(req, parse(z.uuid(), id), allowChild);
    if (command?.action === 'check' && (command.mode === 'child') !== scope.learning)
      throw new ForbiddenException();
    return this.call<LifeOverview>('life_home', {
      p_user: scope.userId,
      p_sid: scope.sessionId,
      p_family: scope.familyId,
      p_child: scope.childId,
      p_learning: scope.learning,
      p_change: command ?? null,
    });
  }

  async report(req: HomeworkDeviceRequest, input: MacReport) {
    const report = parse(reportInput, input);
    const device = req.homeworkDevice;
    if (!device || report.childId !== device.childId) throw new ForbiddenException();
    return this.call<MacReply>('life_mac', { p_hash: device.hash, p_report: report });
  }
}
