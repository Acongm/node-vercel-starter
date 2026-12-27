import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createClient, PostgrestError, SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { APP_CONFIG } from '../../common/tokens';
import { AppConfig } from '../../config/app-config';
import { SupabaseAuthenticatedRequest as Request } from '../auth/supabase-auth.guard';
import { SupabaseRequestClientService } from '../auth/supabase-request-client.service';
import { capabilities } from '../auth/capabilities';
import { pilot, textbooks } from './catalog';
import {
  EduBook,
  EduQuestion,
  EduInput,
  EduPaper,
  EduStatus,
  EduAttempt,
  assignment,
  childInput,
  checkLesson,
  exercise,
  grade,
  marking,
  membership,
  nextStatus,
  paper,
  parse,
  progress,
  question,
  review,
  runEdit,
  textbook,
} from './education';
import { createHash, randomUUID } from 'node:crypto';
import { privatePackFor, PrivatePack } from './private-pack';

type Scope = { familyId: string; owner: boolean; childId: string | null };
type Member = { user_id: string; display_name: string; owner: boolean };
type Child = { id: string; name: string; goal: string };
type PaperRow = {
  id: string;
  title: string;
  created_at: string;
  questions: EduQuestion[];
  family_id: string | null;
};
type RunRow = {
  id: string;
  child_id: string;
  paper_id: string;
  revision: number;
  cursor_index: number;
  phase: EduAttempt['phase'];
  answers: EduAttempt['answers'];
  results: EduStatus[];
  updated_at: string;
};
type ProgressRow = {
  child_id: string;
  source_id: string;
  kind: string;
  payload: Record<string, unknown>;
  revision: number;
  updated_at: string;
};
type Data<T> = { data: T | null; error: PostgrestError | null };
const read = <T>(result: Data<T>) => {
  if (result.error?.code === '23505') throw new ConflictException('数据已变化，请刷新后重试');
  if (result.error) throw new ServiceUnavailableException('教育数据暂时不可用');
  return result.data;
};
const required = <T>(value: T | null | undefined): T => {
  if (!value) throw new NotFoundException('未找到记录');
  return value;
};
const paperOf = (p: PaperRow): EduPaper => ({
  id: p.id,
  title: p.title,
  questions: p.questions,
  createdAt: p.created_at,
});
const attempt = (r: RunRow): EduAttempt => ({
  id: r.id,
  childId: r.child_id,
  paperId: r.paper_id,
  revision: r.revision,
  answers: r.answers,
  results: r.results,
  phase: r.phase,
  cursor: r.cursor_index,
  updatedAt: r.updated_at,
});
const rows = 'id,child_id,paper_id,revision,answers,results,phase,cursor_index,updated_at';
const promptKey = (q: EduQuestion) =>
  JSON.stringify([q.prompt.normalize('NFKC').replace(/\s+/g, ''), q.items, q.options]);
type Privilege = 'editor' | 'reviewer' | 'teaching';

@Injectable()
export class EduService {
  private store?: SupabaseClient;
  constructor(
    private readonly clients: SupabaseRequestClientService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}
  // Private tables hold frozen answer keys. Never pass this client to the browser.
  private get db() {
    const { url, serviceRoleKey } = this.config.supabase;
    if (!url || !serviceRoleKey) throw new ServiceUnavailableException('教育数据服务尚未配置');
    return (this.store ??= createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    }));
  }
  private actor(req: Request) {
    if (req.auth?.tier !== 'user' || !req.auth.userId || !req.auth.sessionId)
      throw new ForbiddenException();
    return req.auth.userId;
  }
  private async access(req: Request) {
    this.actor(req);
    return read<Scope>(await this.clients.create(req).rpc('edu_scope'));
  }
  private async staff(req: Request, need: Privilege) {
    const { eduEditor, eduReviewer } = capabilities(req.auth);
    if (
      !{ editor: eduEditor, reviewer: eduReviewer, teaching: eduEditor || eduReviewer }[need] ||
      (await this.access(req))?.childId
    )
      throw new ForbiddenException();
  }
  private async scope(req: Request, parent = true) {
    const s = await this.access(req);
    if (!s || (parent && s.childId)) throw new ForbiddenException();
    return s;
  }
  async defaultPack(req: Request): Promise<{ scope: string; pack: PrivatePack | null }> {
    const actor = this.actor(req);
    const scope = await this.access(req);
    const owners = [actor];
    if (scope && !scope.owner) {
      const owner = read<{ user_id: string }>(await this.db.from('edu_members')
        .select('user_id').eq('family_id', scope.familyId).eq('owner', true).maybeSingle());
      if (owner) owners.push(owner.user_id);
    }
    return { scope: createHash('sha256').update('edu:v1:' + actor).digest('hex'), pack: await privatePackFor(this.db, owners) };
  }
  async membership(req: Request, input: z.output<typeof membership>) {
    this.actor(req);
    const data = read<string>(
      await this.clients.create(req).rpc('edu_membership', parse(membership, input)),
    );
    if (data === 'ok') return { ok: true };
    if (data?.match(/^[a-f0-9]{36}$/)) return { ok: true, inviteCode: data };
    if (data === 'wait') throw new HttpException('请在十分钟后重试', 429);
    if (data === 'conflict') throw new ConflictException('已加入家庭');
    if (data === 'invalid') throw new BadRequestException('请检查家庭信息、邀请码或家长 PIN');
    throw new ForbiddenException();
  }
  async createChild(req: Request, input: z.output<typeof childInput>) {
    const { familyId } = await this.scope(req);
    return required(
      read<Child>(
        await this.db
          .from('edu_children')
          .insert({ family_id: familyId, ...parse(childInput, input) })
          .select('id,name,goal')
          .single(),
      ),
    );
  }
  async removeMember(req: Request, memberId: string) {
    const s = await this.scope(req);
    if (!s.owner || this.actor(req) === memberId) throw new ForbiddenException();
    required(
      read(
        await this.db
          .from('edu_members')
          .delete()
          .eq('family_id', s.familyId)
          .eq('owner', false)
          .eq('user_id', parse(z.uuid(), memberId))
          .select('user_id')
          .maybeSingle(),
      ),
    );
    return { ok: true };
  }
  private async books(): Promise<EduBook[]> {
    const extra = read<{ content: EduBook }[]>(await this.db.from('edu_books').select('content')) || [];
    return [...textbooks, ...extra.map((b) => b.content)];
  }
  async addBook(req: Request, input: EduBook) {
    await this.staff(req, 'reviewer');
    const book = parse(textbook, input);
    if (textbooks.some((b) => b.id === book.id)) throw new ConflictException('教材标识已存在');
    read(
      await this.db
        .from('edu_books')
        .insert({ id: book.id, content: book, created_by: this.actor(req) }),
    );
    return book;
  }
  private async questions(familyId: string | null, released = false) {
    const entries = new Map<string, EduQuestion>();
    if (!familyId) for (const q of pilot) entries.set(q.id, q);
    // The browser never provides a family_id filter. Page across the PostgREST row limit.
    for (let start = 0; ; start += 500) {
      const query = this.db
        .from(released ? 'edu_released_questions' : 'edu_current_questions')
        .select('content')
        .order('id')
        .range(start, start + 499);
      const batch =
        read<{ content: EduQuestion }[]>(
          await (familyId ? query.eq('family_id', familyId) : query.is('family_id', null)),
        ) || [];
      for (const { content } of batch) entries.set(content.id, content);
      if (batch.length < 500) break;
    }
    return Array.from(entries.values()).filter((q) => !released || q.status === 'published');
  }
  private async papers(familyId: string | null) {
    const query = this.db
      .from('edu_papers')
      .select('id,title,questions,created_at,family_id')
      .order('created_at', { ascending: false });
    return (
      read<PaperRow[]>(
        await (familyId ? query.eq('family_id', familyId) : query.is('family_id', null)),
      ) || []
    );
  }
  async catalog(req: Request) {
    await this.staff(req, 'teaching');
    const [books, questions, papers] = await Promise.all([
      this.books(),
      this.questions(null),
      this.papers(null),
    ]);
    return { books, questions, papers: papers.map(paperOf) };
  }
  async history(req: Request, id: string) {
    await this.staff(req, 'teaching');
    const records =
      read<{ content: EduQuestion }[]>(
        await this.db
          .from('edu_questions')
          .select('content')
          .is('family_id', null)
          .eq('id', parse(z.uuid(), id))
          .order('version', { ascending: false }),
      ) || [];
    const all = [...records.map((r) => r.content), ...pilot.filter((q) => q.id === id)];
    if (!all.length) throw new NotFoundException();
    return all;
  }
  private async append(req: Request, familyId: string | null, q: EduQuestion) {
    read(
      await this.db
        .from('edu_questions')
        .insert({
          id: q.id,
          version: q.version,
          status: q.status,
          content: q,
          family_id: familyId,
          created_by: this.actor(req),
        }),
    );
    return q;
  }
  async saveQuestion(req: Request, input: EduInput, personal = false) {
    const familyId = personal ? (await this.scope(req)).familyId : null;
    if (!personal) await this.staff(req, 'editor');
    const q = parse(question, input);
    checkLesson(
      (await this.books()).find((b) => b.id === q.bookId),
      q,
    );
    if (q.id) {
      const existing = required((await this.questions(familyId)).find((item) => item.id === q.id));
      if (existing.version !== q.version || existing.status === 'review')
        throw new ConflictException('题目已更新或在审核中');
    }
    const updated: EduQuestion = {
      ...q,
      id: q.id || randomUUID(),
      version: (q.version ?? 0) + 1,
      status: personal ? 'published' : 'draft',
    };
    delete updated.comment;
    return this.append(req, familyId, updated);
  }
  async review(req: Request, input: z.output<typeof review>) {
    const op = parse(review, input);
    await this.staff(req, op.action === 'submit' ? 'editor' : 'reviewer');
    const history = await this.history(req, op.id);
    const status = nextStatus(history[0], op);
    const base =
      op.action === 'restore'
        ? required(history.find((q) => q.version === op.restoreVersion))
        : history[0];
    return this.append(req, null, { ...base, status, version: op.version + 1, comment: op.comment });
  }
  async compose(req: Request, input: z.output<typeof paper>, personal = false) {
    const familyId = personal ? (await this.scope(req)).familyId : null;
    if (!personal) await this.staff(req, 'reviewer');
    const { title, questionIds } = parse(paper, input);
    const pool = await this.questions(null, true);
    if (familyId) pool.push(...(await this.questions(familyId, true)));
    const questions = questionIds.map((id) => required(pool.find((q) => q.id === id)));
    if (new Set(questions.map(promptKey)).size !== questions.length)
      throw new BadRequestException('试卷有重复题目');
    const row = required(
      read<PaperRow>(
        await this.db
          .from('edu_papers')
          .insert({ family_id: familyId, title, questions, created_by: this.actor(req) })
          .select('*')
          .single(),
      ),
    );
    return paperOf(row);
  }
  private async household(req: Request, s: Scope) {
    const { familyId, childId } = s;
    const children = this.db.from('edu_children').select('id,name,goal').eq('family_id', familyId);
    const runs = this.db
      .from('edu_runs')
      .select(rows)
      .eq('family_id', familyId)
      .order('updated_at', { ascending: false });
    const [people, sessions] = await Promise.all([
      childId ? children.eq('id', childId) : children,
      childId ? runs.eq('child_id', childId) : runs,
    ]);
    const allRuns = read<RunRow[]>(sessions) || [];
    const kids = read<Child[]>(people) || [];
    if (childId) {
      const ids = [...new Set(allRuns.map((r) => r.paper_id))];
      const selected = ids.length
        ? read<PaperRow[]>(await this.db.from('edu_papers').select('*').in('id', ids)) || []
        : [];
      const assignments = allRuns.map((row) => {
        const selectedPaper = required(
          selected.find((p) => p.id === row.paper_id && (!p.family_id || p.family_id === familyId)),
        );
        return {
          ...attempt(row),
          title: selectedPaper.title,
          questions:
            row.phase === 'draft' ? selectedPaper.questions.map(exercise) : selectedPaper.questions,
        };
      });
      return { mode: 'child' as const, child: required(kids[0]), assignments };
    }
    const [members, books, published, privateQuestions, publicPapers, privatePapers] = await Promise.all(
      [
        this.db.from('edu_members').select('user_id,owner,display_name').eq('family_id', familyId),
        this.books(),
        this.questions(null, true),
        this.questions(familyId, true),
        this.papers(null),
        this.papers(familyId),
      ],
    );
    return {
      mode: 'parent' as const,
      familyId,
      owner: s.owner,
      children: kids,
      members: (read<Member[]>(members) || []).map((m) => ({
        id: m.user_id,
        name: m.display_name,
        owner: m.owner,
        self: m.user_id === this.actor(req),
      })),
      books,
      published,
      privateQuestions,
      papers: [...privatePapers, ...publicPapers].map(paperOf),
      assignments: allRuns.map(attempt),
    };
  }
  async family(req: Request) {
    const s = await this.access(req);
    return s ? this.household(req, s) : { mode: 'unregistered' as const };
  }
  async assign(req: Request, input: z.output<typeof assignment>) {
    const { familyId } = await this.scope(req);
    const { id, paperId, childId } = parse(assignment, input);
    required(
      read(
        await this.db
          .from('edu_children')
          .select('id')
          .eq('family_id', familyId)
          .eq('id', childId)
          .maybeSingle(),
      ),
    );
    const selected = required(
      read<PaperRow>(await this.db.from('edu_papers').select('*').eq('id', paperId).maybeSingle()),
    );
    if (selected.family_id !== null && selected.family_id !== familyId) throw new NotFoundException();
    const active = new Map(
      [...(await this.questions(null, true)), ...(await this.questions(familyId, true))].map((q) => [
        q.id,
        q,
      ]),
    );
    if (selected.questions.some((q) => active.get(q.id)?.version !== q.version))
      throw new ConflictException('题目已更新或停用，请重新组卷');
    const record = { id, family_id: familyId, child_id: childId, paper_id: paperId };
    const saved = await this.db.from('edu_runs').insert(record).select(rows).single();
    if (saved.error?.code === '23505')
      return attempt(
        required(read<RunRow>(await this.db.from('edu_runs').select(rows).match(record).maybeSingle())),
      );
    return attempt(required(read<RunRow>(saved)));
  }
  private async run(s: Scope, id: string) {
    const query = this.db.from('edu_runs').select(rows).eq('family_id', s.familyId).eq('id', id);
    return required(
      read<RunRow>(await (s.childId ? query.eq('child_id', s.childId) : query).maybeSingle()),
    );
  }
  private async updateRun(
    familyId: string,
    current: RunRow,
    results: EduStatus[],
    patch: Partial<RunRow>,
  ) {
    const phase = results.length ? (results.includes('pending') ? 'pending' : 'submitted') : 'draft';
    const saved = read<RunRow>(
      await this.db
        .from('edu_runs')
        .update({
          ...patch,
          phase,
          results,
          updated_at: new Date().toISOString(),
          revision: current.revision + 1,
        })
        .eq('id', current.id)
        .eq('family_id', familyId)
        .eq('revision', current.revision)
        .select(rows)
        .maybeSingle(),
    );
    if (!saved) throw new ConflictException('试卷已在另一设备更新');
    return attempt(saved);
  }
  async saveRun(req: Request, input: z.output<typeof runEdit>) {
    const s = await this.scope(req, false);
    if (!s.childId) throw new ForbiddenException();
    const patch = parse(runEdit, input);
    const current = await this.run(s, patch.id);
    if (
      current.phase !== 'draft' &&
      patch.submit &&
      JSON.stringify(current.answers) === JSON.stringify(patch.answers)
    )
      return attempt(current);
    if (current.phase !== 'draft' || current.revision !== patch.revision)
      throw new ConflictException('试卷已提交或已在另一设备更新');
    const frozen = required(
      read<PaperRow>(
        await this.db.from('edu_papers').select('questions').eq('id', current.paper_id).maybeSingle(),
      ),
    ).questions;
    if (patch.cursor >= frozen.length || patch.answers.length !== frozen.length)
      throw new BadRequestException('答题数据不完整');
    const results = patch.submit ? frozen.map((q, i) => grade(q, patch.answers[i])) : [];
    return this.updateRun(s.familyId, current, results, {
      cursor_index: patch.cursor,
      answers: patch.answers,
    });
  }
  async mark(req: Request, input: z.output<typeof marking>) {
    const s = await this.scope(req);
    const patch = parse(marking, input);
    const current = await this.run(s, patch.id);
    if (
      current.revision !== patch.revision ||
      current.phase !== 'pending' ||
      current.results[patch.index] !== 'pending'
    )
      throw new ConflictException('题目已核对或版本已更新');
    const results = [...current.results];
    results[patch.index] = patch.correct ? 'correct' : 'wrong';
    return this.updateRun(s.familyId, current, results, {});
  }
  async listProgress(req: Request, childId: string) {
    const s = await this.scope(req, false);
    if (s.childId && s.childId !== childId) throw new ForbiddenException();
    const records: ProgressRow[] = [];
    for (let start = 0; ; start += 500) {
      const batch =
        read<ProgressRow[]>(
          await this.db
            .from('edu_progress')
            .select('child_id,source_id,kind,payload,revision,updated_at')
            .eq('family_id', s.familyId)
            .eq('child_id', parse(z.uuid(), childId))
            .order('source_id')
            .range(start, start + 499),
        ) || [];
      records.push(...batch);
      if (batch.length < 500) break;
    }
    return records.filter(r=>!s.childId || r.kind!=='question').map((r) => ({
      childId: r.child_id,
      sourceId: r.source_id,
      kind: r.kind,
      payload: r.payload,
      revision: r.revision,
      updatedAt: r.updated_at,
    }));
  }
  async saveProgress(req: Request, input: z.output<typeof progress>) {
    const s = await this.scope(req, false);
    const p = parse(progress, input);
    if (s.childId && (s.childId !== p.childId || p.kind === 'question')) throw new ForbiddenException();
    required(
      read(
        await this.db
          .from('edu_children')
          .select('id')
          .eq('id', p.childId)
          .eq('family_id', s.familyId)
          .maybeSingle(),
      ),
    );
    const key = { family_id: s.familyId, child_id: p.childId, source_id: p.sourceId };
    const next = {
      kind: p.kind,
      payload: p.payload,
      revision: p.revision + 1,
      updated_at: new Date().toISOString(),
    };
    const saved =
      p.revision === 0
        ? await this.db
            .from('edu_progress')
            .insert({ ...key, ...next })
            .select('revision')
            .single()
        : await this.db
            .from('edu_progress')
            .update(next)
            .match({ ...key, kind: p.kind, revision: p.revision })
            .select('revision')
            .maybeSingle();
    if (saved.error?.code === '23505' || (!saved.data && !saved.error)) {
      const old = read<ProgressRow>(
        await this.db.from('edu_progress').select('kind,payload,revision').match(key).maybeSingle(),
      );
      if (old?.kind === p.kind && isDeepStrictEqual(old.payload, p.payload))
        return { revision: old.revision };
      throw new ConflictException('记录已更新，已保留本机版本');
    }
    return required(read<{ revision: number }>(saved));
  }
}
