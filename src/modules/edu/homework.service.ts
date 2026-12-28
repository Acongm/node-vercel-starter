import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createClient, PostgrestError, SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { APP_CONFIG } from '../../common/tokens';
import type { AppConfig } from '../../config/app-config';
import type { SupabaseAuthenticatedRequest as Request } from '../auth/supabase-auth.guard';
import { SupabaseRequestClientService } from '../auth/supabase-request-client.service';
import { parse } from './education';
import type { HomeworkDevice } from './homework-device.guard';
import {
  HomeworkBoard,
  HomeworkChange,
  HomeworkDeviceChange,
  HomeworkDraft,
  HomeworkPage,
  HomeworkHistory,
  PrintValidation,
  validatePrint,
  MacDraft,
  PrintResult,
  StoredBoard,
  changeHomework,
  conflict,
  day,
  deviceChange,
  editBoard,
  emptyBoard,
  macDraft,
  normalizeBoard,
  printResult,
  projectBoard,
} from './homework';

type FamilyAccess = {
  userId: string;
  sessionId: string;
  familyId: string;
  childId: string;
  learning: boolean;
};
type Scope = { familyId: string; childId: string | null };
type Snapshot = { device: HomeworkPage['device']; deviceId: string | null; boards: StoredBoard[]; nextBefore: string | null };
type PrintJob = { id: string; sha256: string; name: string };
type Principal = FamilyAccess | HomeworkDevice;
type Params = Record<string, unknown>;

function checked<T>({ data, error }: { data: T | null; error: PostgrestError | null }): T {
  if (error) {
    switch (error.code) {
      case '28000':
        throw new UnauthorizedException('配对凭证已失效');
      case '42501':
        throw new ForbiddenException();
      case 'P0002':
        throw new NotFoundException();
      case 'PT409':
      case '40001':
      case '23505':
        throw conflict();
      default:
        throw new ServiceUnavailableException('家庭作业服务暂时不可用');
    }
  }
  if (data === null) throw new ServiceUnavailableException('家庭作业服务未返回数据');
  return data;
}
const accessParams = (p: Principal) => ({
  p_child: p.childId,
  p_family: p.familyId,
  p_hash: 'hash' in p ? p.hash : null,
  p_user: 'userId' in p ? p.userId : null,
  p_sid: 'sessionId' in p ? p.sessionId : null,
  p_learning: 'learning' in p && p.learning,
});
const draftContent = (board: StoredBoard): HomeworkDraft | null => {
  if (board.draft) return board.draft;
  if (!board.title) return null;
  return {
    title: board.title,
    source: board.source,
    reminders: board.reminders.map(({ id, text }) => ({ id, text })),
    tasks: board.tasks.map(({ id, subject, title, detail, optional, requiresSubmit, file }) => {
      const fields = { id, subject, title, detail, optional, requiresSubmit };
      return file ? { ...fields, file } : fields;
    }),
  };
};

@Injectable()
export class HomeworkService {
  private store?: SupabaseClient;
  constructor(
    private readonly clients: SupabaseRequestClientService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}
  private async rpc<T>(name: string, params: Params): Promise<T> {
    const { url, serviceRoleKey } = this.config.supabase;
    if (!url || !serviceRoleKey) throw new ServiceUnavailableException('家庭作业服务尚未配置');
    const db = (this.store ??= createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    }));
    return checked<T>(await db.rpc('edu_homework_' + name, params));
  }

  async authorize(req: Request, childId: string, allowLearning = false): Promise<FamilyAccess> {
    const { userId, sessionId, tier } = req.auth ?? {};
    if (tier !== 'user' || !userId || !sessionId) throw new ForbiddenException();
    const child = parse(z.uuid(), childId);
    const query = await this.clients.create(req).rpc('edu_scope');
    if (!query.error && !query.data) throw new ForbiddenException();
    const scope = checked<Scope>(query);
    if (scope.childId && (!allowLearning || scope.childId !== child)) throw new ForbiddenException();
    return { userId, sessionId, childId: child, familyId: scope.familyId, learning: !!scope.childId };
  }
  async deviceScope(hash: string): Promise<HomeworkDevice> {
    const scope = await this.rpc<{ familyId: string; childId: string }>('device_scope', {
      p_hash: hash,
    });
    return { ...scope, hash };
  }

  async device(req: Request, input: HomeworkDeviceChange) {
    const body = parse(deviceChange, input);
    const p = await this.authorize(req, body.childId);
    const token = body.action === 'pair' ? 'hw_' + randomBytes(32).toString('hex') : null;
    const { deviceVersion } = await this.rpc<{ deviceVersion: string | null }>('pair', {
      p_expected: body.deviceVersion,
      p_child: p.childId,
      p_family: p.familyId,
      p_user: p.userId,
      p_sid: p.sessionId,
      p_name: body.action === 'pair' ? body.name : null,
      p_hash: token ? createHash('sha256').update(token).digest('hex') : null,
    });
    return { token, deviceVersion };
  }
  private get(p: Principal, date: string | null, before: string | null = null) {
    return this.rpc<Snapshot>('get', { ...accessParams(p), p_date: date, p_before: before });
  }
  async list(req: Request, childId: string, before?: string): Promise<HomeworkPage> {
    const p = await this.authorize(req, childId, true);
    const data = await this.get(p, null, before === undefined ? null : parse(day, before));
    const page: HomeworkPage = {
      childId,
      mode: p.learning ? 'child' : 'parent',
      boards: data.boards.map((board) => projectBoard(normalizeBoard(board, data.deviceId), p.learning)),
      nextBefore: data.nextBefore,
    };
    if (!p.learning) page.device = data.device;
    return page;
  }

  private versions(p: FamilyAccess, date: string, before: number | null, exact: number | null) {
    return this.rpc<HomeworkHistory>('history', {
      p_child: p.childId,
      p_family: p.familyId,
      p_user: p.userId,
      p_sid: p.sessionId,
      p_date: date,
      p_before: before,
      p_exact: exact,
    });
  }

  async history(req: Request, childId: string, date: string, before?: string) {
    const p = await this.authorize(req, childId);
    const cursor = z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(z.int().max(2147483647));
    return this.versions(p, parse(day, date), before === undefined ? null : parse(cursor, before), null);
  }

  private async save(p: Principal, board: StoredBoard, deviceId: string | null, publish = false) {
    const { date, revision, ...content } = board;
    const value = await this.rpc<number>(publish ? 'publish' : 'save', {
      ...accessParams(p),
      p_date: date,
      p_revision: revision,
      p_content: content,
      p_device: deviceId,
    });
    return { ...board, revision: value };
  }
  async change(req: Request, input: HomeworkChange): Promise<HomeworkBoard> {
    const body = parse(changeHomework, input);
    const p = await this.authorize(req, body.childId, true);
    const data = await this.get(p, body.date);
    const board = normalizeBoard(data.boards[0] ?? emptyBoard(body.date), data.deviceId);
    if (body.action === 'restore') {
      if (p.learning) throw new ForbiddenException();
      if (board.revision !== body.revision || board.draft) throw conflict();
      const history = await this.versions(p, board.date, null, body.version);
      const version = history.versions[0];
      if (!version) throw new NotFoundException();
      return projectBoard(await this.save(p, { ...board, draft: version.draft }, data.deviceId), false);
    }
    const next = editBoard(board, body, p.learning, data.deviceId);
    return projectBoard(await this.save(p, next, data.deviceId, body.action === 'publish'), p.learning);
  }
  async published(device: HomeworkDevice, date: string) {
    const data = await this.get(device, parse(day, date));
    const board = data.boards[0] ?? emptyBoard(date);
    return { childId: device.childId, revision: board.revision, draft: draftContent(board) };
  }
  async importDraft(device: HomeworkDevice, input: MacDraft) {
    const body = parse(macDraft, input);
    const data = await this.get(device, body.date);
    const board = data.boards[0] ?? emptyBoard(body.date);
    if (isDeepStrictEqual(draftContent(board), body.draft)) return { revision: board.revision };
    if (board.revision !== (body.revision ?? 0))
      throw new ConflictException('当日已有更新，请重新核对草稿');
    const next = await this.save(device, { ...board, draft: body.draft }, data.deviceId);
    return { revision: next.revision };
  }
  claim(device: HomeworkDevice) {
    return this.rpc<{ job: PrintJob | null }>('claim', { p_hash: device.hash });
  }
  validate(device: HomeworkDevice, input: PrintValidation) {
    const { id } = parse(validatePrint, input);
    return this.rpc<{ ok: true }>('validate', { p_hash: device.hash, p_job: id });
  }
  result(device: HomeworkDevice, input: PrintResult) {
    const { id, status } = parse(printResult, input);
    return this.rpc<{ ok: true }>('result', { p_hash: device.hash, p_job: id, p_status: status });
  }
}
