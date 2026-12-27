// Local isolated Supabase only. Exercise Nest's real auth guard, HTTP serialization and RLS.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
const require = createRequire(import.meta.url);
const { NestFactory } = require('@nestjs/core');
const { Module } = require('@nestjs/common');
const { AppConfigModule } = require('../../src/config/app-config.module');
const { NotesModule } = require('../../src/modules/notes/notes.module');
const { configureApp } = require('../../src/runtime/configure-app');
const { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env;
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(SUPABASE_URL).hostname));
const auth = { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false };
const account = async (anonymous = false) => {
  const client = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, { auth });
  const email = 'notes-' + randomUUID() + '@example.test';
  const response = anonymous
    ? await client.auth.signInAnonymously()
    : await client.auth.signUp({ email, password: randomUUID() + 'Aa!' });
  assert.ifError(response.error);
  return { email, client, token: response.data.session.access_token, id: response.data.user.id };
};
const [alice, bob, eve] = await Promise.all([account(), account(), account(true)]);
class TestModule {}
Module({ imports: [AppConfigModule, NotesModule] })(TestModule);
const app = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
configureApp(app);
await app.listen(0, '127.0.0.1');
const origin = await app.getUrl();
const call = async (actor, path, method = 'GET', input, status = method === 'POST' ? 201 : 200) => {
  const multipart = input instanceof FormData;
  const response = await fetch(origin + '/api/' + path, {
    method,
    headers: {
      ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}),
      ...(!multipart && input ? { 'content-type': 'application/json' } : {}),
    },
    body: multipart ? input : JSON.stringify(input),
  });
  const payload = await response.json();
  assert.equal(response.status, status, method + ' ' + path + ': ' + JSON.stringify(payload));
  if (status < 300 && path.startsWith('notes/'))
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  return payload;
};
try {
  await call(null, 'notes/home', 'GET', null || undefined, 401);
  await call(eve, 'notes/home', 'GET', undefined, 403);
  const { id: space } = await call(alice, 'notes/spaces', 'POST', { name: '测试', kind: 'team' });
  const personal = await call(alice, 'notes/spaces', 'POST', { name: '个人', kind: 'personal' });
  assert.deepEqual(await call(alice, 'notes/spaces', 'POST', { name: '个人', kind: 'personal' }), personal);
  const input = { email: bob.email, role: 'viewer' };
  await call(alice, 'notes/spaces/' + personal.id + '/members', 'POST', input, 403);
  const invitation = await call(alice, 'notes/spaces/' + space + '/members', 'POST', input);
  assert.equal((await call(bob, 'notes/home')).members[0].id, invitation.id);
  const id = randomUUID();
  const doc = 'notes/documents/' + id;
  const listing = 'notes/spaces/' + space + '/documents';
  const write = listing + '/' + id;
  const first = {
    requestId: randomUUID(),
    title: '文件',
    kind: 'note',
    state: 'open',
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '隐私' }] }] },
  };
  const initial = await call(alice, write, 'PUT', first);
  assert.deepEqual(await call(alice, write, 'PUT', first), initial);
  await call(bob, doc, 'GET', undefined, 404);
  await call(bob, 'notes/members/' + invitation.id + '/accept', 'POST');
  assert.deepEqual((await call(bob, doc)).body, first.body);
  assert.equal((await call(bob, listing + '?search=' + encodeURIComponent('隐私'))).rows.length, 1);
  await call(bob, write, 'PUT', first, 403);
  const favorite = doc + '/preference';
  await call(bob, favorite, 'PUT', { favorite: true });
  assert.equal((await call(bob, favorite, 'PUT', {})).favorite, true);
  assert.equal((await call(alice, listing)).preferences.length, 0);
  await call(alice, 'notes/members/' + invitation.id, 'PATCH', { role: 'editor' });
  const edit = (title) => ({ ...first, title, expected: initial.revision, requestId: randomUUID() });
  const edits = await Promise.all([
    call(alice, write, 'PUT', edit('新版')),
    call(bob, write, 'PUT', edit('并发版')),
  ]);
  assert.equal(edits.filter((item) => item.conflict).length, 1);
  assert.equal((await call(alice, doc + '/versions')).length, 3);
  assert.equal((await call(alice, doc)).revision, edits.find((item) => !item.conflict).saved);
  const childId = randomUUID();
  await call(alice, listing + '/' + childId, 'PUT', { ...first, requestId: randomUUID(), parent: id });
  await call(alice, write, 'PUT', { ...edit('循环'), expected: edits[0].revision, parent: childId }, 400);
  const files = 'notes/spaces/' + space + '/images';
  const upload = new FormData();
  upload.set('file', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' }), 'test.png');
  const image = await call(alice, files, 'POST', upload);
  assert.equal((await call(bob, files + '/' + image.id)).mediaType, 'image/png');
  await call(alice, 'notes/members/' + invitation.id, 'DELETE');
  await call(bob, files + '/' + image.id, 'GET', undefined, 404);
  await call(bob, doc, 'GET', undefined, 404);
  await call(bob, write, 'PUT', edit('拒绝'), 403);
  assert.equal((await bob.client.from('note_versions').select('id').eq('note_id', id)).data.length, 0);
  assert.equal((await bob.client.from('note_images').select('id').eq('space_id', space)).data.length, 0);
  assert.ok((await bob.client.rpc('note_stats')).error);
  await call(bob, 'admin/notes/stats', 'GET', undefined, 403);
  if (SUPABASE_SERVICE_ROLE_KEY) {
    const service = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth });
    const { data, error } = await service.rpc('note_stats');
    assert.ifError(error);
    assert.ok(data.documents >= 2 && data.storageBytes > 0);
  }
  console.log('Notes Nest HTTP and Supabase RLS passed');
} finally {
  await app.close();
}
