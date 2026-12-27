// Real Nest HTTP, GoTrue sessions and PostgREST. Refuse to create accounts outside the local stack.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createClient } from '@supabase/supabase-js';
const require = createRequire(import.meta.url);
require('ts-node/register/transpile-only');
const { NestFactory } = require('@nestjs/core');
const { Module } = require('@nestjs/common');
const { AppConfigModule } = require('../../src/config/app-config.module');
const { LifeModule } = require('../../src/modules/life/life.module');
const { EduModule } = require('../../src/modules/edu/edu.module');
const { configureApp } = require('../../src/runtime/configure-app');
const {
  SUPABASE_URL: url,
  SUPABASE_PUBLISHABLE_KEY: key,
  SUPABASE_SERVICE_ROLE_KEY: secret,
} = process.env;
assert(
  ['localhost', '127.0.0.1'].includes(new URL(url).hostname) && key && secret,
  'Isolated Supabase required',
);
export async function familyServer(prefix) {
  class FamilyTestModule {}
  Module({ imports: [AppConfigModule, EduModule, LifeModule] })(FamilyTestModule);
  const app = await NestFactory.create(FamilyTestModule, { logger: false, abortOnError: false });
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl();
  const base = origin + prefix;
  const options = {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  };
  const admin = createClient(url, secret, options);
  const users = [];
  const call =
    (token, routePrefix = base) =>
    async (route, body, expected = body ? 201 : 200) => {
      const res = await fetch(routePrefix + route, {
        signal: AbortSignal.timeout(15000),
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json();
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      if (expected !== null) {
        assert.equal(res.status, expected, route + ' ' + res.status + ' ' + (data.message || ''));
        return data;
      }
      return { code: res.status, data };
    };
  async function login(credentials) {
    const client = createClient(url, key, options);
    const result = await client.auth.signInWithPassword(credentials);
    assert.ifError(result.error);
    return {
      client,
      request: call(result.data.session.access_token),
      family: call(result.data.session.access_token, origin + '/api/edu/family'),
    };
  }
  async function user() {
    const credentials = { email: 'test-' + randomUUID() + '@example.test', password: randomUUID() };
    const created = await admin.auth.admin.createUser({ ...credentials, email_confirm: true });
    assert.ifError(created.error);
    users.push(created.data.user.id);
    return { credentials, ...(await login(credentials)) };
  }

  const close = async () => {
    for (const id of users) await admin.auth.admin.deleteUser(id);
    await app.close();
  };
  return { origin, login, user, call, close };
}
