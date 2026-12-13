import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createVercelHandler } from '../../dist/src/vercel.js';

// Exercise the deployed handler without loading any workstation env file.
const username = 'local-admin';
const password = randomUUID();
process.env.AUTH_ADMIN_USERNAME = username;
process.env.AUTH_ADMIN_PASSWORD = password;
process.env.AUTH_MODE = 'jwt';
const mode = process.argv[2];
assert.ok(['missing', 'placeholder', 'configured'].includes(mode));
if (mode === 'missing') delete process.env.AUTH_JWT_SECRET;
if (mode === 'placeholder') process.env.AUTH_JWT_SECRET = 'change-me';
if (mode === 'configured') process.env.AUTH_JWT_SECRET = randomBytes(32).toString('hex');

const server = createServer(await createVercelHandler());
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const url = 'http://127.0.0.1:' + server.address().port + '/api/auth';
  const config = await (await fetch(url + '/mode')).json();
  const enabled = mode === 'configured';
  assert.equal(config.adminLoginConfigured, enabled);
  assert.equal(config.localLoginEnabled, enabled);
  const result = await fetch(url + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(result.status, enabled ? 201 : 401);
  if (enabled) {
    const { accessToken } = await result.json();
    const check = await fetch(url + '/roles/admin-check', {
      headers: { Authorization: 'Bearer ' + accessToken },
    });
    assert.equal(check.status, 200);
  }
  console.log('Verified isolated login configuration:', mode);
} finally {
  server.close();
}
