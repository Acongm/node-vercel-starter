import { BadRequestException, ConflictException } from '@nestjs/common';
import { z } from 'zod';

const caption = z.string().trim().min(1).max(2000);
const id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const names = z.array(caption).min(1).max(64);
const distinct = (values: string[]) => new Set(values).size === values.length;
const unique = names.refine(distinct);
export const textbook = z
  .strictObject({
    id,
    title: caption,
    subject: z.enum(['math', 'chinese', 'english']),
    grade: z.number().int().min(1).max(12),
    semester: z.enum(['a', 'b']),
    skills: z.record(id, caption),
    lessons: z
      .array(z.strictObject({ id, title: caption, unit: id, skills: z.array(id).min(1) }))
      .min(1)
      .max(500),
  })
  .refine(
    (b) =>
      distinct(b.lessons.map((l) => l.id)) &&
      b.lessons.every((l) => l.skills.every((s) => Object.hasOwn(b.skills, s))),
    '课时或知识点无效',
  );
export type EduBook = z.output<typeof textbook>;

export const question = z
  .strictObject({
    id: z.uuid().optional(),
    version: z.number().int().positive().optional(),
    bookId: id,
    lessonId: id,
    skill: id,
    prompt: caption,
    explanation: caption,
    source: caption,
    difficulty: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    points: z.number().positive().max(1000).multipleOf(0.5),
    type: z.enum(['choice', 'fill', 'group', 'pair', 'sort', 'manual']),
    answer: z.union([caption, names]),
    items: unique.optional(),
    options: unique.optional(),
    labels: names.optional(),
    alternatives: z.array(names).max(20).optional(),
    ranks: z.record(caption, z.number()).optional(),
    status: z.enum(['draft', 'review', 'published', 'disabled', 'rejected']).optional(),
    comment: z.string().max(2000).optional(),
  })
  .superRefine((q, ctx) => {
    const fail = (field: string) =>
      ctx.addIssue({ code: 'custom', path: [field], message: '题型与内容不匹配' });
    const { answer, items, options } = q;
    if (!!q.id !== !!q.version) fail('version');
    if (q.type !== 'fill' && (q.labels || q.alternatives)) fail('alternatives');
    if (q.type !== 'sort' && q.ranks) fail('ranks');
    if (['choice', 'group', 'pair'].includes(q.type) && (!options || options.length < 2))
      fail('options');
    if (q.type === 'manual' || q.type === 'choice') {
      if (typeof answer !== 'string' || (q.type === 'choice' && !options?.includes(answer)))
        fail('answer');
    } else if (!Array.isArray(answer)) fail('answer');
    else if (q.type === 'fill') {
      if (
        (q.labels && q.labels.length !== answer.length) ||
        q.alternatives?.some((a) => a.length !== answer.length)
      )
        fail('labels');
    } else if (!items || items.length !== answer.length) fail('items');
    else if (q.type === 'sort') {
      if (!distinct(answer) || answer.some((a) => !items.includes(a))) fail('answer');
      if (
        q.ranks &&
        answer.some(
          (s, i) => !Number.isFinite(q.ranks?.[s]) || (i && q.ranks![s] < q.ranks![answer[i - 1]]),
        )
      )
        fail('ranks');
    } else if (answer.some((s) => !options?.includes(s)) || (q.type === 'pair' && !distinct(answer)))
      fail('answer');
  });
export type EduInput = z.output<typeof question>;
export type EduQuestion = EduInput & {
  id: string;
  version: number;
  status: NonNullable<EduInput['status']>;
};
export type EduPaper = { id: string; title: string; questions: EduQuestion[]; createdAt: string };
export const paper = z.strictObject({
  title: caption.max(120),
  questionIds: z.array(z.uuid()).min(1).max(100).refine(distinct),
});
export const review = z.strictObject({
  id: z.uuid(),
  version: z.number().int().positive(),
  action: z.enum(['submit', 'publish', 'reject', 'disable', 'restore']),
  restoreVersion: z.number().int().positive().optional(),
  comment: z.string().trim().max(2000).optional(),
});
export type EduReview = z.output<typeof review>;
export const membership = z.strictObject({
  action: z.enum(['create', 'join', 'invite', 'learn', 'unlock']),
  name: caption.max(60).optional(),
  code: caption.max(64).optional(),
  pin: z
    .string()
    .regex(/^\d{6}$/)
    .optional(),
  child: z.uuid().optional(),
});
export const childInput = z.strictObject({
  name: caption.max(60),
  goal: z.string().trim().max(500).optional(),
});
export const assignment = z.strictObject({ id: z.uuid(), paperId: z.uuid(), childId: z.uuid() });
const answer = z.union([z.string().max(4000), z.array(z.string().max(2000)).max(64), z.null()]);
export const runEdit = z.strictObject({
  id: z.uuid(),
  revision: z.number().int().positive(),
  cursor: z.number().int().min(0),
  answers: z.array(answer).max(100),
  submit: z.boolean(),
});
export const marking = z.strictObject({
  id: z.uuid(),
  revision: z.number().int().positive(),
  index: z.number().int().min(0),
  correct: z.boolean(),
});
export const progress = z
  .strictObject({
    childId: z.uuid(),
    sourceId: caption.max(320),
    kind: z.enum(['attempt', 'paper', 'question', 'favorite', 'words', 'pages', 'progress']),
    payload: z.record(z.string(), z.unknown()),
    revision: z.number().int().nonnegative(),
  })
  .refine((p) => JSON.stringify(p.payload).length <= 50000, '学习记录过长');
export type EduProgress = z.output<typeof progress>;
export type EduRunEdit = z.output<typeof runEdit>;
export type EduStatus = 'correct' | 'wrong' | 'pending' | 'skipped';
export type EduAttempt = {
  id: string;
  childId: string;
  paperId: string;
  revision: number;
  phase: 'draft' | 'pending' | 'submitted';
  answers: EduRunEdit['answers'];
  cursor: number;
  results: EduStatus[];
  updatedAt: string;
};

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues[0];
    throw new BadRequestException(detail.path.join('.') + ' ' + detail.message);
  }
  return parsed.data;
}

export function checkLesson(b: EduBook | undefined, q: EduInput) {
  const lesson = b?.lessons.find((l) => l.id === q.lessonId);
  if (!lesson?.skills.includes(q.skill)) throw new BadRequestException('课时或知识点不存在');
  if (b?.subject === 'math' && b.id === 'ma-1a-2024-r1' && ['u2', 'u4'].includes(lesson.unit)) {
    const limit = lesson.unit === 'u2' ? 5 : 10;
    // 不把相邻的多个作答位拼成新算式（例如两组答案的 4、＋、4）。
    const content = [q.prompt, q.items, q.options, q.answer, q.alternatives]
      .flat(2)
      .join('；')
      .normalize('NFKC');
    if (Array.from(content.matchAll(/\d+/g)).some((m) => Number(m[0]) > limit))
      throw new BadRequestException('题目超出本单元的数域');
    for (const [, a, op, b] of content.matchAll(/(\d+)\s*([+−-])\s*(\d+)/g)) {
      const n = op === '+' ? Number(a) + Number(b) : Number(a) - Number(b);
      if (n < 0 || n > limit) throw new BadRequestException('算式超出本单元的数域');
    }
    const expr = q.prompt.normalize('NFKC').match(/^\s*(\d+)\s*([+−-])\s*(\d+)\s*=\s*[□?]?\s*$/);
    if (expr && ['choice', 'fill'].includes(q.type)) {
      const expected =
        expr[2] === '+' ? Number(expr[1]) + Number(expr[3]) : Number(expr[1]) - Number(expr[3]);
      if ([q.answer, ...(q.alternatives || [])].some((a) => Number(a) !== expected))
        throw new BadRequestException('答案与算式不一致');
    }
  }
}

export function nextStatus(current: EduQuestion, op: EduReview): EduQuestion['status'] {
  if (current.version !== op.version) throw new ConflictException('题目版本已变化');
  switch (op.action) {
    case 'restore':
      return 'draft';
    case 'submit':
      if (['draft', 'rejected'].includes(current.status)) return 'review';
      break;
    case 'publish':
      if (current.status === 'review') return 'published';
      break;
    case 'reject':
      if (current.status === 'review') return 'rejected';
      break;
    case 'disable':
      if (current.status === 'published') return 'disabled';
      break;
  }
  throw new ConflictException('当前状态不允许此操作');
}

export function grade(q: EduQuestion, value: EduRunEdit['answers'][number]): EduStatus {
  if (value == null || value === '' || (Array.isArray(value) && !value.some((v) => v.trim())))
    return 'skipped';
  if (q.type === 'manual') return 'pending';
  if (typeof q.answer === 'string') return value === q.answer ? 'correct' : 'wrong';
  if (!Array.isArray(value) || value.length !== q.answer.length || value.some((v) => !v.trim()))
    return 'wrong';
  if (q.type === 'sort' && (!distinct(value) || value.some((v) => !q.items?.includes(v))))
    return 'wrong';
  const correct = [q.answer, ...(q.alternatives || [])].some((row) =>
    row.every((s, i) =>
      q.ranks
        ? q.ranks[s] === q.ranks[value[i]]
        : s.normalize('NFC') === value[i].normalize('NFC').trim(),
    ),
  );
  return correct ? 'correct' : 'wrong';
}

// Use a positive projection. A diagram, rank, comment or distractor explanation could reveal the key.
export function exercise(q: EduQuestion) {
  const {
    id,
    version,
    bookId,
    lessonId,
    skill,
    prompt,
    type,
    difficulty,
    points,
    items,
    options,
    labels,
  } = q;
  return {
    id,
    version,
    bookId,
    lessonId,
    skill,
    prompt,
    type,
    difficulty,
    points,
    items,
    options,
    labels,
    fields: Array.isArray(q.answer) ? q.answer.length : 1,
  };
}
