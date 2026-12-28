import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { familyServer } from './family-server.mjs';
const { login, user, call, close } = await familyServer('/api/life');
const now = Date.now();
const day = (delta = 0) => new Date(now + 86400000 * delta).toISOString().slice(0, 10);
try {
  const account = await user();
  const { request: parent, family } = account;
  const foreign = await user();
  const { request: kid, family: childFamily, client } = await login(account.credentials);
  const pin = '184270';
  for (const create of [family, foreign.family])
    await create('/membership', { action: 'create', name: '家庭', pin });
  const { id: childId } = await family('/children', { name: '孩子' });
  const sibling = await family('/children', { name: '第二位孩子' });
  await childFamily('/membership', { action: 'learn', child: childId });
  const path = '/' + childId;
  const item = {
    action: 'add',
    id: randomUUID(),
    childId,
    date: day(),
    text: '带文件夹',
    category: '携带',
    repeat: 'daily',
    assigned: true,
  };
  const extra = {
    ...item,
    id: randomUUID(),
    text: '家长领取资料',
    category: '家务',
    repeat: 'once',
    assigned: false,
  };
  const weekly = { ...item, id: randomUUID(), text: '清理书包', repeat: 'weekly' };
  const check = (t, revision = 1, done = true) => ({
    childId,
    id: t.id,
    revision,
    action: 'check',
    mode: 'child',
    done,
  });
  const archive = (t, revision = 1) => ({ childId, id: t.id, revision, action: 'archive' });
  assert.deepEqual((await parent(path)).items, []);
  await foreign.request(path, null, 403);
  await foreign.request('', item, 403);
  await kid('/' + sibling.id, null, 403);
  await kid('', item, 403);
  await parent('', item);
  await parent('', item, 409);
  await parent('', extra);
  const listed = await kid(path);
  assert.equal(listed.mode, 'child');
  assert.deepEqual(
    listed.items.map((t) => t.text),
    [item.text],
  );
  assert(!('reports' in listed) && !('commands' in listed));
  await kid('', check(extra), 403);
  await kid('', archive(item), 403);
  const parentCheck = (...args) => ({ ...check(...args), mode: 'parent' });
  await parent('', { ...parentCheck(item), childId: sibling.id }, 403);
  await parent('', check(item), 403);
  await kid('', parentCheck(item), 403);
  await parent('', { ...check(item), mode: undefined }, 400);
  const checked = await kid('', check(item));
  assert.equal(checked.items.length, 2);
  assert(checked.items.some((t) => t.done && t.revision === 2 && t.id === item.id));
  const next = checked.items.find((t) => !t.done);
  assert.equal(next.date, day(1));
  assert.notEqual(next.id, item.id);
  await parent('', parentCheck(item), 409);
  const undone = await kid('', check(item, 2, false));
  assert.equal(undone.items.length, 1);
  assert(!undone.items[0].done);
  assert.equal(undone.items[0].revision, 3);
  const resumed = await parent('', parentCheck(item, 3));
  const recurrence = resumed.items.find((t) => t.id === next.id);
  assert.equal(recurrence.revision, 3);
  await kid('', check(recurrence, 3));
  await parent('', parentCheck(item, 4, false), 409);
  assert((await parent(path)).items.find((t) => t.id === item.id).done);
  await parent('', weekly);
  const week = await parent('', parentCheck(weekly));
  assert(week.items.find((i) => i.date === day(7) && i.text === weekly.text && !i.done));
  await parent('', archive(extra));
  assert(!(await parent(path)).items.some((t) => t.id === extra.id));
  await parent('', parentCheck(extra), 403);
  const report = {
    childId,
    date: day(),
    activeMinutes: null,
    switches: 0,
    homepod: 'unknown',
    display: 'unknown',
    allowActions: false,
  };
  let deviceVersion = randomUUID();
  const command = (operation = 'homepod-connect') => ({
    deviceVersion,
    childId,
    action: 'command',
    operation,
    id: randomUUID(),
  });
  const cmd = command();
  await parent('', cmd, 409);
  await parent('', command('power-off'), 400);
  await kid('', cmd, 403);
  await foreign.request('', cmd, 403);
  await parent('/mac', report, 401);
  assert((await client.rpc('life_mac', { p_hash: '1'.repeat(64), p_report: report })).error);
  assert(
    (
      await client.rpc('life_home', {
        p_user: randomUUID(),
        p_sid: randomUUID(),
        p_family: randomUUID(),
        p_child: childId,
        p_learning: false,
        p_change: null,
      })
    ).error,
  );
  const pair = { childId, action: 'pair', name: '测试 Mac', deviceVersion: null };
  const pairing = await family('/homework/device', pair);
  const mac = call(pairing.token);
  deviceVersion = pairing.deviceVersion;
  cmd.deviceVersion = deviceVersion;
  assert.equal((await parent(path)).deviceVersion,deviceVersion);
  await mac(path, null, 401);
  await mac('/mac', { ...report, childId: sibling.id }, 403);
  await mac('/mac', { ...report, activeMinutes: 1441 }, 400);
  await mac('/mac', { ...report, date: day(3) }, 400);
  await mac('/mac', { ...report, events: ['不接受明细'] }, 400);
  assert.deepEqual(await mac('/mac', report), { command: null });
  await parent('', cmd, 409);
  const overview = await parent(path);
  assert.equal(overview.mode, 'parent');
  assert.equal(overview.reports.length, 1);
  assert.equal(overview.reports[0].activeMinutes, null);
  assert.equal(overview.reports[0].switches, 0);
  const online = {
    ...report,
    allowActions: true,
    activeMinutes: 15,
    display: 'on',
    homepod: 'disconnected',
  };
  await mac('/mac', online);
  const queued = await parent('', cmd);
  assert.equal(queued.commands[0].status, 'queued');
  assert.equal(queued.reports.length, 1);
  assert.equal(queued.reports[0].activeMinutes, 15);
  await parent('', command('restore'), 409);
  const polls = await Promise.all([mac('/mac', online), mac('/mac', online)]);
  assert.deepEqual(polls.map((p) => p.command).filter(Boolean), [{ id: cmd.id, action: cmd.operation }]);
  assert.equal((await parent(path)).commands[0].status, 'claimed');
  await mac('/mac', { ...online, result: { id: cmd.id, ok: true } });
  await mac('/mac', { ...online, result: { id: cmd.id, ok: false } });
  assert.equal((await parent(path)).commands[0].status, 'succeeded');
  await parent('', cmd, 409);
  for (const [ok, status] of [
    [false, 'failed'],
    [null, 'unknown'],
  ]) {
    const restore = command('restore');
    await parent('', restore);
    assert.deepEqual((await mac('/mac', online)).command, { id: restore.id, action: 'restore' });
    await mac('/mac', { ...online, result: { id: restore.id, ok } });
    const feedback = await parent(path);
    assert.equal(feedback.commands.find((c) => c.id === restore.id).status, status);
    assert((await mac('/mac', online)).command === null);
  }
  const expiring = command();
  await parent('', expiring);
  assert.deepEqual(await mac('/mac', report), { command: null });
  assert.equal((await parent(path)).commands.find((c) => c.id === expiring.id).status, 'expired');
  const child = await kid(path);
  assert(!('reports' in child) && !('commands' in child));
  assert(!child.items.some((t) => !t.assigned));
  const oldCommand = command();
  const replaced = await family('/homework/device', { ...pair, deviceVersion });
  const newMac = call(replaced.token);
  deviceVersion = replaced.deviceVersion;
  await mac('/mac', online, 401);
  const rotated = await parent(path);
  assert.deepEqual(rotated.commands, []);
  assert.deepEqual(rotated.reports, []);
  await newMac('/mac', online);
  await parent('',oldCommand,409);
  await parent('',{...command(),deviceVersion:undefined},400);
  const last = command();
  await parent('',last);
  assert.equal((await newMac('/mac',online)).command.id,last.id);
  assert.deepEqual(await newMac('/mac',{childId,result:{id:last.id,ok:true}}),{command:null});
  const confirmed = await parent(path);
  assert.equal(confirmed.commands[0].status,'succeeded');
  assert.equal(confirmed.reports[0].allowActions,false);
  assert.equal(confirmed.reports[0].activeMinutes,15);
  assert(!('deviceVersion' in await kid(path)));
  await parent('',command(),409);
  await family('/homework/device', { childId, action: 'revoke', deviceVersion });
  await newMac('/mac', online, 401);
  await parent('', command(), 409);
  console.log(
    'Life HTTP verified: isolated child/parent, recurrence, archive, aggregates, opt-in, atomic dispatch, command receipts and revocation.',
  );
} finally {
  await close();
}
