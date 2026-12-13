import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';

// Only the isolated browser stack uses this provider. Hold a single Pro turn
// until the browser has observed each chunk through Next and Nest.
let stageNext = false;
let pending;
const delta = part => 'data: ' + JSON.stringify({ choices: [{ delta: part }] }) + '\n\n';
const done = 'data: [DONE]\n\n';

createServer(async (req, res) => {
  if (req.method !== 'POST') return res.writeHead(405).end();
  if (req.url === '/chat/completions') {
    const body = await json(req);
    const thinking = body.thinking?.type === 'enabled';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (thinking) res.write(delta({ reasoning_content: 'Mock thinking: outline key points first.' }));
    if (stageNext && thinking) {
      stageNext = false;
      pending = res;
      res.once('close', () => {
        if (pending === res) pending = undefined;
      });
      return;
    }
    return res.end(delta({ content: 'Mock response: complete.' }) + done);
  }

  if (req.url === '/stage' && !stageNext && !pending) {
    stageNext = true;
  } else if (req.url === '/answer' && pending) {
    pending.write(delta({ content: 'Mock response: staged answer' }));
  } else if (req.url === '/finish' && pending) {
    pending.end(done);
    pending = undefined;
  } else {
    return res.writeHead(409).end();
  }
  res.writeHead(204).end();
}).listen(3103, '127.0.0.1');
