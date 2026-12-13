import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const log = readFileSync(process.argv[2], 'utf8');
for (const value of ['Verify a durable turn', 'Follow up using Pro', 'Mock response:', 'Mock thinking:', 'partial marker', 'reasoning marker', 'answer marker', 'l5-query-marker', 'l5-cookie-marker', 'Bearer ']) {
  assert.equal(log.includes(value), false, 'Sensitive test data found in operational logs');
}
const events = log.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
for (const [id, model, expected] of [
  ['l5-flash', 'deepseek-flash', ['chat.model.start', 'chat.first_text', 'chat.persisted', 'chat.stream.done']],
  ['l5-pro', 'deepseek-v4-pro', ['chat.model.start', 'chat.first_reasoning', 'chat.first_text', 'chat.persisted', 'chat.stream.done']],
  ['l5-staged', 'deepseek-v4-pro', ['chat.model.start', 'chat.first_reasoning', 'chat.first_text', 'chat.persisted', 'chat.stream.done']],
  ['l5-cancelled', 'deepseek-flash', ['chat.model.start', 'chat.first_text', 'chat.stream.cancel']],
  ['l5-error', 'deepseek-flash', ['chat.model.start', 'chat.first_text', 'chat.stream.error']],
  ['l5-invalid', 'deepseek-flash', ['chat.stream.error']],
]) {
  const request = events.filter(entry => entry.requestId === id);
  assert.equal(request.filter(entry => entry.event === 'auth.verify').length, 1);
  const trace = request.filter(entry => entry.event.startsWith('chat.'));
  assert.deepEqual(trace.map(entry => entry.event), ['chat.send.start', ...expected]);
  let previous = 0;
  for (const entry of trace) {
    assert.equal(entry.model, model);
    assert.ok(entry.durationMs >= previous);
    previous = entry.durationMs;
  }
  console.log(id, trace.map(({ event, durationMs }) => [event, durationMs]));
}

const failedWrites = events.filter(entry => entry.event === 'chat.run.finish.failed');
assert.equal(failedWrites.length, 1);
assert.equal(failedWrites[0].requestId, 'l5-terminal-down');
assert.ok(failedWrites[0].runId);
