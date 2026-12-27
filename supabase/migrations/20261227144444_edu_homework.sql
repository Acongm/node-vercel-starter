-- The authenticated request first proves family membership via edu_scope() and RLS.
-- Only the Nest service may access these RPCs. Recheck the principal, child and
-- learning-mode lock in each transaction, not just when the HTTP request began.
create table private.edu_homework_devices (
  child_id uuid primary key,
  family_id uuid not null,
  device_id uuid not null default gen_random_uuid(),
  paired_by uuid not null references public.edu_members(user_id) on delete cascade,
  token_hash text unique not null check (token_hash ~ '^[0-9a-f]{64}$'),
  name text not null check(length(name) between 1 and 60),
  paired_at timestamptz not null default now(),
  last_seen_at timestamptz,
  foreign key(family_id,child_id) references public.edu_children(family_id,id) on delete cascade
);
create index edu_homework_devices_owner on private.edu_homework_devices(paired_by);
create table private.edu_homework (
  family_id uuid not null,
  child_id uuid not null,
  day date not null,
  revision integer not null default 1 check (revision>0),
  content jsonb not null check (jsonb_typeof(content->'tasks')='array'),
  primary key(family_id,child_id,day),
  foreign key(family_id,child_id) references public.edu_children(family_id,id) on delete cascade
);
-- Polling for print work should not scan prior assignments or JPEG previews.
create index edu_homework_queue on private.edu_homework(family_id,child_id,day)
  where content @> '{"tasks":[{"print":"queued"}]}'::jsonb;
alter table private.edu_homework enable row level security;
alter table private.edu_homework_devices enable row level security;
revoke all on private.edu_homework,private.edu_homework_devices from public,anon,authenticated,service_role;
grant usage on schema private to service_role;
grant select,insert,update on private.edu_homework,private.edu_homework_devices to service_role;
grant delete on private.edu_homework_devices to service_role;

-- The service role cannot read auth.sessions or lock edu_members. Keep that
-- privilege in this private assertion, never in a browser-callable endpoint.
create function private.edu_homework_access(p_user uuid,p_sid uuid,p_family uuid,p_child uuid,p_learning boolean)
returns void language plpgsql security definer set search_path='' as $$
declare
  selected_child uuid;
begin
  if (auth.jwt()->>'role') is distinct from 'service_role'
      or (auth.uid() is not null and auth.uid() is distinct from p_user)
      or p_learning is null or p_user is null or p_sid is null then
    raise insufficient_privilege;
  end if;
  perform 1 from public.edu_members where user_id=p_user and family_id=p_family for share;
  if not found then raise insufficient_privilege; end if;
  if not exists(select 1 from auth.sessions where id=p_sid and user_id=p_user
      and (not_after is null or not_after>now())) then raise insufficient_privilege; end if;
  select child_id into selected_child from public.edu_sessions where session_id=p_sid and user_id=p_user;
  if selected_child is distinct from (case when p_learning then p_child else null end)
     or not exists(select 1 from public.edu_children where family_id=p_family and id=p_child) then
    raise insufficient_privilege;
  end if;
end $$;

create function private.edu_homework_mac(p_hash text)
returns private.edu_homework_devices language plpgsql security invoker set search_path='' as $$
declare
  device private.edu_homework_devices%rowtype;
begin
  select d.* into device from private.edu_homework_devices d
    join public.edu_members m on m.user_id=d.paired_by and m.family_id=d.family_id
    where d.token_hash=p_hash for update of d;
  if not found then raise invalid_authorization_specification; end if;
  if device.last_seen_at is null or device.last_seen_at < now()-interval '30 seconds' then
    update private.edu_homework_devices set last_seen_at=now() where child_id=device.child_id;
  end if;
  return device;
end $$;

create function public.edu_homework_device_scope(p_hash text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  device private.edu_homework_devices%rowtype;
begin
  device:=private.edu_homework_mac(p_hash);
  return jsonb_build_object('familyId',device.family_id,'childId',device.child_id);
end $$;

create function public.edu_homework_pair(p_user uuid,p_sid uuid,p_family uuid,p_child uuid,p_hash text,p_name text)
returns boolean language plpgsql security invoker set search_path='' as $$
begin
  perform private.edu_homework_access(p_user,p_sid,p_family,p_child,false);
  if p_hash is null then
    delete from private.edu_homework_devices where child_id=p_child and family_id=p_family;
    return true;
  end if;
  insert into private.edu_homework_devices(child_id,family_id,paired_by,token_hash,name)
    values(p_child,p_family,p_user,p_hash,p_name)
    on conflict(child_id) do update set device_id=gen_random_uuid(),paired_by=p_user,
      token_hash=p_hash,name=p_name,paired_at=now(),last_seen_at=null;
  return true;
end $$;

create function private.edu_homework_principal(
    p_user uuid,p_sid uuid,p_family uuid,p_child uuid,p_learning boolean,p_hash text)
returns private.edu_homework_devices language plpgsql security invoker set search_path='' as $$
declare
  device private.edu_homework_devices%rowtype;
begin
  if p_hash is null then
    perform private.edu_homework_access(p_user,p_sid,p_family,p_child,p_learning);
    select * into device from private.edu_homework_devices
      where child_id=p_child and family_id=p_family for share;
  else
    device:=private.edu_homework_mac(p_hash);
    if device.child_id is distinct from p_child or device.family_id is distinct from p_family
      or p_learning then raise insufficient_privilege; end if;
  end if;
  return device;
end $$;

create function public.edu_homework_get(p_user uuid,p_sid uuid,p_family uuid,p_child uuid,
    p_learning boolean,p_hash text,p_date date,p_before date)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  device private.edu_homework_devices%rowtype;
  entries jsonb;
begin
  device:=private.edu_homework_principal(p_user,p_sid,p_family,p_child,p_learning,p_hash);
  if p_hash is not null and p_date is null then raise insufficient_privilege; end if;
  select coalesce(jsonb_agg(content||jsonb_build_object('date',day,'revision',revision)
         order by day desc),'[]'::jsonb) into entries
    from (select day,revision,content from private.edu_homework
       where family_id=p_family and child_id=p_child
         and (p_date is null or day=p_date) and (p_before is null or day<p_before)
         and (not p_learning or jsonb_array_length(content->'tasks')>0)
       order by day desc limit 32) b;
  return jsonb_build_object('boards',entries,'deviceId',device.device_id,
    'device',case when device.child_id is not null then
      jsonb_build_object('name',device.name,'pairedAt',device.paired_at,'lastSeenAt',device.last_seen_at) end);
end $$;

create function public.edu_homework_save(p_user uuid,p_sid uuid,p_family uuid,p_child uuid,
    p_learning boolean,p_hash text,p_date date,p_revision integer,p_content jsonb,p_device uuid)
returns integer language plpgsql security invoker set search_path='' as $$
declare
  device private.edu_homework_devices%rowtype;
  next_revision integer;
begin
  device:=private.edu_homework_principal(p_user,p_sid,p_family,p_child,p_learning,p_hash);
  -- A stale UI revision will not be resolved by retrying the same SQL transaction.
  if device.device_id is distinct from p_device then raise exception 'device changed' using errcode='PT409'; end if;
  if p_revision=0 then
    if p_learning then raise insufficient_privilege; end if;
    insert into private.edu_homework(family_id,child_id,day,content)
      values(p_family,p_child,p_date,p_content) returning revision into next_revision;
  else
    update private.edu_homework set content=p_content,revision=revision+1
      where family_id=p_family and child_id=p_child and day=p_date and revision=p_revision
      returning revision into next_revision;
    if not found then raise exception 'revision conflict' using errcode='PT409'; end if;
  end if;
  return next_revision;
end $$;

-- Once a claim commits, lost replies and process crashes leave a claimed job
-- for manual review. No automatic timeout puts it back into the queue.
create function public.edu_homework_claim(p_hash text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  device private.edu_homework_devices%rowtype;
  item jsonb;
  idx bigint;
  due date;
begin
  device:=private.edu_homework_mac(p_hash);
  select b.day,t.item,t.pos-1 into due,item,idx
    from private.edu_homework b cross join lateral
      jsonb_array_elements(b.content->'tasks') with ordinality as t(item,pos)
    where b.family_id=device.family_id and b.child_id=device.child_id
      and b.content @> '{"tasks":[{"print":"queued"}]}'::jsonb
      and t.item->>'print'='queued' and t.item->>'deviceId'=device.device_id::text
    order by b.day,t.pos limit 1 for update of b skip locked;
  if not found then return jsonb_build_object('job',null); end if;
  update private.edu_homework set revision=revision+1,
    content=jsonb_set(content,array['tasks',idx::text],item||jsonb_build_object('print','claimed','claimedAt',now()))
    where family_id=device.family_id and child_id=device.child_id and day=due;
  return jsonb_build_object('job',jsonb_build_object(
    'id',item->>'jobId','sha256',item#>>'{file,sha256}','name',item#>>'{file,name}'));
end $$;

create function public.edu_homework_result(p_hash text,p_job uuid,p_status text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  device private.edu_homework_devices%rowtype;
  item jsonb;
  idx bigint;
  due date;
begin
  device:=private.edu_homework_mac(p_hash);
  if p_status not in ('printed','unknown') then raise invalid_parameter_value; end if;
  select b.day,t.item,t.pos-1 into due,item,idx
    from private.edu_homework b cross join lateral
      jsonb_array_elements(b.content->'tasks') with ordinality as t(item,pos)
    where b.family_id=device.family_id and b.child_id=device.child_id
      and t.item->>'jobId'=p_job::text and t.item->>'deviceId'=device.device_id::text
    limit 1 for update of b;
  if not found then raise no_data_found; end if;
  if item->>'print'=p_status then return jsonb_build_object('ok',true); end if;
  if item->>'print'<>'claimed' then raise exception 'job is closed' using errcode='PT409'; end if;
  update private.edu_homework set revision=revision+1,
    content=jsonb_set(content,array['tasks',idx::text,'print'],to_jsonb(p_status))
    where family_id=device.family_id and child_id=device.child_id and day=due;
  return jsonb_build_object('ok',true);
end $$;

do $$
declare
  fn regprocedure;
begin
  foreach fn in array array[
    'private.edu_homework_access(uuid,uuid,uuid,uuid,boolean)'::regprocedure,
    'private.edu_homework_mac(text)'::regprocedure,
    'private.edu_homework_principal(uuid,uuid,uuid,uuid,boolean,text)'::regprocedure,
    'public.edu_homework_device_scope(text)'::regprocedure,
    'public.edu_homework_pair(uuid,uuid,uuid,uuid,text,text)'::regprocedure,
    'public.edu_homework_get(uuid,uuid,uuid,uuid,boolean,text,date,date)'::regprocedure,
    'public.edu_homework_save(uuid,uuid,uuid,uuid,boolean,text,date,integer,jsonb,uuid)'::regprocedure,
    'public.edu_homework_claim(text)'::regprocedure,
    'public.edu_homework_result(text,uuid,text)'::regprocedure
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated',fn);
    execute format('grant execute on function %s to service_role',fn);
  end loop;
end $$;
notify pgrst, 'reload schema';
