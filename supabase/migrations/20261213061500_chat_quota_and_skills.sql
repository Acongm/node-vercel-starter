-- Additive. NULL keeps legacy profile skills visible, [] explicitly clears them.
alter table public.user_settings
  add column skills jsonb check (
    skills is null or case when jsonb_typeof(skills) = 'array'
      then jsonb_array_length(skills) <= 8 else false end
  );

-- One row per hashed actor, independent of the number of Vercel instances.
create table private.chat_daily_usage (
  actor_hash text primary key check (length(actor_hash) = 64),
  quota_day date not null,
  used integer not null check (used > 0)
);
alter table private.chat_daily_usage enable row level security;
revoke all on private.chat_daily_usage from public, anon, authenticated;
grant select, insert, update on private.chat_daily_usage to service_role;

create function public.consume_chat_quota(p_actor_hash text, p_limit integer)
returns integer
language sql
security invoker
set search_path = ''
as $$
  insert into private.chat_daily_usage as usage (actor_hash, quota_day, used)
  select p_actor_hash, (statement_timestamp() at time zone 'UTC')::date, 1
  where p_limit > 0
  on conflict (actor_hash) do update
  set quota_day = excluded.quota_day,
      used = case when usage.quota_day = excluded.quota_day then usage.used + 1 else 1 end
  where usage.quota_day < excluded.quota_day
     or (usage.quota_day = excluded.quota_day and usage.used < p_limit)
  returning used;
$$;
revoke all on function public.consume_chat_quota(text, integer) from public, anon, authenticated;
grant execute on function public.consume_chat_quota(text, integer) to service_role;
