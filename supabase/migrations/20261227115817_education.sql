-- Household access is proved with the caller's JWT, never the browser's cache scope.
-- PIN hashes and single-use invitations stay out of the PostgREST schema.
create table public.edu_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  family_id uuid not null,
  display_name text not null check (length(display_name) between 1 and 60),
  owner boolean not null default false
);
create index edu_members_family on public.edu_members(family_id);
create unique index edu_family_owner on public.edu_members(family_id) where owner;
create table public.edu_children (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null,
  name text not null check (length(name) between 1 and 60),
  goal text not null default '',
  unique(family_id, id)
);
create table private.edu_guardians (
  user_id uuid primary key references public.edu_members(user_id) on delete cascade,
  pin_hash text not null,
  failures integer not null default 0,
  retry_at timestamptz
);
create table private.edu_invites (
  family_id uuid primary key,
  code_hash bytea not null unique,
  expires_at timestamptz not null
);
create table public.edu_sessions (
  session_id uuid primary key,
  user_id uuid not null references public.edu_members(user_id) on delete cascade,
  child_id uuid not null references public.edu_children(id)
);
create index edu_sessions_user on public.edu_sessions(user_id);
create table public.edu_books (
  id text primary key,
  content jsonb not null,
  created_by uuid not null
);
create table public.edu_questions (
  id uuid not null,
  version integer not null check(version > 0),
  family_id uuid,
  status text not null check(status in ('draft','review','published','disabled','rejected')),
  content jsonb not null,
  created_by uuid,
  created_at timestamptz not null default now(),
  primary key (id, version)
);
create index edu_questions_family on public.edu_questions(family_id, id, version desc);
create table public.edu_papers (
  id uuid primary key default gen_random_uuid(),
  family_id uuid,
  title text not null,
  questions jsonb not null,
  created_by uuid not null,
  created_at timestamptz not null default now()
);
create index edu_papers_family on public.edu_papers(family_id);
create table public.edu_runs (
  id uuid primary key,
  family_id uuid not null,
  child_id uuid not null,
  paper_id uuid not null references public.edu_papers(id),
  revision integer not null default 1,
  phase text not null default 'draft' check(phase in ('draft','pending','submitted')),
  cursor_index integer not null default 0,
  answers jsonb not null default '[]',
  results jsonb not null default '[]',
  updated_at timestamptz not null default now(),
  foreign key(family_id,child_id) references public.edu_children(family_id,id)
);
create index edu_runs_child on public.edu_runs(family_id,child_id);
create table public.edu_progress (
  family_id uuid not null,
  child_id uuid not null,
  source_id text not null check(length(source_id) between 1 and 320),
  kind text not null,
  payload jsonb not null,
  revision integer not null default 1,
  updated_at timestamptz not null default now(),
  foreign key(family_id,child_id) references public.edu_children(family_id,id),
  primary key(family_id,child_id,source_id)
);

-- Only the request principal can discover their membership and current learning mode.
-- Answer keys, grades and family data are projected by Nest after this check.
do $$
declare t text;
begin
  foreach t in array array['edu_members','edu_children','edu_sessions','edu_books',
      'edu_questions','edu_papers','edu_runs','edu_progress']
  loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role',t);
    execute format('grant select, insert on public.%I to service_role',t);
  end loop;
end;
$$;
grant update on public.edu_runs, public.edu_progress to service_role;
grant delete on public.edu_members to service_role;
grant select on public.edu_members, public.edu_sessions to authenticated;
create policy edu_members_self on public.edu_members for select to authenticated
  using (user_id=(select auth.uid()) and coalesce((auth.jwt()->>'is_anonymous')::boolean,false) is false);
create policy edu_current_session on public.edu_sessions for select to authenticated
  using (user_id=(select auth.uid()) and session_id=(auth.jwt()->>'session_id')::uuid);
create view public.edu_current_questions with (security_invoker = true) as
  select distinct on (id) id, version, family_id, status, content, created_at
  from public.edu_questions order by id,version desc;
-- Draft revisions leave the last approved edition in circulation until disabled.
create view public.edu_released_questions with (security_invoker = true) as
  select distinct on (id) id, version, family_id, status, content, created_at
  from public.edu_questions where status in ('published','disabled') order by id,version desc;
revoke all on public.edu_current_questions,public.edu_released_questions from public,anon,authenticated;
grant select on public.edu_current_questions,public.edu_released_questions to service_role;

create function public.edu_scope()
returns jsonb language sql stable security invoker set search_path=''
as $$
  select jsonb_build_object('familyId',m.family_id, 'owner',m.owner, 'childId',s.child_id)
  from public.edu_members m left join public.edu_sessions s on s.user_id=m.user_id
  where m.user_id=auth.uid()
$$;

-- PIN failures must commit so a client cannot retry forever by causing rollbacks.
create function public.edu_membership(action text, name text default null, code text default null,
    pin text default null, child uuid default null)
returns text language plpgsql security definer set search_path=''
as $$
declare
  actor uuid := auth.uid();
  sid uuid := (auth.jwt()->>'session_id')::uuid;
  m public.edu_members%rowtype;
  g private.edu_guardians%rowtype;
  household uuid;
  invitation text;
begin
  if actor is null or sid is null or coalesce((auth.jwt()->>'is_anonymous')::boolean,false) then
    return 'forbidden';
  end if;
  select * into m from public.edu_members where user_id=actor for update;
  if action in ('create','join') then
    if m.user_id is not null then return 'conflict'; end if;
    if pin is null or pin !~ '^[0-9]{6}$' or name is null or length(btrim(name)) not between 1 and 60 then
      return 'invalid';
    end if;
    if action='create' then
      household := gen_random_uuid();
    else
      delete from private.edu_invites where code_hash=extensions.digest(code,'sha256')
        and expires_at>now() returning family_id into household;
      if household is null then return 'invalid'; end if;
    end if;
    insert into public.edu_members values(actor,household,btrim(name),action='create');
    insert into private.edu_guardians(user_id,pin_hash)
      values(actor,extensions.crypt(pin,extensions.gen_salt('bf',10)));
    return 'ok';
  end if;
  if m.user_id is null then return 'forbidden'; end if;
  if action='unlock' then
    select * into g from private.edu_guardians where user_id=actor for update;
    if g.retry_at>now() then return 'wait'; end if;
    if pin is null or pin !~ '^[0-9]{6}$' or g.pin_hash is null or
       extensions.crypt(pin,g.pin_hash) is distinct from g.pin_hash then
      update private.edu_guardians set failures=(failures+1)%5,
        retry_at=case when failures>=4 then now()+interval '10 minutes' end where user_id=actor;
      return 'invalid';
    end if;
    update private.edu_guardians set failures=0,retry_at=null where user_id=actor;
    delete from public.edu_sessions where session_id=sid and user_id=actor;
    return 'ok';
  end if;
  if exists(select 1 from public.edu_sessions where session_id=sid) then return 'forbidden'; end if;
  if action='learn' and exists(select 1 from public.edu_children where id=child and family_id=m.family_id) then
    insert into public.edu_sessions values(sid,actor,child);
    return 'ok';
  end if;
  if action='invite' and m.owner then
    invitation:=encode(extensions.gen_random_bytes(18),'hex');
    insert into private.edu_invites values(m.family_id,extensions.digest(invitation,'sha256'),now()+interval '24 hours')
      on conflict(family_id) do update set code_hash=excluded.code_hash,expires_at=excluded.expires_at;
    return invitation;
  end if;
  return 'forbidden';
end
$$;
revoke all on function public.edu_scope(),public.edu_membership(text,text,text,text,uuid) from public,anon;
grant execute on function public.edu_scope(),public.edu_membership(text,text,text,text,uuid) to authenticated;
notify pgrst, 'reload schema';
