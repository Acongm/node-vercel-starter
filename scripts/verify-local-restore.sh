#!/usr/bin/env bash
# Only the disposable Supabase CLI instance created by this repository.
set -euo pipefail

docker exec -i supabase_db_node-vercel-starter-local bash -se <<'DB'
set -euo pipefail
umask 077
export PGUSER=supabase_admin
unset PGHOST PGHOSTADDR PGSERVICE
export PGDATABASE=postgres
scratch="restore_drill_$$"
work=$(mktemp -d)
trap 'rm -f "$work/app.dump"; rmdir "$work"' EXIT

snapshot() {
  psql -X -At -v ON_ERROR_STOP=1 -d "$1" <<'SQL'
select count(*) from auth.users;
select count(*) from public.profiles;
select count(*) from public.chats;
select count(*) from public.messages;
select count(*) from public.chat_runs;
select count(*) from public.user_settings;
select count(*) from private.chat_daily_usage;
select count(*) from public.document_versions;
select count(*) from public.kb_analysis;
select count(*) from public.sync_jobs;
select count(*) from pg_policies where schemaname in ('public', 'private');
select count(*) from pg_constraint where contype = 'f' and connamespace='public'::regnamespace;
select md5(string_agg(version, ',' order by version)) from supabase_migrations.schema_migrations;
select md5(string_agg(m.id::text || m.parts::text || r.status, ',' order by m.id))
from public.messages m join public.chats c on c.id=m.chat_id and c.user_id=m.user_id
join auth.users u on u.id=c.user_id
join public.chat_runs r on r.assistant_message_id=m.id and r.chat_id=c.id;
SQL
}
before=$(snapshot postgres)
test "$(psql -XAt -v ON_ERROR_STOP=1 -c "select count(*) from public.chat_runs where status='complete'")" -gt 0

pg_dump --format=custom --schema=public --schema=private --schema=auth \
  --schema=supabase_migrations --file="$work/app.dump" postgres
createdb --template template0 "$scratch"
trap 'dropdb "$scratch"; rm -f "$work/app.dump"; rmdir "$work"' EXIT
psql -X -v ON_ERROR_STOP=1 -d "$scratch" <<'SQL'
create schema extensions;
create extension pgcrypto with schema extensions;
create extension "uuid-ossp" with schema extensions;
SQL
pg_restore --exit-on-error --clean --if-exists --dbname="$scratch" "$work/app.dump"
after=$(snapshot "$scratch")
if [[ "$before" != "$after" ]]; then
  echo "Restored database differs from source" >&2
  exit 1
fi
echo "Restored local Auth, Chat and KB data, migration versions, policies and foreign keys in ${SECONDS}s"
DB
