# Chat session API

Durable chats owned by `auth.uid()`.

## Auth

Same Supabase bearer contract as User Center (`AUTH_REQUIRED` / `INVALID_TOKEN` / `TOKEN_EXPIRED`).

## Endpoints

```text
GET    /api/chats
POST   /api/chats
GET    /api/chats/:id?order=desc&limit=100
PATCH  /api/chats/:id
DELETE /api/chats/:id
GET    /api/chats/:id/messages?order=desc&before=<prevCursor>
POST   /api/chats/:id/messages/stream
```

`order=desc` returns the latest page in chronological order plus `prevCursor` for older messages.

Send path (`POST /api/chats/:id/messages/stream`):

- Guard verifies the Supabase access token once; `ChatService` reuses `request.auth`.
- Model context is a bounded recent window (`CHAT_MODEL_CONTEXT_LIMIT` = 120), separate from history pagination.
- Durable assistant-ui flags live in `chat.capabilities.ts`. `historyUpdate`, `historyDelete`, and `resume` stay explicitly false.
- Effective user settings come from the `UserService` cache (`uid + schemaVersion`); send does not add a second remote settings fetch after a cache hit. `defaultPrompt` and enabled `skills` are separate user-preference messages and never merge into the server system policy.
- Join chat.send.start, chat.model.start, chat.first_reasoning (optional), chat.first_text, chat.persisted and chat.stream.done/cancel/error by requestId. Durations start at HTTP ingress.

Try these on https://api.acongm.com/ → Chats v2.
