-- Only Nest may invoke these functions. The authenticated session and device are
-- checked again inside the transaction by the family homework access functions.
create table private.life_items (
  id uuid primary key,
  family_id uuid not null,
  child_id uuid not null,
  body text not null check(length(body) between 1 and 300),
  category text not null check(category in ('采购','家务','携带','学校','其他')),
  due date not null,
  recurrence text not null check(recurrence in ('once','daily','weekly')),
  assigned boolean not null,
  done boolean not null default false,
  archived boolean not null default false,
  revision integer not null default 1,
  previous_id uuid unique,
  foreign key(family_id,child_id) references public.edu_children(family_id,id) on delete cascade
);
create index life_items_child on private.life_items(family_id,child_id,due);

create table private.life_reports (
  child_id uuid not null references public.edu_children(id) on delete cascade,
  device_hash text not null,
  day date not null,
  received_at timestamptz not null default now(),
  minutes int check(minutes between 0 and 1440),
  switches int check(switches between 0 and 1000000),
  homepod text not null check(homepod in ('connected','disconnected','unknown')),
  display text not null check(display in ('on','off','unknown')),
  allow_actions boolean not null default false,
  primary key(child_id,device_hash,day)
);

create table private.life_commands (
  id uuid primary key,
  child_id uuid not null references public.edu_children(id) on delete cascade,
  device_hash text not null,
  actor uuid not null references public.edu_members(user_id) on delete cascade,
  operation text not null check(operation in ('homepod-connect','restore')),
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  status text not null default 'queued' check(status in ('queued','claimed','succeeded','failed','unknown','expired'))
);
create index life_commands_device on private.life_commands(child_id,device_hash,created_at);
create index life_commands_actor on private.life_commands(actor);
create unique index life_commands_one_pending on private.life_commands(child_id,device_hash)
  where status in ('queued','claimed');

alter table private.life_items enable row level security;
alter table private.life_commands enable row level security;
alter table private.life_reports enable row level security;
revoke all on private.life_items,private.life_commands,private.life_reports from public,anon,authenticated;
grant usage on schema private to service_role;
grant select,insert,update on private.life_items,private.life_commands,private.life_reports to service_role;
grant delete on private.life_reports,private.life_commands to service_role;

create function private.life_change_item(p_family uuid,p_child uuid,p_learning boolean,p_change jsonb)
returns void language plpgsql security invoker set search_path='' as $$
declare
  item private.life_items%rowtype;
  op text := p_change->>'action';
  item_id uuid := (p_change->>'id')::uuid;
  next_day date;
begin
  if p_learning and op <> 'check' then raise insufficient_privilege; end if;
  if op='add' then
    insert into private.life_items(id,family_id,child_id,body,category,due,recurrence,assigned)
      values(item_id,p_family,p_child,p_change->>'text',p_change->>'category',
        (p_change->>'date')::date,p_change->>'repeat',(p_change->>'assigned')::boolean);
    return;
  end if;
  select * into item from private.life_items where id=item_id and family_id=p_family
    and child_id=p_child and not archived and (not p_learning or assigned) for update;
  if not found then raise insufficient_privilege; end if;
  if item.revision is distinct from (p_change->>'revision')::int then raise exception 'revision conflict' using errcode='PT409'; end if;
  if op='archive' then
    update private.life_items set archived=true, revision=revision+1 where id=item_id;
    return;
  end if;
  if op<>'check' then raise invalid_parameter_value; end if;
  if item.done=(p_change->>'done')::boolean then return; end if;
  update private.life_items set done=not done,revision=revision+1 where id=item_id;
  if item.recurrence='once' then return; end if;
  if item.done then
    -- Do not erase a later occurrence that has already been acted on.
    update private.life_items set archived=true,revision=revision+1
      where previous_id=item_id and not done and not archived;
    if not found then raise exception 'revision conflict' using errcode='PT409'; end if;
    return;
  end if;
  next_day := item.due + case when item.recurrence='daily' then 1 else 7 end;
  insert into private.life_items(id,family_id,child_id,body,category,due,recurrence,assigned,previous_id)
    values(gen_random_uuid(),p_family,p_child,item.body,item.category,next_day,item.recurrence,item.assigned,item_id)
    on conflict(previous_id) do update set archived=false,revision=private.life_items.revision+1
      where not private.life_items.done;
end $$;

create function public.life_home(p_user uuid,p_sid uuid,p_family uuid,p_child uuid,p_learning boolean,p_change jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  output jsonb;
  device text;
  reports jsonb;
  commands jsonb;
begin
  perform private.edu_homework_access(p_user,p_sid,p_family,p_child,p_learning);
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

  select token_hash into device from private.edu_homework_devices
    where family_id=p_family and child_id=p_child for share;
  if p_change->>'action'='command' then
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
  return output || jsonb_build_object('reports',coalesce(reports,'[]'::jsonb),'commands',coalesce(commands,'[]'::jsonb));
end $$;

create function public.life_mac(p_hash text,p_report jsonb)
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
  if abs(day_of-current_date)>1 then raise invalid_parameter_value; end if;
  insert into private.life_reports(child_id,device_hash,day,minutes,switches,homepod,display,allow_actions)
    values(device.child_id,p_hash,day_of,(p_report->>'activeMinutes')::int,(p_report->>'switches')::int,
      p_report->>'homepod',p_report->>'display',allowed)
    on conflict(child_id,device_hash,day) do update set minutes=excluded.minutes,switches=excluded.switches,
      homepod=excluded.homepod,display=excluded.display,allow_actions=allowed,received_at=now();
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

revoke all on function private.life_change_item(uuid,uuid,boolean,jsonb),
  public.life_home(uuid,uuid,uuid,uuid,boolean,jsonb),public.life_mac(text,jsonb) from public,anon,authenticated;
grant execute on function private.life_change_item(uuid,uuid,boolean,jsonb),
  public.life_home(uuid,uuid,uuid,uuid,boolean,jsonb),public.life_mac(text,jsonb) to service_role;
notify pgrst, 'reload schema';
