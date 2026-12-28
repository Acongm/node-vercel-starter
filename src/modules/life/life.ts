import { z } from 'zod';

const childId = z.uuid();
const date = z.iso.date().refine((day) => day.slice(0, 4) !== '0000');
const version = { childId, id: z.uuid(), revision: z.int().positive() };
const operation = z.enum(['homepod-connect', 'restore']);

export const lifeChange = z.discriminatedUnion('action', [
  z.strictObject({
    childId,
    id: z.uuid(),
    action: z.literal('add'),
    date,
    text: z.string().trim().min(1).max(300),
    category: z.enum(['采购', '家务', '携带', '学校', '其他']),
    repeat: z.enum(['once', 'daily', 'weekly']),
    assigned: z.boolean(),
  }),
  z.strictObject({ ...version, action: z.literal('check'), mode: z.enum(['parent', 'child']), done: z.boolean() }),
  z.strictObject({ ...version, action: z.literal('archive') }),
  z.strictObject({ childId, action: z.literal('command'), operation, id: z.uuid(), deviceVersion: z.uuid() }),
]);

const result = z.strictObject({ id: z.uuid(), ok: z.boolean().nullable() });
const report = z.strictObject({
  childId,
  date,
  allowActions: z.boolean(),
  activeMinutes: z.int().min(0).max(1440).nullable(),
  switches: z.int().min(0).max(1000000).nullable(),
  homepod: z.enum(['connected', 'disconnected', 'unknown']),
  display: z.enum(['on', 'off', 'unknown']),
  result: result.optional(),
});
export const reportInput = z.union([report, z.strictObject({ childId, result })]);

export type LifeChange = z.output<typeof lifeChange>;
export type MacReport = z.output<typeof reportInput>;
type Action = z.output<typeof operation>;
type LifeItem = Omit<Extract<LifeChange, { action: 'add' }>, 'action' | 'childId'> & {
  revision: number;
  done: boolean;
};
export type LifeOverview = {
  mode: 'parent' | 'child';
  childId: string;
  items: LifeItem[];
  deviceVersion?: string | null;
  reports?: (Omit<z.output<typeof report>, 'result' | 'childId'> & { receivedAt: string })[];
  commands?: {
    id: string;
    action: Action;
    createdAt: string;
    status: 'queued' | 'claimed' | 'succeeded' | 'failed' | 'unknown' | 'expired';
  }[];
};
export type MacReply = { command: { id: string; action: Action } | null };
