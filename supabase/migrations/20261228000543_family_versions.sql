-- 家长核对的设备版本使用随机 device_id，不返回凭证或凭证摘要。
-- 先检查并锁定同一家庭，再比对版本。首次配对的并发写入由 child_id 的主键仲裁。
drop function public.edu_homework_pair(uuid,uuid,uuid,uuid,text,text);
create function public.edu_homework_pair(
    p_user uuid,p_sid uuid,p_family uuid,p_child uuid,p_hash text,p_name text,p_expected uuid)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  current_version uuid;
  next_version uuid;
begin
  perform private.edu_homework_access(p_user,p_sid,p_family,p_child,false);
  select device_id into current_version from private.edu_homework_devices
    where child_id=p_child and family_id=p_family for update;
  if current_version is distinct from p_expected then
    raise exception 'device changed' using errcode='PT409';
  end if;
  if p_hash is null then
    delete from private.edu_homework_devices where child_id=p_child and family_id=p_family;
  elsif p_expected is null then
    insert into private.edu_homework_devices(child_id,family_id,paired_by,token_hash,name)
      values(p_child,p_family,p_user,p_hash,p_name) returning device_id into next_version;
  else
    update private.edu_homework_devices
      set device_id=gen_random_uuid(),paired_by=p_user,token_hash=p_hash,name=p_name,
        paired_at=now(),last_seen_at=null
      where child_id=p_child and family_id=p_family returning device_id into next_version;
  end if;
  return jsonb_build_object('deviceVersion',next_version);
end $$;

-- 只在读取整页时裁剪。单日编辑需要原始数据，保存时用 revision 防止覆盖并发修改。
-- 孩子列表无需草稿、家长备注、提醒和图片，打印有效期由 API 用领取时间和设备版本判定。
create or replace function public.edu_homework_get(p_user uuid,p_sid uuid,p_family uuid,p_child uuid,
    p_learning boolean,p_hash text,p_date date,p_before date)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  device private.edu_homework_devices%rowtype;
  row_data record;
  entry jsonb;
  entries jsonb := '[]';
  payload_bytes int := 0;
  last_day date;
  next_before date;
begin
  device := private.edu_homework_principal(p_user,p_sid,p_family,p_child,p_learning,p_hash);
  if p_hash is not null and p_date is null then raise insufficient_privilege; end if;
  for row_data in
    select day,revision,content from private.edu_homework
      where family_id=p_family and child_id=p_child
        and (p_date is null or day=p_date) and (p_before is null or day<p_before)
        and (not p_learning or jsonb_array_length(content->'tasks')>0)
      order by day desc limit 32
  loop
    if p_learning and p_date is null then
      select jsonb_build_object('title',row_data.content->>'title','tasks',
        jsonb_agg((item-array['file','submitted','recheck','jobId','validatedAt']) ||
          case when item ? 'file' then jsonb_build_object('file',jsonb_build_object('name',item#>>'{file,name}'))
            else '{}'::jsonb end order by pos))
      into entry from jsonb_array_elements(row_data.content->'tasks') with ordinality as t(item,pos);
    else
      entry := row_data.content;
    end if;
    entry := entry || jsonb_build_object('date',row_data.day,'revision',row_data.revision);
    payload_bytes := payload_bytes + octet_length(entry::text);
    if jsonb_array_length(entries)>=31 or payload_bytes>3*1024*1024 then
      next_before := last_day;
      exit;
    end if;
    entries := entries || jsonb_build_array(entry);
    last_day := row_data.day;
  end loop;
  return jsonb_build_object('boards',entries,'deviceId',device.device_id,'nextBefore',next_before,
    'device',case when not p_learning and device.child_id is not null then
      jsonb_build_object('version',device.device_id,'name',device.name,
        'pairedAt',device.paired_at,'lastSeenAt',device.last_seen_at) end);
end $$;

-- 历史仅保存发布时可编辑的内容。恢复不会带回打勾、打印任务、回执、配对信息或旧提醒状态。
create table private.edu_homework_versions (
  family_id uuid not null,
  child_id uuid not null,
  day date not null,
  revision integer not null check(revision>0),
  published_at timestamptz,
  draft jsonb not null,
  primary key(family_id,child_id,day,revision),
  foreign key(family_id,child_id,day) references private.edu_homework(family_id,child_id,day) on delete cascade
);
alter table private.edu_homework_versions enable row level security;
revoke all on private.edu_homework_versions from public,anon,authenticated,service_role;
grant select,insert,delete on private.edu_homework_versions to service_role;

create function private.edu_homework_snapshot(content jsonb)
returns jsonb language sql immutable security invoker set search_path='' as $$
  select jsonb_build_object('title',content->>'title','source',content->>'source',
    'tasks',coalesce((select jsonb_agg((item-array[
      'done','needsReview','submitted','recheck','print','jobId','deviceId','claimedAt','validatedAt'
    ]) order by pos) from jsonb_array_elements(content->'tasks') with ordinality t(item,pos)),'[]'::jsonb),
    'reminders',coalesce((select jsonb_agg((item-'done') order by pos)
      from jsonb_array_elements(content->'reminders') with ordinality t(item,pos)),'[]'::jsonb))
$$;

-- 老数据没有可靠的发布时间，保留 null，不将已有的待核对草稿记为已发布。
insert into private.edu_homework_versions(family_id,child_id,day,revision,draft)
  select family_id,child_id,day,revision,private.edu_homework_snapshot(content)
  from private.edu_homework where content->>'title'<>'';

create function public.edu_homework_publish(p_user uuid,p_sid uuid,p_family uuid,p_child uuid,
    p_learning boolean,p_hash text,p_date date,p_revision integer,p_content jsonb,p_device uuid)
returns integer language plpgsql security invoker set search_path='' as $$
declare
  next_revision integer;
begin
  if p_learning or p_hash is not null then raise insufficient_privilege; end if;
  next_revision := public.edu_homework_save(p_user,p_sid,p_family,p_child,p_learning,
    p_hash,p_date,p_revision,p_content,p_device);
  insert into private.edu_homework_versions(family_id,child_id,day,revision,published_at,draft)
    values(p_family,p_child,p_date,next_revision,now(),private.edu_homework_snapshot(p_content));
  delete from private.edu_homework_versions where family_id=p_family and child_id=p_child and day=p_date
    and revision in (select revision from private.edu_homework_versions
      where family_id=p_family and child_id=p_child and day=p_date order by revision desc offset 20);
  return next_revision;
end $$;

create function public.edu_homework_history(p_user uuid,p_sid uuid,p_family uuid,p_child uuid,
    p_date date,p_before integer,p_exact integer)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  item record;
  versions jsonb := '[]';
  payload_bytes int := 0;
  last_revision integer;
  next_before integer;
begin
  perform private.edu_homework_access(p_user,p_sid,p_family,p_child,false);
  for item in
    select revision,published_at,draft from private.edu_homework_versions
      where family_id=p_family and child_id=p_child and day=p_date
        and (p_before is null or revision<p_before) and (p_exact is null or revision=p_exact)
      order by revision desc limit 11
  loop
    payload_bytes := payload_bytes + octet_length(item.draft::text) + 128;
    if jsonb_array_length(versions)>=10 or payload_bytes>3*1024*1024 then
      next_before := last_revision;
      exit;
    end if;
    versions := versions || jsonb_build_array(jsonb_build_object(
      'revision',item.revision,'publishedAt',item.published_at,'draft',item.draft));
    last_revision := item.revision;
  end loop;
  return jsonb_build_object('childId',p_child,'date',p_date,'versions',versions,'nextBefore',next_before);
end $$;

-- 每份打印任务只授予一次送印许可；预留至少 90 秒才允许进入提交阶段。
-- 递增 revision，防止其他设备把已经授权的任务覆盖为未授权。
create function public.edu_homework_validate(p_hash text,p_job uuid)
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
      and t.item->>'jobId'=p_job::text and t.item->>'deviceId'=device.device_id::text
    limit 1 for update of b;
  if not found or item->>'print' is distinct from 'claimed' or item ? 'validatedAt'
     or item->>'claimedAt' is null or (item->>'claimedAt')::timestamptz<=clock_timestamp()-interval '210 seconds' then
    raise exception 'print claim expired or used' using errcode='PT409';
  end if;
  update private.edu_homework set revision=revision+1,
    content=jsonb_set(content,array['tasks',idx::text,'validatedAt'],to_jsonb(clock_timestamp()))
    where family_id=device.family_id and child_id=device.child_id and day=due;
  return jsonb_build_object('ok',true);
end $$;

create or replace function public.life_home(p_user uuid,p_sid uuid,p_family uuid,p_child uuid,p_learning boolean,p_change jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  output jsonb;
  device text;
  current_version uuid;
  reports jsonb;
  commands jsonb;
begin
  perform private.edu_homework_access(p_user,p_sid,p_family,p_child,p_learning);
  if p_change->>'action'='check' and p_change->>'mode' is distinct from
    (case when p_learning then 'child' else 'parent' end) then raise insufficient_privilege; end if;
  if p_change is not null and p_change->>'action' <> 'command' then
    perform private.life_change_item(p_family,p_child,p_learning,p_change);
  end if;
  select jsonb_build_object('mode',case when p_learning then 'child' else 'parent' end,'childId',p_child,
    'items',coalesce(jsonb_agg(jsonb_build_object(
      'id',id,'text',body,'category',category,'date',due,'repeat',recurrence,
      'assigned',assigned,'done',done,'revision',revision) order by done,due,id),'[]'::jsonb))
  into output from private.life_items where family_id=p_family and child_id=p_child
    and not archived and (not p_learning or assigned) and (not done or due>=current_date-30);
  if p_learning then
    if p_change->>'action'='command' then raise insufficient_privilege; end if;
    return output;
  end if;

  select token_hash,device_id into device,current_version from private.edu_homework_devices
    where family_id=p_family and child_id=p_child for share;
  if p_change->>'action'='command' then
    if current_version is distinct from (p_change->>'deviceVersion')::uuid then
      raise exception 'device changed' using errcode='PT409';
    end if;
    if not coalesce((select allow_actions and received_at>now()-interval '3 minutes'
        from private.life_reports where child_id=p_child and device_hash=device
        order by received_at desc limit 1),false) then
      raise exception 'device unavailable' using errcode='55000';
    end if;
    update private.life_commands set status=case when status='claimed' then 'unknown' else 'expired' end
      where child_id=p_child and device_hash=device and status in ('queued','claimed')
      and coalesce(claimed_at,created_at)<now()-interval '3 minutes';
    insert into private.life_commands(id,child_id,device_hash,actor,operation)
      values((p_change->>'id')::uuid,p_child,device,p_user,p_change->>'operation');
  end if;
  select jsonb_agg(jsonb_build_object('date',day,'activeMinutes',minutes,'switches',switches,
    'homepod',homepod,'display',display,'allowActions',allow_actions,'receivedAt',received_at)
    order by received_at desc) into reports from private.life_reports
    where child_id=p_child and device_hash=device and day>=current_date-30;
  select jsonb_agg(jsonb_build_object('id',id,'action',operation,'createdAt',created_at,
    'status',case when status='claimed' and claimed_at<now()-interval '3 minutes' then 'unknown'
      when status='queued' and created_at<now()-interval '3 minutes' then 'expired' else status end)
    order by created_at desc) into commands from
    (select * from private.life_commands where child_id=p_child and device_hash=device
      order by created_at desc limit 10) latest;
  return output || jsonb_build_object('deviceVersion',current_version,'reports',coalesce(reports,'[]'::jsonb),'commands',coalesce(commands,'[]'::jsonb));
end $$;

create or replace function public.life_mac(p_hash text,p_report jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  device private.edu_homework_devices%rowtype;
  job private.life_commands%rowtype;
  result jsonb := p_report->'result';
  allowed boolean := (p_report->>'allowActions')::boolean;
  day_of date := (p_report->>'date')::date;
begin
  device := private.edu_homework_mac(p_hash);
  if device.child_id is distinct from (p_report->>'childId')::uuid then raise insufficient_privilege; end if;
  if day_of is null then
    -- 关闭日报后只补发回执，不写入活动数据，也不领取新指令。
    if result is null then raise invalid_parameter_value; end if;
    allowed := false;
    update private.life_reports set allow_actions=false
      where child_id=device.child_id and device_hash=p_hash and allow_actions;
  else
    if abs(day_of-current_date)>1 then raise invalid_parameter_value; end if;
    insert into private.life_reports(child_id,device_hash,day,minutes,switches,homepod,display,allow_actions)
      values(device.child_id,p_hash,day_of,(p_report->>'activeMinutes')::int,(p_report->>'switches')::int,
        p_report->>'homepod',p_report->>'display',allowed)
      on conflict(child_id,device_hash,day) do update set minutes=excluded.minutes,switches=excluded.switches,
        homepod=excluded.homepod,display=excluded.display,allow_actions=allowed,received_at=now();
  end if;
  delete from private.life_reports where child_id=device.child_id and day<current_date-30;
  delete from private.life_commands where child_id=device.child_id and created_at<now()-interval '31 days';
  if result is not null then
    update private.life_commands set status=case (result->>'ok')::boolean
      when true then 'succeeded' when false then 'failed' else 'unknown' end
      where child_id=device.child_id and device_hash=p_hash and status='claimed' and id=(result->>'id')::uuid;
  end if;
  update private.life_commands set status='expired'
    where child_id=device.child_id and device_hash=p_hash and status='queued'
    and (not allowed or created_at<now()-interval '3 minutes');
  if not allowed or result is not null then return jsonb_build_object('command',null); end if;
  update private.life_commands set status='claimed',claimed_at=now()
    where child_id=device.child_id and device_hash=p_hash and status='queued'
      and exists (select 1 from public.edu_members m where m.user_id=actor and m.family_id=device.family_id)
    returning * into job;
  if not found then return jsonb_build_object('command',null); end if;
  return jsonb_build_object('command',jsonb_build_object('id',job.id,'action',job.operation));
end $$;

do $$
declare
  fn regprocedure;
begin
  foreach fn in array array[
    'public.edu_homework_pair(uuid,uuid,uuid,uuid,text,text,uuid)'::regprocedure,
    'private.edu_homework_snapshot(jsonb)'::regprocedure,
    'public.edu_homework_publish(uuid,uuid,uuid,uuid,boolean,text,date,integer,jsonb,uuid)'::regprocedure,
    'public.edu_homework_history(uuid,uuid,uuid,uuid,date,integer,integer)'::regprocedure,
    'public.edu_homework_validate(text,uuid)'::regprocedure
  ] loop
    execute format('revoke all on function %s from public,anon,authenticated',fn);
    execute format('grant execute on function %s to service_role',fn);
  end loop;
end $$;
notify pgrst, 'reload schema';
