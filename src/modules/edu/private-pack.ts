import { ServiceUnavailableException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

export const privatePackBucket = 'edu-private-packs';
const MiB = 1024 * 1024;
const manifestSchema = z.object({
  edition: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().positive().max(512 * MiB),
  parts: z.array(z.number().int().positive().max(16 * MiB)).min(1).max(32),
}).strict().refine((pack) => pack.parts.reduce((sum, size) => sum + size, 0) === pack.size);
export type PrivatePack = {
  edition: string;
  size: number;
  parts: { size: number; url: string }[];
};
const unavailable = () => new ServiceUnavailableException('私有学习包暂时不可用');
const missing = (error: unknown) => {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: number | string; statusCode?: number | string };
  return String(e.status) === '404' || String(e.statusCode) === '404';
};
const partPath = (owner: string, edition: string, i: number) =>
  `${owner}/${edition}/part-${String(i).padStart(3, '0')}`;

// Only a server-side admin can provision default.json and its immutable parts.
// The authenticated controller computes owners from the actual request identity.
// No storage paths, owner IDs or signing parameters are supplied by the browser.
export async function privatePackFor(db: SupabaseClient, owners: string[]): Promise<PrivatePack | null> {
  const bucket = await db.storage.getBucket(privatePackBucket);
  if (bucket.error) {
    if (missing(bucket.error)) return null;
    throw unavailable();
  }
  if (!bucket.data || bucket.data.public !== false) throw unavailable();
  const storage = db.storage.from(privatePackBucket);
  for (const owner of new Set(owners)) {
    if (!z.uuid().safeParse(owner).success) throw unavailable();
    const { data, error } = await storage.download(`${owner}/default.json`);
    if (error) {
      if (missing(error)) continue;
      throw unavailable();
    }
    if (!data || data.size > 8192) throw unavailable();
    let manifest: z.infer<typeof manifestSchema>;
    try { manifest = manifestSchema.parse(JSON.parse(await data.text())); }
    catch { throw unavailable(); }
    const paths = manifest.parts.map((_, index) => partPath(owner, manifest.edition, index));
    const signed = await storage.createSignedUrls(paths, 900);
    if (signed.error || !signed.data || signed.data.length !== paths.length) throw unavailable();
    const urls = new Map(signed.data.map((item) => [item.path, item.signedUrl]));
    const parts = paths.map((path, index) => ({ size: manifest.parts[index], url: urls.get(path) || '' }));
    if (parts.some((part) => !part.url.startsWith('https://'))) throw unavailable();
    return { edition: manifest.edition, size: manifest.size, parts };
  }
  return null;
}
