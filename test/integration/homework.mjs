import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { familyServer } from './family-server.mjs';
const { login, user, call, close } = await familyServer('/api/edu/family');
const date = '2026-12-25';
const jpeg = Buffer.concat([
  Buffer.from([255, 216, 255, 224]),
  Buffer.alloc(87000),
  Buffer.from([255, 217]),
]);
const file = {
  name: '作业.pdf',
  sha256: 'a'.repeat(64),
  preview: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
};
const task = {
  id: 'math-1',
  subject: '数学',
  title: '练习卷',
  detail: '第 2 单元',
  optional: false,
  requiresSubmit: false,
  file,
};
const writing = {
  id: 'cn',
  subject: '语文',
  title: '写祝福语',
  detail: '另纸写',
  optional: false,
  requiresSubmit: true,
};
const draft = {
  title: '周末作业',
  tasks: [
    task,
    writing,
    { ...writing, id: 'card', title: '做卡片', optional: true, requiresSubmit: false },
  ],
  reminders: [{ id: 'bag', text: '准备文件夹' }],
  source: '家长核对用摘要',
};
const hw = '/homework';
const macPath = hw + '/mac';
try {
  const account = await user();
  const { request: parent } = account;
  const { request: foreign } = await user();
  const { client, request: kid } = await login(account.credentials);
  const pin = '183045';
  for (const request of [parent, foreign])
    await request('/membership', { action: 'create', name: '家庭', pin });
  const { id: childId } = await parent('/children', { name: '孩子' });
  const other = await parent('/children', { name: '第二位孩子' });
  await kid('/membership', { action: 'learn', child: childId });
  const path = hw + '/' + childId;
  const pair = { action: 'pair', childId, name: '家里的 Mac' };
  const devicePath = hw + '/device';
  await foreign(path, null, 403);
  await kid(hw + '/' + other.id, null, 403);
  await kid(devicePath, pair, 403);
  await foreign(devicePath, pair, 403);
  await parent(macPath + '/claim', {}, 401);
  assert((await client.rpc('edu_homework_claim', { p_hash: '1'.repeat(64) })).error);
  assert(
    (
      await client.rpc('edu_homework_get', {
        p_user: randomUUID(),
        p_sid: randomUUID(),
        p_family: randomUUID(),
        p_child: childId,
        p_learning: false,
        p_hash: null,
        p_date: null,
        p_before: null,
      })
    ).error,
  );
  const { token } = await parent(devicePath, pair);
  assert.match(token, /^hw_[a-f0-9]{64}$/);
  const mac = call(token);
  await mac(path, null, 401);
  await mac(macPath + '/draft', { date, draft: { ...draft, tasks: [task, task] } }, 400);
  await mac(
    macPath + '/draft',
    {
      date,
      draft: { ...draft, tasks: [{ ...task, file: { ...file, preview: 'data:image/png;base64,xx' } }] },
    },
    400,
  );
  const first = await mac(macPath + '/draft', { date, draft });
  assert.equal(first.revision, 1);
  assert.deepEqual(await mac(macPath + '/draft', { date, draft }), first);
  await mac(macPath + '/draft', { date, draft: { ...draft, title: '覆盖其他人的编辑' } }, 409);
  const initial = await parent(path);
  assert.deepEqual(initial.boards[0].draft, draft);
  assert.equal(initial.device.name, pair.name);
  assert(!JSON.stringify(initial).includes(token));
  assert.deepEqual(await kid(path), { mode: 'child', childId, boards: [], nextBefore: null });
  let revision = first.revision;
  const change = async (request, command, expected = 201) => {
    const response = await request(hw, { childId, date, revision, ...command }, expected);
    if (expected === 201) revision = response.revision;
    return response;
  };
  await change(kid, { action: 'publish' }, 403);
  await change(parent, { action: 'publish' });
  assert.deepEqual(await mac(macPath + '/draft/' + date), { childId, revision, draft });
  const visible = await kid(path);
  assert.equal(visible.boards[0].tasks.length, 3);
  assert.deepEqual(visible.boards[0].tasks[0].file, { name: file.name });
  for (const field of [
    'device',
    'draft',
    'source',
    'reminders',
    'sha256',
    'preview',
    'submitted',
    'recheck',
    'jobId',
    'deviceId',
  ]) {
    assert(!JSON.stringify(visible).includes('"' + field + '"'), field);
  }
  const check = { action: 'check', id: writing.id, done: true };
  await change(parent, check, 403);
  await change(kid, { ...check, id: 'card' });
  await change(kid, check);
  await change(kid, { action: 'receipt', id: 'cn', done: true }, 403);
  await change(parent, { action: 'receipt', id: 'cn', done: true });
  await change(parent, { action: 'reminder', id: 'bag', done: true });
  await change(kid, { action: 'reminder', id: 'bag', done: false }, 403);
  const next = {
    ...draft,
    tasks: draft.tasks.map((t) => (t.id === 'cn' ? { ...t, detail: '写好后读给家人听' } : t)),
  };
  await change(parent, { action: 'draft', draft: next });
  const old = await kid(path);
  assert.equal(old.boards[0].tasks[1].detail, writing.detail);
  await change(parent, { action: 'publish', revision: 1 }, 409);
  const updated = await change(parent, { action: 'publish' });
  assert(
    updated.tasks[1].done &&
      updated.tasks[1].needsReview &&
      updated.tasks[1].submitted &&
      updated.tasks[1].recheck,
  );
  assert(updated.reminders[0].done && updated.tasks[2].done && !updated.tasks[2].needsReview);
  await change(parent, { action: 'receipt', id: 'cn', done: true }, 409);
  await change(kid, check);
  await change(kid, { ...check, done: false });
  await change(kid, check);
  const reviewed = await change(parent, { action: 'receipt', id: 'cn', done: true });
  assert(!reviewed.tasks[1].recheck && !reviewed.tasks[1].needsReview);
  const request = { action: 'request', id: task.id };
  const approve = { action: 'approve', id: task.id };
  await change(kid, request);
  await change(kid, approve, 403);
  assert.deepEqual(await mac(macPath + '/claim', {}), { job: null });
  await change(parent, { ...approve, action: 'reject' });
  await change(kid, request);
  await change(kid, { ...request, action: 'cancel' });
  await change(kid, request);
  const simultaneous = await Promise.all(
    [parent, parent].map((actor) => actor(hw, { childId, date, revision, ...approve }, null)),
  );
  assert.deepEqual(simultaneous.map((r) => r.code).sort(), [201, 409]);
  const claims = await Promise.all([mac, mac].map((actor) => actor(macPath + '/claim', {})));
  const jobs = claims.map((c) => c.job).filter(Boolean);
  assert.equal(jobs.length, 1);
  const job = jobs[0];
  assert.deepEqual(job, { id: job.id, sha256: file.sha256, name: file.name });
  assert.deepEqual(await mac(macPath + '/claim', {}), { job: null });
  const claimed = (await parent(path)).boards[0];
  assert.equal(claimed.tasks[0].print, 'claimed');
  revision = claimed.revision;
  await change(parent, { ...approve, action: 'retry' }, 409);
  const result = { id: job.id, status: 'unknown' };
  await mac(macPath + '/result', result);
  await mac(macPath + '/result', result);
  await mac(macPath + '/result', { ...result, status: 'printed' }, 409);
  assert.deepEqual(await mac(macPath + '/claim', {}), { job: null });
  const unresolved = (await parent(path)).boards[0];
  assert.equal(unresolved.tasks[0].print, 'unknown');
  revision = unresolved.revision;
  await change(parent, { action: 'draft', draft: { ...next, tasks: [writing] } });
  await change(parent, { action: 'publish' }, 409);
  await change(parent, { action: 'discard' });
  await change(parent, { ...approve, action: 'retry' });
  assert.deepEqual(await mac(macPath + '/claim', {}), { job: null });
  await change(parent, approve);
  const replacement = call((await parent(devicePath, pair)).token);
  await mac(macPath + '/claim', {}, 401);
  await mac(macPath + '/draft/' + date, null, 401);
  assert.deepEqual(await replacement(macPath + '/claim', {}), { job: null });
  const waiting = (await parent(path)).boards[0];
  assert.equal(waiting.tasks[0].print, 'waiting');
  revision = waiting.revision;
  await change(parent, approve);
  const { job: retry } = await replacement(macPath + '/claim', {});
  assert.notEqual(retry.id, job.id);
  await replacement(macPath + '/result', { id: retry.id, status: 'printed' });
  assert.equal((await kid(path)).boards[0].tasks[0].print, 'printed');
  await parent(devicePath, { childId, action: 'revoke' });
  await replacement(macPath + '/claim', {}, 401);
  assert.equal((await parent(path)).device, null);
  await parent(hw, { date: '2026-12-24', childId, revision: 0, action: 'draft', draft });
  assert.equal((await parent(path + '?before=' + date)).boards[0].date, '2026-12-24');
  assert.equal((await kid(path + '?before=' + date)).boards.length, 0);
  await client.auth.signOut({ scope: 'local' });
  await kid(path, null, 403);
  console.log(
    'Homework HTTP verified: isolated child, protected drafts, revisions, approval, single claim, manual recovery, rotation, logout.',
  );
} finally {
  await close();
}
