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
  const pair = { action: 'pair', childId, name: '家里的 Mac', deviceVersion: null };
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
  const { token, deviceVersion } = await parent(devicePath, pair);
  assert.ok(deviceVersion);
  await parent(devicePath, pair, 409);
  await parent(devicePath, { ...pair, deviceVersion: undefined }, 400);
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
  assert.equal(initial.device.version, deviceVersion);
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
  const approve = { action: 'approve', id: task.id, deviceVersion };
  await change(kid, request);
  await change(kid, approve, 403);
  assert.deepEqual(await mac(macPath + '/claim', {}), { job: null });
  await change(parent, { ...request, action: 'reject' });
  await change(kid, request);
  await change(parent, { ...request, action: 'cancel', mode: 'child' }, 403);
  await change(kid, { ...request, action: 'cancel', mode: 'parent', deviceVersion }, 403);
  await change(kid, { ...request, action: 'cancel', mode: 'child' });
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
  await change(parent, { ...request, action: 'retry' }, 409);
  const validate = () => mac(macPath + '/validate', { id: job.id }, null);
  const validations = await Promise.all([validate(), validate()]);
  assert.deepEqual(validations.map((r) => r.code).sort(), [201,409]);
  assert.deepEqual(validations.find((r) => r.code === 201).data, { ok: true });
  const afterValidation = (await parent(path)).boards[0];
  assert.equal(afterValidation.revision, claimed.revision + 1);
  assert.ok(!JSON.stringify(afterValidation).includes('validatedAt'));
  revision = afterValidation.revision;
  await change(parent, { action: 'draft', draft: next });
  await change(parent, { action: 'publish' });
  assert.equal((await validate()).code, 409);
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
  await change(parent, { ...request, action: 'retry' });
  assert.deepEqual(await mac(macPath + '/claim', {}), { job: null });
  await change(parent, approve);
  const rotated = await parent(devicePath, { ...pair, deviceVersion });
  const replacement = call(rotated.token);
  assert.notEqual(rotated.deviceVersion, deviceVersion);
  await parent(devicePath, { action: 'revoke', childId, deviceVersion }, 409);
  await parent(devicePath, { ...pair, deviceVersion }, 409);
  await change(parent, approve, 409);
  await change(parent, { action: 'cancel', mode: 'parent', id: task.id, deviceVersion }, 409);
  await mac(macPath + '/claim', {}, 401);
  await mac(macPath + '/draft/' + date, null, 401);
  assert.deepEqual(await replacement(macPath + '/claim', {}), { job: null });
  const waiting = (await parent(path)).boards[0];
  assert.equal(waiting.tasks[0].print, 'waiting');
  revision = waiting.revision;
  await change(parent, { ...approve, deviceVersion: rotated.deviceVersion });
  const { job: retry } = await replacement(macPath + '/claim', {});
  assert.notEqual(retry.id, job.id);
  await replacement(macPath + '/validate', { id: retry.id });
  await replacement(macPath + '/result', { id: retry.id, status: 'printed' });
  await replacement(macPath + '/validate', { id: retry.id }, 409);
  assert.equal((await kid(path)).boards[0].tasks[0].print, 'printed');
  await parent(devicePath, { childId, action: 'revoke', deviceVersion: rotated.deviceVersion });
  await replacement(macPath + '/claim', {}, 401);
  assert.equal((await parent(path)).device, null);
  await parent(hw, { date: '2026-12-24', childId, revision: 0, action: 'draft', draft });
  assert.equal((await parent(path + '?before=' + date)).boards[0].date, '2026-12-24');
  assert.equal((await kid(path + '?before=' + date)).boards.length, 0);
  // 只保存发布内容，不把旧进度和打印状态写进新草稿。
  const historyPath = path + '/history/' + date;
  await kid(historyPath, null, 403);
  await foreign(historyPath, null, 403);
  const history = await parent(historyPath);
  assert.equal(history.childId, childId);
  assert.equal(history.date, date);
  assert.deepEqual(history.versions.map((v) => v.draft), [next, next, draft]);
  assert.equal(history.nextBefore, null);
  assert(history.versions.every((v) => Date.parse(v.publishedAt) > 0));
  const [, latestVersion, firstVersion] = history.versions;
  assert.deepEqual((await parent(historyPath + '?before=' + latestVersion.revision)).versions, [firstVersion]);
  for (const cursor of ['0', '-1', '2.5', '1&before=2', '2147483648'])
    await parent(historyPath + '?before=' + cursor, null, 400);
  revision = (await parent(path)).boards[0].revision;
  const restore = { action: 'restore', version: firstVersion.revision };
  await change(kid, restore, 403);
  await change(parent, { ...restore, revision: 1 }, 409);
  await change(parent, { ...restore, version: 2147483646 }, 404);
  const restored = await change(parent, restore);
  assert.deepEqual(restored.draft, draft);
  assert.equal(restored.tasks[1].detail, next.tasks[1].detail);
  await change(parent, { ...restore, version: latestVersion.revision }, 409);
  assert.deepEqual((await parent(path)).boards[0].draft, draft);
  assert.equal((await kid(path)).boards[0].tasks[1].detail, next.tasks[1].detail);
  const republished = await change(parent, { action: 'publish' });
  assert.equal(republished.tasks[0].print, 'printed');
  assert(republished.tasks[1].done && republished.tasks[1].needsReview && republished.tasks[1].recheck);
  const noSubmit = { ...draft, tasks: [task, { ...writing, requiresSubmit: false }] };
  await change(parent, { action: 'draft', draft: noSubmit });
  await change(parent, { action: 'publish' });
  await change(kid, check);
  await change(kid, { ...check, done: false });
  assert.equal((await parent(path)).boards[0].tasks[1].recheck, false);
  // 保留 20 个发布版本，分页不重叠，不能再恢复已过期版本。
  for (let index = 1; index <= 20; index++) {
    await change(parent, { action: 'draft', draft: { ...noSubmit, title: '第 ' + index + ' 版' } });
    await change(parent, { action: 'publish' });
  }
  const recent = await parent(historyPath);
  assert.equal(recent.versions.length, 10);
  const earlier = await parent(historyPath + '?before=' + recent.nextBefore);
  assert.equal(earlier.nextBefore, null);
  assert.deepEqual([...recent.versions,...earlier.versions].map((v) => v.draft.title),
    Array.from({ length: 20 }, (_, index) => '第 ' + (20 - index) + ' 版'));
  await change(parent, restore, 404);
  // 家长的附件页受字节上限约束，同样的日期范围在孩子列表里只需按文件名展示。
  const heavy = {
    ...draft,
    tasks: Array.from({length:4}, (_, i) => ({ ...task, id: 'sheet-' + i })),
  };
  const dates = Array.from({length:7}, (_, i) => '2026-12-' + (18-i));
  for (const day of dates) {
    const base = { date: day, childId };
    const row = await parent(hw, { ...base, revision: 0, action: 'draft', draft: heavy });
    const published = await parent(hw, { ...base, revision: row.revision, action: 'publish' });
    await parent(hw, { ...base, revision: published.revision, action: 'draft', draft: heavy });
  }
  const start = path + '?before=2026-12-20';
  const page = await parent(start);
  assert.ok(page.boards.length > 0 && page.boards.length < dates.length);
  assert.equal(page.nextBefore,page.boards.at(-1).date);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 3*1024*1024);
  const seen = page.boards.map((b)=>b.date);
  let cursor = page.nextBefore;
  while (cursor) {
    const remaining = await parent(path + '?before=' + cursor);
    assert.ok(!remaining.nextBefore || remaining.nextBefore < cursor);
    assert.ok(Buffer.byteLength(JSON.stringify(remaining)) < 3*1024*1024);
    seen.push(...remaining.boards.map((b)=>b.date));
    cursor = remaining.nextBefore;
  }
  assert.deepEqual(seen, dates);
  const slim = await kid(start);
  assert.equal(slim.nextBefore,null);
  assert.deepEqual(slim.boards.map((b)=>b.date),dates);
  assert.ok(Buffer.byteLength(JSON.stringify(slim)) < 12000);
  const heavyDate = dates[0];
  let current = page.boards[0];
  for(let i=0;i<8;i++) {
    if (!current.draft) current = await parent(hw, {
      childId,date:heavyDate,revision:current.revision,action:'draft',draft:heavy,
    });
    current = await parent(hw, { childId,date:heavyDate,revision:current.revision,action:'publish' });
  }
  const largeHistory = await parent(path + '/history/' + heavyDate);
  assert.ok(largeHistory.nextBefore && largeHistory.versions.length < 9);
  assert.ok(Buffer.byteLength(JSON.stringify(largeHistory)) < 3*1024*1024);
  const oldVersions = await parent(path + '/history/' + heavyDate + '?before=' + largeHistory.nextBefore);
  assert.equal(largeHistory.versions.length + oldVersions.versions.length,9);
  assert.equal(oldVersions.nextBefore,null);
  await client.auth.signOut({ scope: 'local' });
  await kid(path, null, 403);
  console.log(
    'Homework HTTP verified: isolated child, protected drafts, revisions, approval, single claim, manual recovery, rotation, logout.',
  );
} finally {
  await close();
}
