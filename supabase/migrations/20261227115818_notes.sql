-- Private notes have no relation to Portal's Git paths, KB jobs or public previews.
create table public.note_spaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 80),
  kind text not null check (kind in ('personal','team')),
  owner_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
create unique index note_personal_space on public.note_spaces(owner_id) where kind = 'personal';

-- An invitation is visible only to the owner or its recipient. Acceptance binds a permanent UUID.
create table public.note_members (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.note_spaces(id) on delete cascade,
  email text not null check (email=lower(btrim(email)) and length(email) between 3 and 254),
  user_id uuid references auth.users(id) on delete cascade,
  role text not null check (role in ('viewer','editor')),
  unique(space_id,email), unique(space_id,user_id)
);
create index note_members_user on public.note_members(user_id);
create index note_members_email on public.note_members(email) where user_id is null;

create table public.notes (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.note_spaces(id) on delete cascade,
  parent_id uuid,
  title text not null check (length(btrim(title)) between 1 and 180),
  kind text not null check (kind in ('folder','note')),
  state text not null default 'open' check (state in ('open','archive','trash')),
  revision uuid not null,
  search_text text not null,
  updated_at timestamptz not null default now(),
  unique (id,space_id),
  foreign key(parent_id,space_id) references public.notes(id,space_id)
);
create index notes_space on public.notes(space_id,updated_at desc);
create index notes_parent on public.notes(parent_id);

create table public.note_versions (
  id uuid primary key,
  note_id uuid not null references public.notes(id) on delete cascade,
  base_revision uuid,
  author_id uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  title text not null check (length(btrim(title)) between 1 and 180),
  body jsonb not null check ((body->>'type'='doc' and jsonb_typeof(body->'content')='array') is true
     and octet_length(body::text) <= 524288),
  conflict boolean not null,
  unique(note_id,id),
  foreign key(note_id,base_revision) references public.note_versions(note_id,id)
);
alter table public.notes add constraint note_revision_in_document
  foreign key (id,revision) references public.note_versions(note_id,id) deferrable initially deferred;
create index note_versions_recent on public.note_versions(note_id,created_at desc);

create table public.note_preferences (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  note_id uuid not null references public.notes(id) on delete cascade,
  favorite boolean not null default false,
  visited_at timestamptz not null default now(),
  primary key(user_id,note_id)
);
create index note_preferences_note on public.note_preferences(note_id);

-- Small inline image blobs live under exactly the same RLS as their space.
create table public.note_images (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.note_spaces(id) on delete cascade,
  media_type text not null check (media_type in ('image/jpeg','image/png','image/webp','image/gif')),
  content bytea not null check (octet_length(content) between 1 and 2097152),
  created_at timestamptz not null default now()
);
create index note_images_space on public.note_images(space_id);

create function private.note_role(target uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case when owner_id=auth.uid() then 'owner'
      else (select m.role from public.note_members m where m.space_id=target and m.user_id=auth.uid()) end
  from public.note_spaces where id=target and coalesce(auth.jwt()->>'is_anonymous','true')='false';
$$;
create function private.note_email() returns text
language sql stable security definer set search_path = '' as $$
  select lower(email) from auth.users where id=auth.uid() and email_confirmed_at is not null and not is_anonymous;
$$;
revoke all on function private.note_role(uuid),private.note_email() from public,anon;
grant execute on function private.note_role(uuid),private.note_email() to authenticated;

do $$
declare t text;
begin
  foreach t in array array['note_spaces','note_members','notes','note_versions','note_preferences','note_images'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on table public.%I from anon,authenticated,public',t);
    execute format('grant select on table public.%I to authenticated',t);
  end loop;
end $$;
grant insert (name,kind,owner_id) on public.note_spaces to authenticated;
create policy note_spaces_visible on public.note_spaces for select to authenticated
  using (private.note_role(id) is not null or (owner_id=auth.uid() and auth.jwt()->>'is_anonymous'='false'));
create policy note_spaces_create on public.note_spaces for insert to authenticated
  with check (owner_id=auth.uid() and auth.jwt()->>'is_anonymous'='false');
grant insert (space_id,email,role), update(role), delete on public.note_members to authenticated;
create policy note_view_members on public.note_members for select to authenticated
  using (private.note_role(space_id)='owner' or (user_id=auth.uid() and private.note_role(space_id) is not null)
    or (user_id is null and email=private.note_email()));
create policy note_invite on public.note_members for insert to authenticated with check (
  private.note_role(space_id)='owner' and email<>private.note_email() and user_id is null and
  exists(select 1 from public.note_spaces s where s.id=space_id and s.kind='team'));
create policy note_remove_member on public.note_members for delete to authenticated
  using (private.note_role(space_id)='owner' or user_id=auth.uid() or (user_id is null and email=private.note_email()));
create policy note_grant_role on public.note_members for update to authenticated
  using (private.note_role(space_id)='owner') with check (private.note_role(space_id)='owner');
create function public.note_accept(invitation uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare target uuid;
begin
  update public.note_members set user_id=auth.uid()
    where id=invitation and user_id is null and email=private.note_email() returning space_id into target;
  if not found then raise insufficient_privilege; end if;
  return target;
end $$;

create policy notes_visible on public.notes for select to authenticated using (private.note_role(space_id) is not null);
create policy note_versions_visible on public.note_versions for select to authenticated
  using (exists (select 1 from public.notes n where n.id=note_id));
grant insert(note_id,user_id,favorite,visited_at),update(favorite,visited_at,note_id,user_id) on public.note_preferences to authenticated;
create policy note_own_preferences on public.note_preferences for all to authenticated
  using (user_id=auth.uid() and exists (select 1 from public.notes n where n.id=note_id))
  with check (user_id=auth.uid() and exists (select 1 from public.notes n where n.id=note_id));
grant insert(space_id,media_type,content) on public.note_images to authenticated;
create policy note_images_visible on public.note_images for select to authenticated using (private.note_role(space_id) is not null);
create policy note_images_add on public.note_images for insert to authenticated with check (private.note_role(space_id) in ('owner','editor'));

-- The head and its immutable version change in one transaction. A stale edit gets its own
-- version, never replaces the head, and can be recovered even if the client closes.
create function public.note_write(target uuid, document_id uuid, expected uuid, request_id uuid,
                                 parent uuid, label text, document_kind text, document_state text, content jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  existing public.notes;
  previous public.note_versions;
  collision boolean := false;
  indexed text;
begin
  if coalesce(private.note_role(target),'') not in ('owner','editor') then raise insufficient_privilege; end if;
  -- Serialize moves within a single space, including simultaneous A -> B, B -> A.
  perform 1 from public.note_spaces where id=target for update;
  if coalesce(private.note_role(target),'') not in ('owner','editor') then raise insufficient_privilege; end if;
  select * into existing from public.notes where id=document_id and space_id=target;
  select * into previous from public.note_versions where id=request_id;
  if found then
    if previous.note_id<>document_id or previous.author_id is distinct from auth.uid() or existing.id is null
       or previous.title<>label or previous.body<>content or previous.base_revision is distinct from expected then
      raise unique_violation;
    end if;
    return jsonb_build_object('revision',existing.revision,'saved',request_id,'conflict',previous.conflict or existing.revision<>request_id);
  end if;
  if existing.id is null then
    if expected is not null then raise no_data_found; end if;
  else
    if existing.kind<>document_kind or expected is null then raise check_violation; end if;
    collision := existing.revision <> expected;
  end if;
  if parent is not null and not collision then
    if not exists(select 1 from public.notes where id=parent and space_id=target and state='open')
       or exists(with recursive ancestors as (
         select id,parent_id from public.notes where id=parent
         union all select n.id,n.parent_id from public.notes n join ancestors a on n.id=a.parent_id
       ) select 1 from ancestors where id=document_id) then raise check_violation; end if;
  end if;
  if document_state<>'open' and not collision and exists(select 1 from public.notes where parent_id=document_id and state='open')
    then raise check_violation; end if;
  indexed := label || ' ' || coalesce((select string_agg(item #>> '{}', ' ') from
    jsonb_path_query(content, 'strict $.**.text', '{}'::jsonb, true) as item), '');
  if existing.id is null then
    insert into public.notes(id,space_id,title,kind,state,revision,parent_id,search_text)
      values(document_id,target,label,document_kind,document_state,request_id,parent,indexed);
  elsif not collision then
    update public.notes set title=label,revision=request_id,parent_id=parent,search_text=indexed,
      state=document_state,updated_at=now() where id=document_id;
  end if;
  insert into public.note_versions(id,note_id,base_revision,title,body,conflict)
     values(request_id,document_id,expected,label,content,collision);
  return jsonb_build_object('revision',case when collision then existing.revision else request_id end,
    'saved',request_id,'conflict',collision);
end $$;

revoke all on function public.note_accept(uuid), public.note_write(uuid,uuid,uuid,uuid,uuid,text,text,text,jsonb)
  from public,anon,authenticated;
grant execute on function public.note_accept(uuid), public.note_write(uuid,uuid,uuid,uuid,uuid,text,text,text,jsonb)
  to authenticated;
create function public.note_stats() returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'personalSpaces',(select count(*) from public.note_spaces where kind='personal'),
    'teamSpaces',(select count(*) from public.note_spaces where kind='team'),
    'documents',(select count(*) from public.notes where kind='note'),
    'attachments',(select count(*) from public.note_images),
    'storageBytes',(select coalesce(sum(octet_length(content)),0) from public.note_images)
      + (select coalesce(sum(octet_length(body::text)),0) from public.note_versions)
  ) where auth.role()='service_role' or private.request_has_platform_secret();
$$;
revoke all on function public.note_stats() from public,authenticated,anon;
grant execute on function public.note_stats() to service_role,anon;
notify pgrst, 'reload schema';
