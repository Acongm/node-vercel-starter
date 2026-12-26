import type { AiV1StreamEvent } from '../../src/modules/ai/v1/ai-v1.service';
import type { ChatThreadsService } from '../../src/modules/chat-threads/chat-threads.service';
import type { ChatService } from '../../src/modules/chat/chat.service';
import type { ChatErrorFrame } from '../../src/modules/chat/chat.errors';

// Express @Res() takes over from Nest. The SSE payload is the yielded event,
// plus the error frame emitted by the controller after headers were flushed.
type Yielded<T> = T extends AsyncIterable<infer Event> ? Event : never;
export type ChatStreamEvent =
  | Yielded<ReturnType<ChatService['streamMessage']>>
  | ChatErrorFrame;
export type ThreadStreamEvent =
  | Yielded<ReturnType<ChatThreadsService['streamMessage']>>
  | Extract<AiV1StreamEvent, { type: 'error' }>;
export type AiStreamEvent = AiV1StreamEvent;

// src/common/http-exception.filter.ts also preserves domain error fields.
export interface HttpError {
  ok: false;
  statusCode: number;
  message: string | string[];
  code?: string;
  path: string;
  requestId: string;
  timestamp: string;
  [key: string]: unknown;
}
