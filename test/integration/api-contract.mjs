import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

// Use the real Vercel handler, ephemeral credentials, and the in-memory provider.
const password = randomUUID();
process.env = {
  AUTH_ADMIN_USERNAME: 'openapi-test',
  AUTH_ADMIN_PASSWORD: password,
  AUTH_MODE: 'jwt',
  AUTH_JWT_SECRET: randomBytes(32).toString('hex'),
  AI_PROVIDER: 'mock',
  DATA_MODE: 'memory',
  FILE_MODE: 'memory',
};
const { createVercelHandler } = await import('../../dist/src/vercel.js');
const doc = JSON.parse(await readFile(new URL('../../contracts/openapi.json', import.meta.url)));
const entries = Object.entries(doc.paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({
    key: method.toUpperCase() + ' ' + path, operation,
  })));
const catalog = new Map(entries.map(({ key, operation }) => [key, operation]));
assert.equal(catalog.size, 121);
assert.equal(catalog.get('GET /api/edu/family/default-pack')?.['x-guard'], 'SupabaseAuthGuard');
assert.equal(entries.filter(({ operation }) => operation['x-guard'] === 'HomeworkDeviceGuard').length, 6);
assert.equal(new Set(entries.map(({ operation }) => operation.operationId)).size, catalog.size);
assert.equal(entries.filter(({ operation }) => operation['x-guard'] === 'AdminAccessGuard').length, 28);
assert.equal(entries.filter(({ operation }) => operation.responses[201]?.content?.['text/event-stream']).length, 3);
const { schemas } = doc.components;
assert.deepEqual(schemas.CreateChatMessageDto.required, ['content']);
assert.equal(schemas.CreateChatMessageDto.properties.maxTokens.maximum, 8192);
assert.equal(schemas.CreateChatMessageDto.properties.runId.format, 'uuid');
assert.deepEqual(schemas.SummaryDto.required, ['content']);
assert(schemas.ChatStreamEvent.anyOf.some(({ properties }) => properties.type.const === 'user-persisted'));
assert(schemas.ChatStreamEvent.anyOf.some(({ properties }) => properties.type.const === 'persisted'));

const server = createServer(await createVercelHandler());
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
try {
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const [old, target] of [
    ['/', '/'], ['/fe', '/'], ['/fe/users', '/users'],
    ['/fe/data?table=comments&access_token=private', '/data?table=comments'],
    ['/fe/data/comments', '/data?table=comments'], ['/fe//evil.example', '/'],
  ]) {
    const result = await fetch(base + old, { redirect: 'manual' });
    assert.equal(result.status, 307);
    assert.equal(result.headers.get('location'), 'https://admin.acongm.com' + target);
    assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
  }
  assert.equal((await fetch(base + '/feedback', {redirect: 'manual'})).status, 404);
  assert.equal((await fetch(base + '/fe/users', {method:'POST', redirect:'manual'})).status, 404);
  const post = (path, body, headers = {}) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const login = await post('/api/auth/login', { username: process.env.AUTH_ADMIN_USERNAME, password });
  assert.equal(login.status, 201);
  const { accessToken } = await login.json();
  const permissionUrl = base + '/api/auth/capabilities';
  assert.equal((await fetch(permissionUrl)).status, 401);
  const permissions = await fetch(permissionUrl, { headers: { authorization: 'Bearer ' + accessToken } });
  assert.equal(permissions.status, 200);
  assert.deepEqual(await permissions.json(), { admin: true, eduEditor: false, eduReviewer: false });
  for (const [key, operation] of catalog) {
    if (!/ \/api\/(notes|edu|life)(\/|$)/.test(key)) continue;
    const mac = key.includes('/homework/mac/') || key === 'POST /api/life/mac';
    assert.equal(operation['x-guard'], mac ? 'HomeworkDeviceGuard' : 'SupabaseAuthGuard', key);
    if (mac) assert.deepEqual(operation.security, [{ homeworkDevice: [] }], key);
    const [method, path] = key.split(' ');
    const denial = await fetch(base + path.replace(/\{\w+\}/g, randomUUID()), { method });
    assert.equal(denial.status, 401, key);
    assert.equal(denial.headers.get('cache-control'), 'private, no-store', key);
  }
  const routes = base + '/api/admin/routes';
  assert.equal((await fetch(routes)).status, 401);
  const response = await fetch(routes, { headers: { authorization: 'Bearer ' + accessToken } });
  assert.equal(response.status, 200);
  const { items } = await response.json();
  const keys = items.map((item) => item.method + ' ' + item.path.replace(/:(\w+)/g, '{$1}'));
  assert.deepEqual(keys.sort(), [...catalog.keys()].sort());
  for (const item of items) {
    const key = item.method + ' ' + item.path.replace(/:(\w+)/g, '{$1}');
    const operation = catalog.get(key);
    assert.equal(operation.tags[0], item.group);
    assert.equal(operation['x-group-label'], item.groupLabel);
  }

  const chat = await fetch(base + '/api/chats');
  assert.equal(chat.status, 401);
  const error = await chat.json();
  for (const field of schemas.HttpError.required) assert(Object.hasOwn(error, field), field);
  const headers = { 'x-call-source': 'portal:doc-summary', 'x-client-id': randomUUID() };
  const path = '/api/ai/summary';
  assert.equal((await post(path, { content: 'test' })).status, 401);
  assert.equal((await post(path, { content: 'test' }, { ...headers, 'x-call-source': 'invalid' })).status, 403);
  assert.equal((await post(path, { path: '/test' }, headers)).status, 400);
  const summary = await post(path, { path: '/test', title: 'Test', content: 'API contract' }, headers);
  assert.equal(summary.status, 201);
  const data = await summary.json();
  const schema = catalog.get('POST ' + path).responses[201].content['application/json'].schema;
  for (const field of schema.required) assert(Object.hasOwn(data, field), field);
  assert.equal(data.source, schema.properties.source.const);
  assert.match(data.summary, /^Mock .*API contract/);
  console.log('Verified Nest HTTP route inventory, guards, error envelope and summary contract.');
} finally {
  server.close();
}
