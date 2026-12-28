import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { z } from 'zod';

const text = (max: number) => z.string().trim().min(1).max(max);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const revision = z.int().min(0).max(2147483646);
export const day = z.iso.date().refine((s) => s.slice(0, 4) !== '0000');
const childId = z.uuid();
const dateKey = { childId, date: day, revision };
const previewPrefix = 'data:image/jpeg;base64,';
const jpeg = z
  .string()
  .max(180000)
  .startsWith(previewPrefix)
  .refine((value) => {
    const data = value.slice(previewPrefix.length);
    const bytes = Buffer.from(data, 'base64');
    return (
      bytes.length > 4 &&
      bytes[0] === 255 &&
      bytes[1] === 216 &&
      bytes[2] === 255 &&
      bytes.at(-2) === 255 &&
      bytes.at(-1) === 217 &&
      bytes.toString('base64') === data
    );
  }, '请提供 JPEG 格式的打印预览');
const attachment = z.strictObject({
  name: text(160).regex(/^[^/\\\u0000-\u001f]+$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  preview: jpeg,
});
const task = z.strictObject({
  id,
  subject: text(20),
  title: text(100),
  detail: z.string().trim().max(1200),
  optional: z.boolean(),
  requiresSubmit: z.boolean(),
  file: attachment.optional(),
});
const reminder = z.strictObject({ id, text: text(300) });
const uniqueIds = (items: { id: string }[]) =>
  new Set(items.map((item) => item.id)).size === items.length;
const draft = z
  .strictObject({
    title: text(80),
    tasks: z.array(task).max(30).refine(uniqueIds, '作业标识重复'),
    reminders: z.array(reminder).max(30).refine(uniqueIds, '提醒标识重复'),
    source: z.string().trim().max(6000),
  })
  .refine((d) => d.tasks.length + d.reminders.length > 0, '请添加作业或提醒')
  .refine((d) => Buffer.byteLength(JSON.stringify(d)) <= 512 * 1024, '预览和作业合计不能超过 512 KiB');

export const changeHomework = z.discriminatedUnion('action', [
  z.strictObject({ ...dateKey, action: z.literal('draft'), draft }),
  z.strictObject({ ...dateKey, action: z.literal('restore'), version: z.int().positive().max(2147483646) }),
  z.strictObject({ ...dateKey, action: z.enum(['publish', 'discard']) }),
  z.strictObject({
    ...dateKey,
    action: z.enum(['check', 'reminder', 'receipt']),
    id,
    done: z.boolean(),
  }),
  z.strictObject({
    ...dateKey,
    action: z.enum(['request', 'reject', 'printed', 'retry']),
    id,
  }),
  z.strictObject({ ...dateKey, action: z.literal('approve'), id, deviceVersion: z.uuid() }),
  z.discriminatedUnion('mode', [
    z.strictObject({ ...dateKey, action: z.literal('cancel'), id, mode: z.literal('child') }),
    z.strictObject({ ...dateKey, action: z.literal('cancel'), id, mode: z.literal('parent'), deviceVersion: z.uuid() }),
  ]),
]);
export const deviceChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('pair'), childId, name: text(60), deviceVersion: z.uuid().nullable() }),
  z.strictObject({ action: z.literal('revoke'), childId, deviceVersion: z.uuid() }),
]);
export const macDraft = z.strictObject({ date: day, revision: revision.optional(), draft });
export const validatePrint = z.strictObject({ id: z.uuid() });
export type PrintValidation = z.output<typeof validatePrint>;
export const printResult = z.strictObject({ id: z.uuid(), status: z.enum(['printed', 'unknown']) });
export type HomeworkChange = z.output<typeof changeHomework>;
export type HomeworkDeviceChange = z.output<typeof deviceChange>;
export type MacDraft = z.output<typeof macDraft>;
export type PrintResult = z.output<typeof printResult>;
export type HomeworkDraft = z.output<typeof draft>;
type Input = z.output<typeof task>;
type Reminder = z.output<typeof reminder> & { done: boolean };
type PrintStatus = 'none' | 'waiting' | 'rejected' | 'queued' | 'claimed' | 'printed' | 'unknown';
type PublishedTask = Input & {
  done: boolean;
  needsReview: boolean;
  submitted: boolean;
  recheck: boolean;
  print: PrintStatus;
};
type PrivateTask = PublishedTask & { jobId?: string; deviceId?: string; claimedAt?: string; validatedAt?: string };
type ChildTask = Omit<PublishedTask, 'file' | 'submitted' | 'recheck'> & { file?: { name: string } };
export type HomeworkBoard = {
  date: string;
  revision: number;
  title: string;
  tasks: (ChildTask | PublishedTask)[];
  reminders?: Reminder[];
  source?: string;
  draft?: HomeworkDraft | null;
};
export type HomeworkPage = {
  childId: string;
  mode: 'child' | 'parent';
  boards: HomeworkBoard[];
  device?: { version: string; name: string; pairedAt: string; lastSeenAt: string | null } | null;
  nextBefore: string | null;
};
export type HomeworkHistory = {
  childId: string;
  date: string;
  versions: { revision: number; publishedAt: string | null; draft: HomeworkDraft }[];
  nextBefore: number | null;
};
export type StoredBoard = {
  date: string;
  revision: number;
  title: string;
  tasks: PrivateTask[];
  reminders: Reminder[];
  source: string;
  draft: HomeworkDraft | null;
};
export const emptyBoard = (date: string): StoredBoard => ({
  date,
  revision: 0,
  title: '',
  tasks: [],
  reminders: [],
  source: '',
  draft: null,
});
export const conflict = () => new ConflictException('作业已变化，请刷新后重试');
const pending = (item: PrivateTask) => item.print === 'claimed' || item.print === 'unknown';

export function normalizeBoard(board: StoredBoard, deviceId: string | null) {
  // A claimed job is never automatically reissued, even after a device replacement.
  for (const item of board.tasks) {
    const replaced = deviceId !== item.deviceId;
    if (item.print === 'queued' && replaced) item.print = 'waiting';
    if (
      item.print === 'claimed' &&
      (replaced || !item.claimedAt || Date.now() - Date.parse(item.claimedAt) >= 300000)
    )
      item.print = 'unknown';
  }
  return board;
}

export function projectBoard(board: StoredBoard, learning: boolean): HomeworkBoard {
  const tasks = board.tasks.map(
    ({
      id,
      subject,
      title,
      detail,
      optional,
      requiresSubmit,
      done,
      needsReview,
      print,
      submitted,
      recheck,
      file,
    }) => {
      const visible = { id, subject, title, detail, optional, requiresSubmit, done, needsReview, print };
      if (learning) return file ? { ...visible, file: { name: file.name } } : visible;
      return { ...visible, submitted, recheck, file };
    },
  );
  const { date, revision, title, reminders, source, draft } = board;
  if (learning) return { date, revision, title, tasks };
  return { date, revision, title, tasks, reminders, source, draft };
}

function mergeTask(input: Input, old?: PrivateTask): PrivateTask {
  if (!old)
    return {
      ...input,
      done: false,
      needsReview: false,
      submitted: false,
      recheck: false,
      print: 'none',
    };
  const { id, title, detail, subject, optional, requiresSubmit, file } = old;
  const sameFile = file?.sha256 === input.file?.sha256;
  const changed =
    !sameFile ||
    !isDeepStrictEqual(
      { id, title, detail, subject, optional, requiresSubmit },
      {
        id: input.id,
        title: input.title,
        detail: input.detail,
        subject: input.subject,
        optional: input.optional,
        requiresSubmit: input.requiresSubmit,
      },
    );
  const merged: PrivateTask = {
    ...input,
    done: old.done,
    needsReview: old.done && (old.needsReview || changed),
    submitted: old.submitted,
    recheck: input.requiresSubmit && old.submitted && (old.recheck || changed),
    print: sameFile ? old.print : 'none',
  };
  if (sameFile) {
    merged.jobId = old.jobId;
    merged.deviceId = old.deviceId;
    merged.claimedAt = old.claimedAt;
    merged.validatedAt = old.validatedAt;
  }
  return merged;
}

function publish(board: StoredBoard): StoredBoard {
  const d = board.draft;
  if (!d) throw conflict();
  for (const prev of board.tasks.filter(pending)) {
    if (!d.tasks.some((t) => t.id === prev.id && t.file?.sha256 === prev.file?.sha256))
      throw new ConflictException('打印结果尚未确认，请先核对出纸情况');
  }
  return {
    ...board,
    title: d.title,
    source: d.source,
    draft: null,
    tasks: d.tasks.map((t) =>
      mergeTask(
        t,
        board.tasks.find((prev) => prev.id === t.id),
      ),
    ),
    reminders: d.reminders.map((r) => ({
      ...r,
      done: board.reminders.some((old) => old.id === r.id && old.text === r.text && old.done),
    })),
  };
}

function updatePrint(
  item: PrivateTask,
  action: HomeworkChange['action'],
  learning: boolean,
  deviceId: string | null,
) {
  if (!item.file) throw new BadRequestException('没有可打印的文件');
  const current = item.print;
  if (
    action === 'request' &&
    (current === 'none' || current === 'rejected') &&
    (!item.done || item.needsReview)
  ) {
    item.print = 'waiting';
  } else if (action === 'cancel' && (current === 'waiting' || (!learning && current === 'queued'))) {
    item.print = 'none';
  } else if (action === 'approve' && current === 'waiting') {
    if (!deviceId) throw new ConflictException('请先配对家庭 Mac');
    item.deviceId = deviceId;
    item.jobId = randomUUID();
    item.print = 'queued';
  } else if (action === 'reject' && current === 'waiting') {
    item.print = 'rejected';
  } else if (action === 'printed' && current === 'unknown') {
    item.print = 'printed';
  } else if (action === 'retry' && current === 'unknown') {
    item.print = 'waiting';
  } else throw conflict();
  if (['none', 'waiting', 'rejected'].includes(item.print)) {
    delete item.jobId;
    delete item.deviceId;
    delete item.claimedAt;
    delete item.validatedAt;
  }
}

export function editBoard(
  board: StoredBoard,
  change: Exclude<HomeworkChange, { action: 'restore' }>,
  learning: boolean,
  deviceId: string | null,
): StoredBoard {
  if (learning && !['check', 'request', 'cancel'].includes(change.action))
    throw new ForbiddenException();
  if (!learning && ['check', 'request'].includes(change.action)) throw new ForbiddenException();
  if (change.action === 'cancel' && (change.mode === 'child') !== learning) throw new ForbiddenException();
  if ('deviceVersion' in change && change.deviceVersion !== deviceId) throw conflict();
  if (learning && !board.tasks.length) throw new NotFoundException();
  if (change.revision !== board.revision) throw conflict();
  if (change.action === 'draft') return { ...board, draft: change.draft };
  if (change.action === 'publish') return publish(board);
  if (change.action === 'discard' && board.draft) return { ...board, draft: null };
  if (!('id' in change)) throw conflict();
  if (change.action === 'reminder') {
    const entry = board.reminders.find((r) => r.id === change.id);
    if (!entry) throw new NotFoundException();
    entry.done = change.done;
    return board;
  }
  const item = board.tasks.find((t) => t.id === change.id);
  if (!item) throw new NotFoundException();
  if (change.action === 'check') {
    item.done = change.done;
    item.needsReview = false;
    if (!item.done && item.submitted && item.requiresSubmit) item.recheck = true;
    if (item.done && item.print === 'waiting') item.print = 'none';
  } else if (change.action === 'receipt') {
    if (change.done && (!item.requiresSubmit || !item.done || item.needsReview)) throw conflict();
    if (!change.done && !item.requiresSubmit && !item.recheck) throw conflict();
    item.submitted = change.done;
    item.recheck = false;
  } else updatePrint(item, change.action, learning, deviceId);
  return board;
}
