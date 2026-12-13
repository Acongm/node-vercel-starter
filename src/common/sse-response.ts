import { once } from 'node:events';
import type { Response } from 'express';

export function openEventStream(response: Response) {
  const controller = new AbortController();
  const { signal } = controller;
  const disconnect = () => {
    if (!response.writableFinished) controller.abort();
  };
  response.once('close', disconnect);
  response.status(201).set({
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
  });
  response.flushHeaders();

  return {
    signal,
    async send(event: Record<string, unknown>) {
      if (signal.aborted || response.destroyed) return;
      const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      if (!response.write(frame)) {
        try {
          await once(response, 'drain', { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }
    },
    end() {
      response.off('close', disconnect);
      if (!response.destroyed && !response.writableEnded) response.end();
    },
  };
}
