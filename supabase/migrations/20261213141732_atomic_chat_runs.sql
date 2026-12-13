-- Each call is one short transaction. Model I/O happens between these calls.
-- Use the caller's RLS policies and the existing unique message/run identities.
create function public.begin_chat_run(
  p_chat_id uuid, p_run_id uuid, p_client_id text, p_assistant_id text,
  p_content text, p_parent_id uuid, p_explicit_parent boolean
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  msg public.messages%rowtype;
  turn public.chat_runs%rowtype;
  inserted_message boolean;
  inserted_run boolean;
begin
  if p_parent_id is not null and not exists (
    select 1 from public.messages where id = p_parent_id and chat_id = p_chat_id and user_id = actor
  ) then
    raise sqlstate 'PT400' using message = 'CHAT_PARENT_NOT_FOUND',
      detail = 'parentMessageId does not reference a visible message in this chat.';
  end if;

  insert into public.messages (chat_id, user_id, role, parts, client_message_id, parent_message_id)
  values (p_chat_id, actor, 'user', jsonb_build_array(jsonb_build_object('type', 'text', 'text', p_content)),
          p_client_id, p_parent_id)
  on conflict (chat_id, client_message_id) do nothing
  returning * into msg;
  inserted_message := found;

  if not inserted_message then
    select * into strict msg from public.messages
      where chat_id = p_chat_id and client_message_id = p_client_id and user_id = actor;
    if msg.role <> 'user' or btrim(msg.parts #>> '{0,text}', E' \n\r\t')
        is distinct from btrim(p_content, E' \n\r\t') then
      raise sqlstate 'PT409' using message = 'CHAT_MESSAGE_IDEMPOTENCY_CONFLICT',
        detail = 'clientMessageId is already bound to different message content.';
    end if;
    if p_explicit_parent and msg.parent_message_id is distinct from p_parent_id then
      raise sqlstate 'PT409' using message = 'CHAT_MESSAGE_PARENT_CONFLICT',
        detail = 'clientMessageId is already bound to a different parent message.';
    end if;
  end if;

  insert into public.chat_runs (id, chat_id, user_id, user_message_id, metadata)
  values (coalesce(p_run_id, gen_random_uuid()), p_chat_id, actor, msg.id,
          jsonb_build_object('clientMessageId', p_client_id, 'assistantMessageId', p_assistant_id))
  on conflict (id) do nothing
  returning * into turn;
  inserted_run := found;

  if not inserted_run then
    select * into turn from public.chat_runs
      where id = p_run_id and chat_id = p_chat_id and user_id = actor and user_message_id = msg.id;
    if not found then
      -- Raising here also rolls back a newly inserted user message.
      raise sqlstate 'PT409' using message = 'CHAT_RUN_IDEMPOTENCY_CONFLICT',
        detail = 'runId is already bound to another chat or user message.';
    end if;
  end if;

  return jsonb_build_object('message', msg, 'reused', not inserted_message,
                            'run', turn, 'created', inserted_run);
end;
$$;

create function public.complete_chat_run(
  p_run_id uuid, p_parts jsonb, p_metadata jsonb
) returns uuid
language plpgsql security invoker set search_path = ''
as $$
declare
  turn public.chat_runs%rowtype;
  answer_id uuid;
begin
  select * into strict turn from public.chat_runs
    where id = p_run_id and user_id = auth.uid() and status = 'running'
    for update;

  insert into public.messages (chat_id, user_id, role, parts, client_message_id, parent_message_id, metadata)
  values (turn.chat_id, turn.user_id, 'assistant', p_parts, turn.metadata ->> 'assistantMessageId',
          turn.user_message_id, (p_metadata - 'timingsMs') || jsonb_build_object('runId', turn.id))
  on conflict (chat_id, client_message_id) do nothing
  returning id into answer_id;
  if not found then
    raise sqlstate 'PT409' using message = 'CHAT_MESSAGE_IDEMPOTENCY_CONFLICT',
      detail = 'assistantMessageId is already bound to a message.';
  end if;

  update public.chat_runs
    set status = 'complete', assistant_message_id = answer_id, completed_at = now(),
        error_message = null, metadata = turn.metadata || p_metadata
    where id = turn.id and user_id = auth.uid() and status = 'running';
  if not found then
    raise exception 'Chat run did not complete';
  end if;
  return answer_id;
end;
$$;

revoke all on function public.begin_chat_run(uuid, uuid, text, text, text, uuid, boolean) from public, anon;
revoke all on function public.complete_chat_run(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.begin_chat_run(uuid, uuid, text, text, text, uuid, boolean) to authenticated;
grant execute on function public.complete_chat_run(uuid, jsonb, jsonb) to authenticated;
