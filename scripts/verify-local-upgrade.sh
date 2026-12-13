#!/usr/bin/env bash
# The CI runner starts with an empty, local Supabase instance.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true ]]
baseline=$(mktemp -d "$RUNNER_TEMP/nest-upgrade.XXXXXX")
mkdir -p "$baseline/supabase/migrations"
cp supabase/config.toml "$baseline/supabase/"
for file in supabase/migrations/*.sql; do
  name=${file##*/}
  version=${name%%_*}
  [[ "$version" =~ ^[0-9]{14}$ ]]
  if [[ "$version" < 20261213062547 ]]; then
    cp "$file" "$baseline/supabase/migrations/"
  fi
  echo "${name%.sql}"
done > "$baseline/expected"
cut -d_ -f1 "$baseline/expected" | LC_ALL=C sort -cu

supabase start --workdir "$baseline"
db=(docker exec -i supabase_db_node-vercel-starter-local psql -XAt -U postgres -d postgres -v ON_ERROR_STOP=1)
"${db[@]}" <<'SQL'
begin;
with fixture as (
  insert into auth.users(id, email) values (gen_random_uuid(), 'migration-check@example.test')
  returning id
)
insert into public.user_settings(user_id, theme, default_prompt)
select id, 'dark', 'before migration' from fixture;
commit;
SQL

supabase migration up --local
"${db[@]}" -c "select version || '_' || name from supabase_migrations.schema_migrations order by version" > "$baseline/actual"
diff -u "$baseline/expected" "$baseline/actual"
preserved=$("${db[@]}" -c "select count(*) from public.user_settings where theme='dark' and default_prompt='before migration' and skills is null")
test "$preserved" = 1
echo "Verified ordered migrations and preserved existing settings"

# Use a prior UTC day without changing the system clock or keeping a quota fixture.
"${db[@]}" <<'SQL'
begin;
do $$
declare
  actor text := repeat(md5(gen_random_uuid()::text), 2);
begin
  insert into private.chat_daily_usage(actor_hash, quota_day, used)
  values (actor, (now() at time zone 'UTC')::date - 1, 1);
  if public.consume_chat_quota(actor, 1) is distinct from 1 then
    raise exception 'prior day quota was not reset';
  end if;
  if public.consume_chat_quota(actor, 1) is not null then
    raise exception 'daily limit was not enforced after reset';
  end if;
end $$;
rollback;
SQL
echo "Verified UTC quota reset and same-day enforcement"
