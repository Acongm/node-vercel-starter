import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';

const testProject = process.env.SUPABASE_TEST_PROJECT || 'node-vercel-starter-local';
assert.match(testProject, /^[a-z0-9_-]+$/);
const supabaseUrl = process.env.SUPABASE_URL;
const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
const apiUrl = process.env.NEST_API_URL || 'http://127.0.0.1:3100';
const peerUrl = process.env.NEST_PEER_API_URL || 'http://127.0.0.1:3101';
assert.notEqual(new URL(apiUrl).origin, new URL(peerUrl).origin);

assert.ok(supabaseUrl, 'SUPABASE_URL is required');
assert.ok(publishableKey, 'SUPABASE_PUBLISHABLE_KEY is required');

for (const url of [supabaseUrl, apiUrl, peerUrl]) {
  assert.ok(['localhost', '127.0.0.1'].includes(new URL(url).hostname), 'Local stack required');
}

const authOptions = {
  persistSession: false,
  autoRefreshToken: false,
  detectSessionInUrl: false,
};

const permanentClient = createClient(supabaseUrl, publishableKey, { auth: authOptions });
const anonymousClient = createClient(supabaseUrl, publishableKey, { auth: authOptions });

function failWith(error, context) {
  if (error) throw new Error(`${context}: ${error.message}`);
}

async function request(path, options = {}) {
  const { token, body, headers, baseUrl = apiUrl, ...init } = options;
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { response, body: parsed };
}

function expectStatus(result, expected, context) {
  assert.equal(
    result.response.status,
    expected,
    `${context}: expected ${expected}, got ${result.response.status}: ${JSON.stringify(
      result.body,
    )}`,
  );
}

const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const email = `nest-api-${suffix}@example.test`;
const password = 'Nest-Local-RLS-Only-123!';

console.log('Creating real Supabase principals for Nest HTTP integration...');

const { data: permanent, error: permanentError } = await permanentClient.auth.signUp({
  email,
  password,
});
failWith(permanentError, 'permanent user signUp');
assert.ok(permanent.session?.access_token);
assert.ok(permanent.user?.id);

const { data: anonymous, error: anonymousError } =
  await anonymousClient.auth.signInAnonymously();
failWith(anonymousError, 'anonymous user signInAnonymously');
assert.ok(anonymous.session?.access_token);
assert.ok(anonymous.user?.id);
assert.equal(anonymous.user.is_anonymous, true);

const userAId = permanent.user.id;
const userAToken = permanent.session.access_token;
const userBId = anonymous.user.id;
const userBToken = anonymous.session.access_token;

console.log('Verifying SupabaseAuthGuard at the HTTP boundary...');

let result = await request('/api/user/me');
expectStatus(result, 401, 'missing bearer token');

result = await request('/api/user/me?probe=l5-query-marker', {
  token: 'not-a-real-jwt', headers: { cookie: 'probe=l5-cookie-marker' },
});
expectStatus(result, 401, 'invalid bearer token');

result = await request('/api/user/me', { token: userAToken });
expectStatus(result, 200, 'permanent user /api/user/me');
assert.equal(result.body.id, userAId);
assert.equal(result.body.tier, 'user');
assert.equal(result.body.isAnonymous, false);
assert.equal(result.body.profile, null);

result = await request('/api/user/me', { token: userBToken });
expectStatus(result, 200, 'anonymous user /api/user/me');
assert.equal(result.body.id, userBId);
assert.equal(result.body.tier, 'anon');
assert.equal(result.body.isAnonymous, true);
assert.equal(result.body.profile, null);

for (const endpoint of ['/api/auth/session', '/api/user/info']) {
  result = await request(endpoint, { token: userAToken });
  expectStatus(result, 200, endpoint);
  assert.equal(result.body.userInfo.id, userAId);
  assert.equal(result.body.userInfo.isAnonymous, false);
  if (endpoint === '/api/auth/session') {
    assert.equal(result.body.authenticated, true);
    assert.equal(result.body.isAnonymous, false);
  }
}

console.log('Verifying request-scoped profile RLS through Nest...');
const oldPreferences = { theme: 'dark', chat: { defaultModel: 'deepseek-flash' } };

// PATCH /api/user/profile returns { profile, userInfo }, not a flat profiles row.
function expectProfilePatch(result, { id, displayName, preferences }) {
  assert.equal(result.body.profile?.id, id);
  assert.equal(result.body.profile?.display_name, displayName);
  if (preferences !== undefined) {
    assert.deepEqual(result.body.profile?.preferences, preferences);
  }
  assert.equal(result.body.userInfo?.id, id);
  assert.equal(result.body.userInfo?.displayName, displayName);
  assert.equal(Object.hasOwn(result.body, 'id'), false);
}

result = await request('/api/user/profile', {
  method: 'PATCH',
  token: userAToken,
  body: { displayName: 'Nest User A', preferences: oldPreferences },
});
expectStatus(result, 200, 'user A profile patch');
expectProfilePatch(result, {
  id: userAId,
  displayName: 'Nest User A',
  preferences: oldPreferences,
});

result = await request('/api/user/profile', {
  method: 'PATCH',
  token: userBToken,
  body: { displayName: 'Nest Anonymous B' },
});
expectStatus(result, 200, 'anonymous B profile patch');
expectProfilePatch(result, {
  id: userBId,
  displayName: 'Nest Anonymous B',
});

result = await request('/api/user/me', { token: userAToken });
expectStatus(result, 200, 'user A profile reload');
assert.equal(result.body.profile.display_name, 'Nest User A');

result = await request('/api/user/me', { token: userBToken });
expectStatus(result, 200, 'anonymous B profile reload');
assert.equal(result.body.profile.display_name, 'Nest Anonymous B');

// Two distinct service clients contend on the same UTC allowance.
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
assert.ok(serviceKey);
const workers = Array.from({ length: 2 }, () =>
  createClient(supabaseUrl, serviceKey, { auth: authOptions }),
);
const quota = { p_actor_hash: randomUUID().replaceAll('-', '').repeat(2), p_limit: 3 };
const forbidden = await permanentClient.rpc('consume_chat_quota', quota);
assert.equal(forbidden.error?.code, '42501');
const attempts = await Promise.all(
  Array.from({ length: 8 }, async (_, index) => {
    const { data, error } = await workers[index % workers.length].rpc(
      'consume_chat_quota',
      quota,
    );
    failWith(error, 'atomic quota');
    return data;
  }),
);
assert.deepEqual(attempts.filter((value) => value !== null).sort(), [1, 2, 3]);
assert.equal(attempts.filter((value) => value === null).length, 5);

const skill = { id: 'review', name: 'review', content: 'check changes', enabled: true };
result = await request('/api/user/settings', {
  method: 'PATCH',
  token: userAToken,
  body: { skills: [skill], defaultPrompt: 'prompt' },
});
expectStatus(result, 200, 'write agent settings in one request');
assert.equal(result.body.settings.theme, 'dark');
assert.equal(result.body.settings.overrides.chat.defaultModel, 'deepseek-flash');
assert.deepEqual(result.body.settings.effective.chat.skills, [skill]);
const edits = await Promise.all([
  request('/api/user/settings', {
    method: 'PATCH',
    token: userAToken,
    body: { language: 'en' },
  }),
  request('/api/user/settings', {
    baseUrl: peerUrl,
    method: 'PATCH',
    token: userAToken,
    body: { theme: 'light' },
  }),
]);
for (const edit of edits) expectStatus(edit, 200, 'concurrent settings patches');
result = await request('/api/user/me', { token: userAToken });
assert.equal(result.body.settings.language, 'en');
assert.equal(result.body.settings.theme, 'light');
assert.equal(result.body.settings.chat.defaultPrompt, 'prompt');
assert.deepEqual(result.body.settings.chat.skills, [skill]);
assert.deepEqual(result.body.profile.preferences, oldPreferences);
const peer = await request('/api/user/me', { token: userAToken, baseUrl: peerUrl });
expectStatus(peer, 200, 'peer settings after concurrent writes');
assert.deepEqual(peer.body.settings, result.body.settings);
result = await request('/api/user/settings', {
  method: 'PATCH',
  token: userAToken,
  body: { skills: null, defaultPrompt: null, defaultModel: null },
});
expectStatus(result, 200, 'clear chat overrides');
assert.equal(result.body.settings.overrides.chat.defaultModel, undefined);
assert.equal(result.body.settings.effective.chat.defaultModel, result.body.settings.defaults.chat.defaultModel);
assert.equal(result.body.settings.effective.chat.defaultPrompt, '');
assert.deepEqual(result.body.settings.effective.chat.skills, []);
assert.equal(result.body.settings.language, 'en');
console.log('Verified atomic Chat settings and shared quota under concurrent requests.');

console.log('Verifying Chat CRUD, cursor DTOs and cross-user isolation through Nest...');

const createdA = [];
for (const title of ['A first', 'A second']) {
  result = await request('/api/chats', {
    method: 'POST',
    token: userAToken,
    body: { title },
  });
  expectStatus(result, 201, `user A create ${title}`);
  assert.equal(result.body.user_id, userAId);
  createdA.push(result.body);
}

result = await request('/api/chats', {
  method: 'POST',
  token: userBToken,
  body: { title: 'B private' },
});
expectStatus(result, 201, 'anonymous B create chat');
assert.equal(result.body.user_id, userBId);
const chatB = result.body;

result = await request('/api/chats?limit=1', { token: userAToken });
expectStatus(result, 200, 'user A first chat page');
assert.equal(result.body.chats.length, 1);
assert.equal(result.body.chats[0].user_id, userAId);
assert.ok(result.body.nextCursor, 'user A first page should expose a cursor');
const cursor = result.body.nextCursor;
const firstPageId = result.body.chats[0].id;

result = await request(`/api/chats?limit=1&after=${encodeURIComponent(cursor)}`, {
  token: userAToken,
});
expectStatus(result, 200, 'user A second chat page');
assert.equal(result.body.chats.length, 1);
assert.equal(result.body.chats[0].user_id, userAId);
assert.notEqual(result.body.chats[0].id, firstPageId);
assert.deepEqual(
  new Set([firstPageId, result.body.chats[0].id]),
  new Set(createdA.map((chat) => chat.id)),
  'two cursor pages should cover A own chats without duplication',
);

result = await request('/api/chats', { token: userBToken });
expectStatus(result, 200, 'anonymous B chat list');
assert.deepEqual(
  result.body.chats.map((chat) => chat.id),
  [chatB.id],
);

const chatA = createdA[0];
const turn = {
  runId: randomUUID(),
  clientMessageId: randomUUID(),
  assistantMessageId: randomUUID(),
  content: 'Verify a durable turn',
  model: 'deepseek-flash',
};
function streamEvents(result) {
  expectStatus(result, 201, 'chat stream');
  assert.match(result.response.headers.get('content-type'), /^text\/event-stream/);
  return result.body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
}

// A single anonymous generation must cover both servers, including replays at quota.
if (process.env.SITE_LIMIT_ANON_CHAT_PER_DAY === '1') {
  const send = async (baseUrl, body) => streamEvents(
    await request(`/api/chats/${chatB.id}/messages/stream`, {
      method: 'POST', token: userBToken, baseUrl, body, signal: AbortSignal.timeout(30_000),
    }),
  );
  const guestTurn = { ...turn, runId: randomUUID(), clientMessageId: randomUUID(), assistantMessageId: randomUUID() };
  const invalid = await send(apiUrl, { ...guestTurn, parentMessageId: randomUUID() });
  assert.equal(invalid.at(-1).code, 'CHAT_PARENT_NOT_FOUND');
  const results = await Promise.all([send(apiUrl, guestTurn), send(peerUrl, guestTurn)]);
  assert.deepEqual(results.map(events => events[0].reused).sort(), [false, true]);
  const endings = results.map(events => events.at(-1));
  assert.equal(endings.filter(e => e.type === 'done' && !e.replayed).length, 1);
  assert.ok(endings.every(e => e.type === 'done' || e.code === 'CHAT_RUN_IN_PROGRESS'));
  const replay = await send(peerUrl, guestTurn);
  assert.equal(replay[0].reused, true);
  assert.equal(replay.at(-1).replayed, true);
  const denied = { ...guestTurn, runId: randomUUID(), clientMessageId: randomUUID(), assistantMessageId: randomUUID() };
  assert.equal((await send(apiUrl, denied)).at(-1).code, 'CHAT_RATE_LIMIT');
  const { data: runs, error } = await anonymousClient.from('chat_runs')
    .select('id,status,completed_at').eq('chat_id', chatB.id);
  failWith(error, 'load guest runs');
  assert.equal(runs.length, 2);
  assert.equal(runs.find(r => r.id === guestTurn.runId)?.status, 'complete');
  assert.equal(runs.find(r => r.id === denied.runId)?.status, 'error');
  assert.ok(runs.every(r => r.completed_at));
  console.log('Verified one generation, peer replay, quota and terminal states.');
}

// A real HTTP boundary lets the client disconnect while the provider is still streaming.
if (process.env.L5_STREAM_TEST === '1') {
  let truncate = false;
  let staged = false;
  let providerStream;
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (staged) {
      providerStream = res;
      res.write('data: {"choices":[{"delta":{"reasoning_content":"reasoning marker"}}]}\n\n');
      return;
    }
    res.write('data: {"choices":[{"delta":{"content":"partial marker"}}]}\n\n');
    if (truncate) res.end();
  });
  await new Promise(resolve => upstream.listen(3103, '127.0.0.1', resolve));
  try {
    const history = createdA[1].id;
    for (const expected of ['cancelled', 'error']) {
      truncate = expected === 'error';
      const runId = randomUUID();
      const response = await fetch('http://127.0.0.1:3102/api/chats/' + history + '/messages/stream', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + userAToken,
          'content-type': 'application/json',
          'x-request-id': 'l5-' + expected,
        },
        body: JSON.stringify({
          runId, content: 'interrupt this stream', model: 'deepseek-flash',
          clientMessageId: randomUUID(), assistantMessageId: randomUUID(),
        }),
        signal: AbortSignal.timeout(20_000),
      });
      assert.equal(response.status, 201);
      let transcript = '';
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        transcript += chunk;
        if (!truncate && transcript.includes('partial marker')) break;
      }
      assert.match(transcript, /partial marker/);
      assert.doesNotMatch(transcript, /event: (done|persisted)/);
      if (truncate) assert.match(transcript, /event: error/);
      // Disconnect cleanup can finish after the browser has released the reader.
      const deadline = Date.now() + 5000;
      let run;
      do {
        const { data, error } = await permanentClient.from('chat_runs')
          .select('status,completed_at,assistant_message_id').eq('id', runId).single();
        failWith(error, 'load interrupted run');
        run = data;
        if (run.status !== 'running') break;
        await setTimeout(50);
      } while (Date.now() < deadline);
      assert.equal(run.status, expected);
      assert.ok(run.completed_at);
      assert.equal(run.assistant_message_id, null);
    }
    const detail = await request('/api/chats/' + history, { token: userAToken });
    expectStatus(detail, 200, 'restore interrupted chat');
    assert.deepEqual(detail.body.messages.map(row => row.role), ['user', 'user']);
    console.log('Verified real disconnect and truncated provider stream leave no false completion.');

    // Send each next frame only after the client has observed the preceding one.
    staged = true;
    const response = await fetch('http://127.0.0.1:3102/api/chats/' + history + '/messages/stream', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + userAToken,
        'content-type': 'application/json',
        'x-request-id': 'l5-staged',
      },
      body: JSON.stringify({
        runId: randomUUID(), content: 'stage this stream', model: 'deepseek-v4-pro',
        clientMessageId: randomUUID(), assistantMessageId: randomUUID(),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(response.status, 201);
    let transcript = '';
    let sentText = false;
    let ended = false;
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      transcript += chunk;
      if (!sentText && transcript.includes('reasoning marker')) {
        assert.match(transcript, /event: thinking/);
        sentText = true;
        providerStream.write('data: {"choices":[{"delta":{"content":"answer marker"}}]}\n\n');
      }
      if (!ended && transcript.includes('answer marker')) {
        assert.match(transcript, /event: delta/);
        assert.doesNotMatch(transcript, /event: (done|persisted)/);
        ended = true;
        providerStream.end('data: [DONE]\n\n');
      }
    }
    assert.ok(ended);
    assert.match(transcript, /event: persisted[\s\S]*event: done/);
    console.log('Verified Pro reasoning and text are delivered before provider completion.');
  } finally {
    upstream.closeAllConnections();
    upstream.close();
  }
}

const unsupported = await request(`/api/chats/${chatA.id}/messages/stream`, {
  method: 'POST', token: userAToken, body: { ...turn, model: 'unknown' },
});
expectStatus(unsupported, 400, 'reject unsupported model');

const deniedSource = await request('/api/ai/v1/chat/stream', {
  method: 'POST', token: userAToken, headers: { 'x-call-source': 'unlisted:doc-chat' },
  body: { model: 'deepseek-v4-pro', prompt: 'Review this module' },
});
expectStatus(deniedSource, 403, 'reject unknown module call source');

const moduleChat = await request('/api/ai/v1/chat/stream', {
  method: 'POST',
  token: userAToken,
  headers: { 'x-call-source': 'chat-site:doc-chat' },
  body: { model: 'deepseek-v4-pro', prompt: 'Review this module' },
  signal: AbortSignal.timeout(30_000),
});
const moduleEvents = streamEvents(moduleChat);
assert.equal(moduleEvents[0].model, 'deepseek-v4-pro');
assert.ok(moduleEvents.some((event) => event.type === 'thinking' && event.content));
assert.equal(moduleEvents.at(-1).type, 'done');

const invalidParent = await request(`/api/chats/${chatA.id}/messages/stream`, {
  method: 'POST',
  token: userAToken,
  headers: { 'x-request-id': 'l5-invalid' },
  body: { ...turn, runId: randomUUID(), parentMessageId: randomUUID() },
  signal: AbortSignal.timeout(30_000),
});
const rejected = streamEvents(invalidParent);
assert.deepEqual(rejected.map((event) => event.type), ['error']);
assert.equal(rejected[0].code, 'CHAT_PARENT_NOT_FOUND');

for (const baseUrl of [apiUrl, peerUrl]) {
  const sent = await request(`/api/chats/${chatA.id}/messages/stream`, {
    method: 'POST',
    token: userAToken,
    baseUrl,
    headers: { 'x-request-id': baseUrl === apiUrl ? 'l5-flash' : 'l5-replay' },
    body: turn,
    signal: AbortSignal.timeout(30_000),
  });
  const events = streamEvents(sent);
  assert.ok(!events.some((event) => event.type === 'thinking'));
  if (baseUrl === apiUrl) {
    const meta = events.find((event) => event.type === 'meta');
    assert.equal(meta.requestId, 'l5-flash');
    assert.equal(meta.model, turn.model);
    assert.equal(meta.enableThinking, false);
  }
  assert.equal(
    events.some((event) => event.type === 'error'),
    false,
    JSON.stringify(events),
  );
  assert.ok(events.some((event) => event.type === 'delta' && event.content));
  assert.ok(events.some((event) => event.type === 'persisted' && event.runId === turn.runId));
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).status, 'complete');
}
result = await request(`/api/chats/${chatA.id}`, { token: userAToken });
expectStatus(result, 200, 'restore after replay');
assert.equal(result.body.messages.length, 2);
assert.deepEqual(result.body.messages.map((message) => message.role).sort(), [
  'assistant',
  'user',
]);
const firstAnswer = result.body.messages.find((message) => message.role === 'assistant');
assert.equal(firstAnswer.metadata.model, turn.model);
const followUp = await request(`/api/chats/${chatA.id}/messages/stream`, {
  method: 'POST',
  token: userAToken,
  headers: { 'x-request-id': 'l5-pro' },
  body: {
    runId: randomUUID(),
    parentMessageId: firstAnswer.id,
    content: 'Follow up using Pro',
    model: 'deepseek-v4-pro',
  },
  signal: AbortSignal.timeout(30_000),
});
const pro = streamEvents(followUp);
const meta = pro.find((event) => event.type === 'meta');
assert.equal(meta.requestId, 'l5-pro');
assert.equal(meta.model, 'deepseek-v4-pro');
assert.equal(meta.enableThinking, true);
assert.ok(pro.some((event) => event.type === 'thinking' && event.content));
assert.equal(pro.at(-1).status, 'complete');
result = await request(`/api/chats/${chatA.id}`, { token: userAToken, baseUrl: peerUrl });
expectStatus(result, 200, 'restore after model switch');
const replies = result.body.messages.filter((message) => message.role === 'assistant');
assert.equal(replies.length, 2);
const proAnswer = replies.find((message) => message.metadata.model === 'deepseek-v4-pro');
assert.ok(proAnswer.parts.some((part) => part.type === 'reasoning' && part.text));
assert.equal(replies.find((message) => message.id === firstAnswer.id).metadata.model, turn.model);
const { data: completedRuns, error: timingsError } = await permanentClient.from('chat_runs')
  .select('assistant_message_id,metadata').eq('chat_id', chatA.id).eq('status', 'complete');
failWith(timingsError, 'load completed run timings');
assert.equal(completedRuns.length, 2);
for (const answer of [firstAnswer, proAnswer]) {
  const run = completedRuns.find(row => row.assistant_message_id === answer.id);
  assert.equal(run.metadata.model, answer.metadata.model);
  const timings = run.metadata.timingsMs;
  assert.ok(Number.isInteger(timings.modelStart) && timings.modelStart >= 0);
  assert.ok(Number.isInteger(timings.firstText) && timings.firstText >= timings.modelStart);
  if (answer.id === firstAnswer.id) {
    assert.equal(Object.hasOwn(timings, 'firstReasoning'), false);
  } else {
    assert.ok(Number.isInteger(timings.firstReasoning));
    assert.ok(timings.modelStart <= timings.firstReasoning && timings.firstReasoning <= timings.firstText);
  }
  assert.equal(Object.hasOwn(answer.metadata, 'timingsMs'), false);
}
console.log('Verified Flash and Pro timings on completed runs after replay and model switch.');

// Different runs must never silently share a client ID with different content.
const sendToA = async (baseUrl, body) => streamEvents(
  await request('/api/chats/' + chatA.id + '/messages/stream', {
    method: 'POST', token: userAToken, baseUrl, body, signal: AbortSignal.timeout(30_000),
  }),
);
// A run conflict must roll back the competing user message as well.
const differentMessage = { ...turn, clientMessageId: randomUUID(), content: 'Run collision' };
const runConflict = await sendToA(peerUrl, differentMessage);
assert.deepEqual(runConflict.map(event => event.code), ['CHAT_RUN_IDEMPOTENCY_CONFLICT']);
const afterConflict = await request('/api/chats/' + chatA.id, { token: userAToken });
assert.equal(afterConflict.body.messages.length, 4);
assert.ok(!afterConflict.body.messages.some(m => m.client_message_id === differentMessage.clientMessageId));

const conflictingId = randomUUID();
const contenders = [apiUrl, peerUrl].map((baseUrl, index) => ({
  baseUrl,
  body: {
    clientMessageId: conflictingId, content: 'Concurrent turn ' + index,
    runId: randomUUID(), assistantMessageId: randomUUID(), model: turn.model,
  },
}));
const raced = await Promise.all(contenders.map(({ baseUrl, body }) => sendToA(baseUrl, body)));
const winner = raced.findIndex(events => events.at(-1).type === 'done');
assert.notEqual(winner, -1);
assert.deepEqual(raced[1 - winner].map(event => event.code), ['CHAT_MESSAGE_IDEMPOTENCY_CONFLICT']);
const wrongParent = await sendToA(peerUrl, { ...contenders[winner].body, parentMessageId: firstAnswer.id });
assert.deepEqual(wrongParent.map(event => event.code), ['CHAT_MESSAGE_PARENT_CONFLICT']);
const collision = await sendToA(apiUrl, {
  ...contenders[winner].body, runId: randomUUID(), assistantMessageId: turn.assistantMessageId,
});
assert.equal(collision.at(-1).code, 'CHAT_MESSAGE_IDEMPOTENCY_CONFLICT');
assert.ok(!collision.some(event => event.type === 'persisted' || event.type === 'done'));
result = await request('/api/chats/' + chatA.id, { token: userAToken });
expectStatus(result, 200, 'restore after conflicting sends');
assert.equal(result.body.messages.length, 6);
const unique = result.body.messages.filter(message => message.client_message_id === conflictingId);
assert.equal(unique.length, 1);
assert.equal(unique[0].parts[0].text, contenders[winner].body.content);
console.log('Verified concurrent message identity, parent and assistant collisions across instances.');

if (process.env.L5_STREAM_TEST === '1') {
  // Inject a failure *after* the assistant INSERT, only in the disposable CLI database.
  const localSql = (sql) => execFileSync('docker', [
    'exec', '-i', 'supabase_db_' + testProject,
    'psql', '-X', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
  ], { input: sql });
  for (const persistent of [false, true]) {
    const body = {
      ...turn, runId: randomUUID(), clientMessageId: randomUUID(), assistantMessageId: randomUUID(),
    };
    const blocked = persistent ? "status <> 'running'" : "status = 'complete'";
    localSql(`alter table public.chat_runs add constraint l5_block_completion
      check (not (id = '${body.runId}' and ${blocked})) not valid;`);
    try {
      const failure = streamEvents(await request('/api/chats/' + chatA.id + '/messages/stream', {
        method: 'POST', token: userAToken, body,
        headers: { 'x-request-id': persistent ? 'l5-terminal-down' : 'l5-complete-down' },
      }));
      assert.ok(failure.some(e => e.type === 'delta'));
      assert.equal(failure.at(-1).code, 'CHAT_STREAM_FAILED');
      assert.ok(!failure.some(e => e.type === 'done' || e.type === 'persisted'));
      const run = await permanentClient.from('chat_runs').select('status,assistant_message_id,completed_at')
        .eq('id', body.runId).single();
      failWith(run.error, 'read failed turn');
      assert.equal(run.data.status, persistent ? 'running' : 'error');
      assert.equal(run.data.assistant_message_id, null);
      assert.equal(Boolean(run.data.completed_at), !persistent);
      const replay = await sendToA(peerUrl, body);
      assert.equal(replay.at(-1).code, persistent ? 'CHAT_RUN_IN_PROGRESS' : 'CHAT_RUN_TERMINAL');
      const restored = await request('/api/chats/' + chatA.id, { token: userAToken });
      expectStatus(restored, 200, 'restore after unavailable completion');
      assert.equal(restored.body.messages.filter(m => m.client_message_id === body.clientMessageId).length, 1);
      assert.ok(!restored.body.messages.some(m => m.client_message_id === body.assistantMessageId));
    } finally {
      localSql('alter table public.chat_runs drop constraint l5_block_completion;');
    }
  }
  console.log('Verified atomic rollback on conflicting run IDs and failed terminal writes.');
}

result = await request(`/api/chats/${chatA.id}`, { token: userBToken });
expectStatus(result, 404, 'B cannot load A chat');

result = await request(`/api/chats/${chatA.id}`, {
  method: 'PATCH',
  token: userBToken,
  body: { title: 'must not update' },
});
expectStatus(result, 404, 'B cannot patch A chat');

result = await request(`/api/chats/${chatA.id}/messages`, { token: userBToken });
expectStatus(result, 404, 'B cannot list A messages');

// DELETE intentionally remains idempotent/opaque: RLS makes a foreign row look
// like zero affected rows, so the controller returns 204. Prove it did not delete A.
result = await request(`/api/chats/${chatA.id}`, {
  method: 'DELETE',
  token: userBToken,
});
expectStatus(result, 204, 'B foreign delete remains opaque');

result = await request(`/api/chats/${chatA.id}`, { token: userAToken });
expectStatus(result, 200, 'A chat survives B delete attempt');
assert.equal(result.body.chat.id, chatA.id);

result = await request(`/api/chats/${chatA.id}`, {
  method: 'PATCH',
  token: userAToken,
  body: { title: 'A updated' },
});
expectStatus(result, 200, 'A patches own chat');
assert.equal(result.body.title, 'A updated');

result = await request('/api/chats?limit=1&unexpected=1', { token: userAToken });
expectStatus(result, 400, 'unknown query field rejected by global validation');

result = await request(`/api/chats/${chatA.id}`, {
  method: 'DELETE',
  token: userAToken,
});
expectStatus(result, 204, 'A deletes own chat');

result = await request(`/api/chats/${chatA.id}`, { token: userAToken });
expectStatus(result, 404, 'deleted A chat is gone');

result = await request(`/api/chats/${chatB.id}`, { token: userBToken });
expectStatus(result, 200, 'B chat remains after A delete');
assert.equal(result.body.chat.id, chatB.id);

// Local Auth auto-confirms email. Exercise an actual same-UID upgrade and
// a fresh login without depending on a third-party OAuth account in CI.
const upgradeEmail = 'linked-' + suffix + '@example.test';
const beforeUpgrade = result.body.messages.map(message => message.id);
result = await request('/api/user/settings', {
  method: 'PATCH', token: userBToken, body: { skills: [skill] },
});
expectStatus(result, 200, 'guest saves skills before upgrade');
const linked = await anonymousClient.auth.updateUser({ email: upgradeEmail });
failWith(linked.error, 'link guest email');
assert.equal(linked.data.user.id, userBId);
const setPassword = await anonymousClient.auth.updateUser({ password });
failWith(setPassword.error, 'set guest password after confirmation');
failWith((await anonymousClient.auth.signOut()).error, 'sign out upgraded guest');
const login = await anonymousClient.auth.signInWithPassword({ email: upgradeEmail, password });
failWith(login.error, 'sign in upgraded guest');
assert.equal(login.data.user.id, userBId);
assert.equal(login.data.user.is_anonymous, false);
const upgraded = { token: login.data.session.access_token, baseUrl: peerUrl };
result = await request('/api/user/me', upgraded);
expectStatus(result, 200, 'upgraded account on peer');
assert.equal(result.body.id, userBId);
assert.equal(result.body.tier, 'user');
assert.deepEqual(result.body.settings.chat.skills, [skill]);
assert.equal(result.body.profile.display_name, 'Nest Anonymous B');
result = await request('/api/chats/' + chatB.id, upgraded);
expectStatus(result, 200, 'upgraded account restores guest thread');
assert.deepEqual(result.body.messages.map(message => message.id), beforeUpgrade);
result = await request('/api/chats/' + chatB.id, { token: userAToken });
expectStatus(result, 404, 'other account cannot read upgraded thread');
console.log('Verified a single identity, profile, skills and message IDs across re-login.');

// An account default survives a new login. A turn override never rewrites it.
const patchSettings = (body) => request('/api/user/settings', {
  ...upgraded, method: 'PATCH', body,
});
result = await patchSettings({ defaultModel: 'unsupported' });
expectStatus(result, 400, 'unsupported account model');
result = await patchSettings({ defaultModel: 'deepseek-v4-pro', defaultPrompt: 'keep me' });
expectStatus(result, 200, 'set Pro as account default');
assert.ok(result.body.settings.allowedModels.includes('deepseek-flash'));
assert.equal(result.body.settings.overrides.chat.defaultModel, 'deepseek-v4-pro');
assert.deepEqual(result.body.settings.effective.chat.skills, [skill]);
failWith((await anonymousClient.auth.signOut()).error, 'logout after saving settings');
const relogin = await anonymousClient.auth.signInWithPassword({ email: upgradeEmail, password });
failWith(relogin.error, 'login after saving settings');
upgraded.token = relogin.data.session.access_token;
result = await request('/api/auth/session', upgraded);
expectStatus(result, 200, 'restored profile in session');
assert.equal(result.body.user.name, 'Nest Anonymous B');
assert.equal(result.body.userInfo.displayName, 'Nest Anonymous B');
result = await request('/api/user/me', upgraded);
assert.equal(result.body.settings.overrides.chat.defaultModel, 'deepseek-v4-pro');
assert.equal(result.body.settings.chat.defaultModel, 'deepseek-v4-pro');
const platformModel = result.body.settings.defaults.chat.defaultModel;
result = await request('/api/user/settings', { token: userAToken });
assert.equal(result.body.effective.chat.defaultModel, platformModel);
const modelTurn = async (selection, expected, thinking) => {
  const events = streamEvents(await request(`/api/chats/${chatB.id}/messages/stream`, {
    method: 'POST', token: upgraded.token,
    body: { runId: randomUUID(), content: 'Check selected model', ...selection },
    signal: AbortSignal.timeout(30_000),
  }));
  const meta = events.find(event => event.type === 'meta');
  assert.equal(meta?.model, expected);
  assert.equal(meta.enableThinking, thinking);
  assert.equal(events.at(-1).status, 'complete');
};
await modelTurn({}, 'deepseek-v4-pro', true);
await modelTurn({ model: 'deepseek-flash' }, 'deepseek-flash', false);
await modelTurn({}, 'deepseek-v4-pro', true);
result = await patchSettings({ defaultModel: null });
expectStatus(result, 200, 'restore platform model');
assert.equal(result.body.settings.overrides.chat.defaultModel, undefined);
assert.equal(result.body.settings.effective.chat.defaultModel, platformModel);
assert.equal(result.body.settings.effective.chat.defaultPrompt, 'keep me');
assert.deepEqual(result.body.settings.effective.chat.skills, [skill]);
await modelTurn({}, platformModel, platformModel === 'deepseek-v4-pro');
result = await patchSettings({ skills: [] });
expectStatus(result, 200, 'explicit empty skill list');
assert.deepEqual(result.body.settings.overrides.chat.skills, []);
assert.equal(result.body.settings.effective.chat.defaultPrompt, 'keep me');
console.log('Verified persisted profile, account model, single-turn override, reset and isolation.');

console.log(
  'Nest Guard + Supabase getClaims + request-scoped Supabase client + RLS integration passed.',
);
