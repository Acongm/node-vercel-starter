-- Cover the composite foreign key (family_id, child_id) -> public.edu_children(family_id, id)
-- and lookups filtering by (family_id, child_id) on private.edu_homework_devices.
create index if not exists edu_homework_devices_family_child
  on private.edu_homework_devices (family_id, child_id);
