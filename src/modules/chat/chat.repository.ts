import { Injectable, NotFoundException } from '@nestjs/common';
import { Request } from 'express';
import { SupabaseRequestClientService } from '../auth/supabase-request-client.service';
import {
  decodeChatCursor,
  encodeChatCursor,
  normalizePageLimit,
} from './chat-pagination';
import { CHAT_MODEL_CONTEXT_LIMIT } from './chat.limits';
import { ChatContractError } from './chat.errors';
import { CreateChatDto, CreateChatMessageDto, UpdateChatDto } from './dto/chat.dto';
import {
  ChatMessagePart,
  ChatMessageRecord,
  ChatRecord,
  ChatRunRecord,
} from './chat.types';

const CHAT_SELECT =
  'id, user_id, title, page_path, module_key, metadata, created_at, updated_at';
const MESSAGE_SELECT =
  'id, chat_id, user_id, client_message_id, parent_message_id, role, parts, metadata, created_at';
type StartedTurn = {
  message: ChatMessageRecord;
  reused: boolean;
  run: ChatRunRecord;
  created: boolean;
};

function throwRunError(error: { code: string; message: string; details: string }): never {
  if (error.code === 'PT409' || error.code === 'PT400') {
    throw new ChatContractError(error.message, error.details);
  }
  throw new Error('Failed to persist chat run.', { cause: error });
}

function looksLikeUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

@Injectable()
export class ChatRepository {
  constructor(
    private readonly supabaseClients: SupabaseRequestClientService,
  ) {}

  async list(
    request: Request,
    options: { limit?: number; after?: string } = {},
  ): Promise<{ chats: ChatRecord[]; nextCursor: string | null }> {
    const client = this.supabaseClients.create(request);
    const limit = normalizePageLimit(options.limit);
    const after = decodeChatCursor(options.after);
    let query = client
      .from('chats')
      .select(CHAT_SELECT)
      .order('updated_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);

    if (after) {
      query = query.or(
        `updated_at.lt.${after.timestamp},and(updated_at.eq.${after.timestamp},id.lt.${after.id})`,
      );
    }

    const { data, error } = await query;
    if (error) throw new Error(`Failed to list chats: ${error.message}`);

    const rows = (data || []) as ChatRecord[];
    const hasMore = rows.length > limit;
    const chats = rows.slice(0, limit);
    const last = chats.at(-1);
    return {
      chats,
      nextCursor:
        hasMore && last
          ? encodeChatCursor({ timestamp: last.updated_at, id: last.id })
          : null,
    };
  }

  async create(
    request: Request,
    userId: string,
    dto: CreateChatDto,
  ): Promise<ChatRecord> {
    const client = this.supabaseClients.create(request);
    const { data, error } = await client
      .from('chats')
      .insert({
        user_id: userId,
        title: dto.title?.trim() || null,
        page_path: dto.pagePath?.trim() || null,
        module_key: dto.moduleKey?.trim() || null,
        metadata: dto.metadata || {},
      })
      .select(CHAT_SELECT)
      .single();

    if (error) throw new Error(`Failed to create chat: ${error.message}`);
    return data as ChatRecord;
  }

  async get(request: Request, id: string): Promise<ChatRecord> {
    const client = this.supabaseClients.create(request);
    const { data, error } = await client
      .from('chats')
      .select(CHAT_SELECT)
      .eq('id', id)
      .maybeSingle();

    if (error) throw new Error(`Failed to load chat: ${error.message}`);
    if (!data) throw new NotFoundException('Chat not found.');
    return data as ChatRecord;
  }

  async update(
    request: Request,
    id: string,
    dto: UpdateChatDto,
  ): Promise<ChatRecord> {
    const client = this.supabaseClients.create(request);
    const patch = {
      ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
      ...(dto.pagePath !== undefined
        ? { page_path: dto.pagePath.trim() || null }
        : {}),
      ...(dto.moduleKey !== undefined
        ? { module_key: dto.moduleKey.trim() || null }
        : {}),
      ...(dto.metadata !== undefined ? { metadata: dto.metadata } : {}),
    };

    if (Object.keys(patch).length === 0) {
      return this.get(request, id);
    }

    const { data, error } = await client
      .from('chats')
      .update(patch)
      .eq('id', id)
      .select(CHAT_SELECT)
      .maybeSingle();

    if (error) throw new Error(`Failed to update chat: ${error.message}`);
    if (!data) throw new NotFoundException('Chat not found.');
    return data as ChatRecord;
  }

  async delete(request: Request, id: string): Promise<void> {
    const client = this.supabaseClients.create(request);
    const { error } = await client.from('chats').delete().eq('id', id);
    if (error) throw new Error(`Failed to delete chat: ${error.message}`);
  }

  async listMessages(
    request: Request,
    chatId: string,
    options: {
      limit?: number;
      after?: string;
      before?: string;
      order?: 'asc' | 'desc';
    } = {},
  ): Promise<{
    messages: ChatMessageRecord[];
    nextCursor: string | null;
    prevCursor?: string | null;
  }> {
    if (options.order === 'desc') {
      return this.listMessagesTailFirst(request, chatId, options);
    }
    return this.listMessagesAscending(request, chatId, options);
  }

  private async listMessagesAscending(
    request: Request,
    chatId: string,
    options: { limit?: number; after?: string } = {},
  ): Promise<{ messages: ChatMessageRecord[]; nextCursor: string | null }> {
    const client = this.supabaseClients.create(request);
    const limit = normalizePageLimit(options.limit, 100, 100);
    const after = decodeChatCursor(options.after);
    let query = client
      .from('messages')
      .select(MESSAGE_SELECT)
      .eq('chat_id', chatId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(limit + 1);

    if (after) {
      query = query.or(
        `created_at.gt.${after.timestamp},and(created_at.eq.${after.timestamp},id.gt.${after.id})`,
      );
    }

    const { data, error } = await query;
    if (error) throw new Error(`Failed to list chat messages: ${error.message}`);

    const rows = (data || []) as ChatMessageRecord[];
    const hasMore = rows.length > limit;
    const messages = rows.slice(0, limit);
    const last = messages.at(-1);
    return {
      messages,
      nextCursor:
        hasMore && last
          ? encodeChatCursor({ timestamp: last.created_at, id: last.id })
          : null,
    };
  }

  /** Latest page first; `before` walks backward to older messages. */
  private async listMessagesTailFirst(
    request: Request,
    chatId: string,
    options: { limit?: number; before?: string } = {},
  ): Promise<{
    messages: ChatMessageRecord[];
    nextCursor: null;
    prevCursor: string | null;
  }> {
    const client = this.supabaseClients.create(request);
    const limit = normalizePageLimit(options.limit, 100, 100);
    const before = decodeChatCursor(options.before);
    let query = client
      .from('messages')
      .select(MESSAGE_SELECT)
      .eq('chat_id', chatId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);

    if (before) {
      query = query.or(
        `created_at.lt.${before.timestamp},and(created_at.eq.${before.timestamp},id.lt.${before.id})`,
      );
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Failed to list tail chat messages: ${error.message}`);
    }

    const rows = (data || []) as ChatMessageRecord[];
    const hasMore = rows.length > limit;
    const window = rows.slice(0, limit).reverse();
    const oldest = window[0];
    return {
      messages: window,
      nextCursor: null,
      prevCursor:
        hasMore && oldest
          ? encodeChatCursor({ timestamp: oldest.created_at, id: oldest.id })
          : null,
    };
  }

  async listRecentMessages(
    request: Request,
    chatId: string,
    limit = CHAT_MODEL_CONTEXT_LIMIT,
  ): Promise<ChatMessageRecord[]> {
    const client = this.supabaseClients.create(request);
    const safeLimit = Math.max(1, Math.min(limit, CHAT_MODEL_CONTEXT_LIMIT));
    const { data, error } = await client
      .from('messages')
      .select(MESSAGE_SELECT)
      .eq('chat_id', chatId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(safeLimit);

    if (error) {
      throw new Error(`Failed to list recent chat messages: ${error.message}`);
    }
    return ((data || []) as ChatMessageRecord[]).reverse();
  }

  private async findMessageByClientId(
    request: Request,
    chatId: string,
    clientMessageId: string,
  ): Promise<ChatMessageRecord | null> {
    const client = this.supabaseClients.create(request);
    const { data, error } = await client
      .from('messages')
      .select(MESSAGE_SELECT)
      .eq('chat_id', chatId)
      .eq('client_message_id', clientMessageId.trim())
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load chat message by client id: ${error.message}`);
    }
    return (data as ChatMessageRecord | null) || null;
  }

  async findMessageByReference(
    request: Request,
    chatId: string,
    reference: string,
  ): Promise<ChatMessageRecord | null> {
    const trimmed = reference.trim();
    const byClientId = await this.findMessageByClientId(request, chatId, trimmed);
    if (byClientId || !looksLikeUuid(trimmed)) return byClientId;

    const client = this.supabaseClients.create(request);
    const { data, error } = await client
      .from('messages')
      .select(MESSAGE_SELECT)
      .eq('chat_id', chatId)
      .eq('id', trimmed)
      .maybeSingle();

    if (error) throw new Error(`Failed to load chat message: ${error.message}`);
    return (data as ChatMessageRecord | null) || null;
  }

  async beginRun(
    request: Request,
    chatId: string,
    dto: CreateChatMessageDto,
    parentId: string | null,
  ): Promise<StartedTurn> {
    const { data, error } = await this.supabaseClients.create(request)
      .rpc('begin_chat_run', {
        p_chat_id: chatId,
        p_run_id: dto.runId ?? null,
        p_client_id: dto.clientMessageId?.trim() ?? null,
        p_assistant_id: dto.assistantMessageId?.trim() ?? null,
        p_content: dto.content,
        p_parent_id: parentId,
        p_explicit_parent: dto.parentMessageId !== undefined,
      })
      .overrideTypes<StartedTurn, { merge: false }>();
    if (error) throwRunError(error);
    if (!data || !('run' in data) || !data.run?.id || !data.message?.id) {
      throw new Error('Chat run was not created.');
    }
    return data;
  }

  async completeRun(
    request: Request,
    runId: string,
    parts: ChatMessagePart[],
    metadata: Record<string, unknown>,
  ): Promise<string> {
    const { data, error } = await this.supabaseClients.create(request)
      .rpc('complete_chat_run', { p_run_id: runId, p_parts: parts, p_metadata: metadata });
    if (error) throwRunError(error);
    if (typeof data !== 'string' || !data) throw new Error('Missing assistant message ID.');
    return data;
  }

  async stopRun(
    request: Request,
    runId: string,
    status: 'cancelled' | 'error',
    reason: string,
  ): Promise<void> {
    const { error } = await this.supabaseClients.create(request)
      .from('chat_runs')
      .update({ status, error_message: reason, completed_at: new Date().toISOString() })
      .eq('id', runId)
      .eq('status', 'running')
      .select('id')
      .single();
    if (error) throwRunError(error);
  }

  async touch(request: Request, chatId: string): Promise<void> {
    const client = this.supabaseClients.create(request);
    const { error } = await client
      .from('chats')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', chatId);

    if (error) throw new Error(`Failed to touch chat: ${error.message}`);
  }
}
