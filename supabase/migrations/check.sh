#!/usr/bin/env bash
# Applies every supabase/migrations/*.sql twice to a throwaway local Postgres and checks the
# end state. Prints `ok`. Needs Docker. Run from anywhere: bash supabase/migrations/check.sh
set -euo pipefail
dir=$(cd "$(dirname "$0")" && pwd)
name=tsl-migration-check-$$
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

docker run -d --name "$name" -e POSTGRES_PASSWORD=check postgres:17-alpine >/dev/null
# The image restarts Postgres once after init; wait until it answers over TCP.
ready=
for _ in $(seq 60); do
  docker exec "$name" pg_isready -h 127.0.0.1 -U postgres -q 2>/dev/null && { ready=1; break; }
  sleep 1
done
[ -n "$ready" ] || { echo "FAIL: postgres did not start" >&2; exit 1; }
psql() { docker exec -i -e PGOPTIONS=-cclient_min_messages=warning "$name" psql -h 127.0.0.1 -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# Supabase stand-ins plus a legacy table in public.
psql <<'SQL'
create role anon nologin; create role authenticated nologin; create role service_role nologin;
create role authenticator noinherit login; grant anon, authenticated, service_role to authenticator;
create schema auth;
create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz, is_anonymous boolean not null default false);
create function auth.uid() returns uuid language sql stable as
  $$ select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
grant usage on schema auth to anon, authenticated;
create table public.legacy_probe (id int primary key, name text);
grant select on public.legacy_probe to anon;
-- Supabase's own default for public: new functions there are executable by client roles.
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
insert into public.legacy_probe values (1, 'probe');
create table public.live (id smallint primary key default 1 check (id = 1), state jsonb not null default '{}');
insert into public.live default values;
-- Supabase Storage stand-ins: buckets, objects (RLS on, client grants as Supabase has them), foldername().
create schema storage;
create table storage.buckets (id text primary key, name text not null, public boolean default false,
  allowed_mime_types text[], file_size_limit bigint);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets (id), name text, owner uuid,
  created_at timestamptz not null default now());
alter table storage.objects enable row level security;
grant usage on schema storage to anon, authenticated;
grant select, insert, update, delete on storage.objects to anon, authenticated;
create function storage.foldername(name text) returns text[] language plpgsql as $$
declare _parts text[];
begin
  select string_to_array(name, '/') into _parts;
  return _parts[1:array_length(_parts, 1) - 1];
end $$;
-- pg_cron and pg_net stand-ins (Story 2.7): cron.schedule upserts by job name, as pg_cron does; net only needs to exist.
create schema cron;
create table cron.job (jobid bigserial primary key, jobname text unique, schedule text, command text);
create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as $$
  insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
  on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning jobid $$;
create schema net;
-- Story 6.5: 0045 needs the extensions schema; the legacy files need the realtime publication; the founder's account is a stand-in.
create schema extensions;
set client_min_messages = error;
create publication supabase_realtime;
reset client_min_messages;
-- Story 7.1: realtime.send stand-in; every broadcast lands in realtime.sent so the checks can assert topic and payload.
create schema realtime;
create table realtime.sent (id bigserial primary key, payload jsonb, event text, topic text, private boolean);
create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void language sql as
  $$ insert into realtime.sent (payload, event, topic, private) values (payload, event, topic, private) $$;
-- FT-6b: realtime.messages stand-in (Supabase's own table): private channels are authorised by its policies; clients start with select only.
create table realtime.messages (id bigserial primary key, topic text, extension text not null default 'broadcast', payload jsonb);
create function realtime.topic() returns text language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;
alter table realtime.messages enable row level security;
grant usage on schema realtime to anon, authenticated;
grant select on realtime.messages to anon, authenticated;
insert into auth.users (id, email) values ('f0f0f0f0-0000-4000-8000-000000000001', 'founder@example.test');
drop table public.live;
SQL
# The legacy TSL tables as the founder builds them on tsl-test (Season 1 import included). Their own `live` replaces the stand-in.
for f in schema.sql season1.sql 002_console.sql 003_group_order.sql; do psql < "$dir/../$f" || fail "legacy $f did not load"; done
psql -c "update public.live set state = '{}'" >/dev/null
legacy_sums() {  # row count and checksum of every legacy table except `live`; the mirror check adds it back
  for t in $(psql -c "select tablename from pg_tables where schemaname = 'public' and tablename <> 'live' order by 1"); do
    echo "$t $(psql -c "select count(*) || ' ' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') from public.$t x")"
  done
}
legacy_before=$(legacy_sums)
before=$(docker exec "$name" pg_dump -h 127.0.0.1 -U postgres -n public --restrict-key=check)
# Default ACLs are invisible to pg_dump -n; snapshot them separately.
acl_sql="select defaclrole::regrole, defaclnamespace::regnamespace, defaclobjtype, defaclacl
         from pg_default_acl where defaclnamespace not in (0, coalesce(to_regnamespace('app')::oid, 0))
         order by 1,2,3"
acl_before=$(psql -c "$acl_sql")

# 0045 (Story 6.5) has the founder's email as a placeholder; the check stands in for the SQL Editor edit.
copy_sql() { sed "s/PUT-YOUR-EMAIL-HERE/${1:-founder@example.test}/" "$dir/0045_copy_tsl_season_1.sql"; }
noticing() { docker exec -i -e PGOPTIONS=-cclient_min_messages=notice "$name" psql -h 127.0.0.1 -U postgres -v ON_ERROR_STOP=1 -qAt; }
tsl_count() { psql -c "select count(*) from app.tournament where name = 'Tamghas Super League'"; }
tsl_rows() { psql -c "select concat_ws(' ', (select count(*) from app.activity_log where tournament_id = t.id), (select count(*) from app.team where tournament_id = t.id),
  (select count(*) from app.player where tournament_id = t.id), (select count(*) from app.squad_entry where tournament_id = t.id), (select count(*) from app.staff where tournament_id = t.id),
  (select count(*) from app.draw_slot where tournament_id = t.id), (select count(*) from app.match where tournament_id = t.id), (select count(*) from app.match_event where tournament_id = t.id),
  (select count(*) from app.season where tournament_id = t.id)) from app.tournament t where t.name = 'Tamghas Super League'"; }
for pass in 1 2; do
  for f in "$dir"/*.sql; do
    [[ $f == */0045_* ]] || psql < "$f" || fail "pass $pass: $(basename "$f") did not apply"
  done
done

after=$(docker exec "$name" pg_dump -h 127.0.0.1 -U postgres -n public --restrict-key=check)
[ "$before" = "$after" ] || { diff <(echo "$before") <(echo "$after") >&2; fail "public changed"; }

q() { psql -c "$1"; }
# rm_ent <season>: the founder's deliberate removal of an entitlement (0056 locks it while the Season runs), so the lock is lifted for this one statement.
rm_ent() { q "alter table app.entitlement disable trigger entitlement_locked; delete from app.entitlement where season_id = '$1'; alter table app.entitlement enable trigger entitlement_locked" >/dev/null; }
acl_after=$(psql -c "$acl_sql")
[ "$acl_before" = "$acl_after" ] || { diff <(echo "$acl_before") <(echo "$acl_after") >&2; fail "default privileges outside app changed"; }
[ "$(q "select string_agg(defaclobjtype::text, '') from pg_default_acl where defaclnamespace = 0")" = f ] \
  || fail "unexpected global default privileges (only functions expected)"
q "create function public.chk() returns int language sql as 'select 1'" >/dev/null
for r in anon authenticated; do
  [ "$(q "select has_function_privilege('$r','public.chk()','execute')")" = t ] || fail "public function: $r cannot execute"
done
[ "$(q "select count(*) from pg_namespace where nspname='app'")" = 1 ] || fail "schema app missing"
for r in anon authenticated service_role; do
  [ "$(q "select has_schema_privilege('$r','app','usage')")" = t ] || fail "$r lacks usage on app"
done

# --- Command skeleton (Story 1.6): every app function is security definer with search_path='';
# every function not on the helper allowlist calls app.authorize, then app.claim_command.
helpers="{photo_on_air,can_upload_logo,logos_to_delete,team_returns,wipe_teams,signatures_to_delete,match_rules,int_within,is_member,season_allows,authorize,claim_command,finish_command,log_change,season_status_guard,activity_log_immutable,server_now,report_client_error,is_asset_member,lineup_violations,sponsor_invalid,organisers,lock_membership,invite_preview,granted_team,registration_form,conflict,registration_rules,registration_terms,can_upload_scan,can_upload_signature,registration_eligibility,eligibility_invalid,can_use_photo,can_read_scan,scans_to_delete,scans_deleted,grace_window,link_closes_at,file_queued,photos_to_delete,files_deleted,draw_slots,standings_calc,standings,match_resolve,match_sides,match_going_live,match_freeze_check,start_check,finish_check,actor_name,scorer_allows,scorer_status,console_reads,console_match,scorer_matches,match_score,clock_step,match_goal_score,goal_step,on_pitch,event_step,sub_chain_ok,result_check,holds_scoring,period_limit_ms,holder_label,move_scoring,scoring_state,takeover_requests,season_top_scorers,player_root,same_person_candidates,player_history,entitlement_tournament,overlay_refresh,overlay_after,overlay_new_tournament,overlay_by_key,overlay_link,scene_key,scene_holder,scene_denied,live_scene,stream_sponsors,layout_valid,season_paid,payment_confirmed,payment_failed,payment_set_ref,payment_reversed,deliver_custom_template,entitlement_locked,entitlement_truncate_locked,live_state_scene_reset,is_platform_admin,template_layout_valid,template_designs,template_design_for,am_platform_admin,template_requests,match_scorer_record,scorer_pack,scored_matches,walkover_step,match_walkover_clear,public_name,public_page,public_page_link,photo_consent_name_guard,public_live_state,public_live_refresh,public_live_after,public_live,apply_link,apply_info}"
skeleton="select coalesce(string_agg(proname, ', ' order by proname), '') from pg_proc
  where pronamespace = 'app'::regnamespace and (not prosecdef
    or not coalesce(proconfig, '{}') @> array['search_path=\"\"']
    or (proname <> all ('$helpers'::name[]) and not (strpos(prosrc, 'app.authorize(') > 0
        and strpos(prosrc, 'app.authorize(') < strpos(prosrc, 'app.claim_command('))))"
bad=$(q "$skeleton"); [ -z "$bad" ] || fail "command skeleton: $bad"
q "create function app.probe_cmd() returns int language plpgsql security definer set search_path = ''
   as \$\$ begin perform app.authorize(null, 'x', '{}'); return 1; end \$\$" >/dev/null
[ "$(q "$skeleton")" = probe_cmd ] || fail "skeleton check did not name a command without claim_command"
q "drop function app.probe_cmd()" >/dev/null
body="as \$\$ begin perform app.authorize(null, 'x', '{}'); perform app.claim_command(null, null); return 1; end \$\$"
q "create function app.probe_invoker() returns int language plpgsql security invoker set search_path = '' $body" >/dev/null
q "create function app.probe_no_path() returns int language plpgsql security definer $body" >/dev/null
[ "$(q "$skeleton")" = "probe_invoker, probe_no_path" ] || fail "skeleton check did not name invoker / no search_path functions"
q "drop function app.probe_invoker(); drop function app.probe_no_path()" >/dev/null

# --- Commands, Activity log, RLS (Story 1.6). A and B verified, U unverified.
A=aaaaaaaa-0000-4000-8000-000000000001 B=bbbbbbbb-0000-4000-8000-000000000002 U=cccccccc-0000-4000-8000-000000000003
T1=11111111-0000-4000-8000-000000000001 S1=21111111-0000-4000-8000-000000000001
T2=11111111-0000-4000-8000-000000000002 S2=21111111-0000-4000-8000-000000000002
T3=11111111-0000-4000-8000-000000000003 S3=21111111-0000-4000-8000-000000000003
cmd() { printf '%08d-0000-4000-8000-000000000000' "$1"; }
q "insert into auth.users values ('$A','a@x.test',now()), ('$B','b@x.test',now()), ('$U','u@x.test',null)" >/dev/null
# as <user|anon> <sql>: runs sql as that client inside one transaction.
as() {
  local claims=; [ "$1" = anon ] || claims="set local request.jwt.claims to '{\"sub\":\"$1\"}';"
  psql <<<"begin; set local role $([ "$1" = anon ] && echo anon || echo authenticated); $claims $2; commit;"
}
create() { as "$1" "select app.create_tournament('$(cmd "$2")', '$3', '$4', '$5')"; }
code() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end
                  from app.create_tournament('$(cmd "$2")', '$3', '$4', '$5') r"; }
counts="select (select count(*) from app.tournament)||'/'||(select count(*) from app.season)||'/'||(select count(*) from app.activity_log)"

r1=$(create $A 1 $T1 $S1 'Gulmi Cup')
[ "$(q "select ('$r1'::jsonb->>'ok')||('$r1'::jsonb->>'version')")" = true1 ] || fail "create: $r1"
[ "$(q "select count(*) from app.organiser_membership where tournament_id='$T1' and user_id='$A'")" = 1 ] || fail "create: no membership"
[ "$(q "select status||version||number from app.season where id='$S1' and tournament_id='$T1'")" = setup11 ] || fail "create: Season 1 not setup v1"
[ "$(q "select count(*)||'/'||count(*) filter (where actor='$A' and command_id='$(cmd 1)') from app.activity_log where tournament_id='$T1'")" = 3/3 ] \
  || fail "create: activity log rows lack actor/command_id"
[ "$(q "select string_agg(table_name||':'||op, ',' order by id) from app.activity_log")" = tournament:insert,organiser_membership:insert,season:insert ] || fail "create: log rows"
[ "$(create $A 1 $T1 $S1 'Gulmi Cup')" = "$r1" ] || fail "repeat: different result"
[ "$(q "$counts")" = 1/1/3 ] || fail "repeat: wrote again"

before=$(q "$counts")
[ "$(code $U 2 $T2 $S2 'Unverified Cup')" = email_not_verified ] || fail "unverified: not refused"
[ "$(q "select count(*) from app.command_result where actor='$U'")" = 0 ] || fail "unverified: command_result row written"
out=$(as anon "select app.create_tournament('$(cmd 3)', '$T2', '$S2', 'Anon Cup')" 2>&1 || true)
[[ $out == *"permission denied for function create_tournament"* ]] || fail "anon: can execute create_tournament: $out"
[ "$(code $A 4 $T2 $S2 '')" = name_invalid ] || fail "bad name: empty accepted"
[ "$(code $A 5 $T2 $S2 "$(printf 'x%.0s' $(seq 81))")" = name_invalid ] || fail "bad name: 81 chars accepted"
[ "$(code $A 10 $T2 $S2 $'\t\n ')" = name_invalid ] || fail "bad name: whitespace-only accepted"
[ "$(code $B 6 $T1 $S2 'Stolen Cup')" = already_exists ] || fail "reused tournament_id: not refused"
[ "$(code $B 7 $T3 $S1 'Stolen Season')" = already_exists ] || fail "reused season_id: not refused"
[ "$(q "$counts")" = "$before" ] || fail "refused commands wrote rows"
[ "$(q "select name from app.tournament where id='$T1'")|$(q "select string_agg(user_id::text, ',') from app.organiser_membership")" = "Gulmi Cup|$A" ] \
  || fail "reused id: A's rows changed"
q "insert into app.command_result (actor, command_id) values ('$A', '$(cmd 8)')" >/dev/null
[ "$(q "select app.claim_command('$A', '$(cmd 8)')->>'code'")" = in_progress ] || fail "claim_command: pending row not in_progress"

# Cross-tenant: B (member of T2 only) sees no row mentioning A or T1 in any app table or view,
# and every client write on every table is denied.
[ "$(code $B 9 $T2 $S2 'B Cup')" = ok ] || fail "B could not create"
[ "$(as $A "select count(*) from app.tournament where id='$T1'")|$(as $A "select count(*) from app.activity_log where tournament_id='$T1'")" = 1\|3 ] || fail "A cannot read own rows"
for who in $B anon; do
  as "$who" "do \$\$ declare t text; c text; n int; begin
    for t in select relname from pg_class where relnamespace = 'app'::regnamespace and relkind in ('r','v','m','p') loop
      begin
        execute format('select count(*) from app.%I x where to_jsonb(x)::text ~ %L', t, '$A|$T1') into n;
        if n > 0 then raise exception 'leak: % sees % A rows in %', current_user, n, t; end if;
      exception when insufficient_privilege then null;
      end;
      select attname into c from pg_attribute where attrelid = ('app.'||t)::regclass and attnum > 0 and attidentity = '' order by attnum limit 1;
      foreach c in array array[format('insert into app.%I default values', t),
          format('update app.%I set %I = %I', t, c, c), format('delete from app.%I', t)] loop
        begin
          execute c;
          raise exception 'write allowed: % on %', current_user, c;
        -- object_not_in_prerequisite_state: a view that can't be written at all (player_photo_public).
        exception when insufficient_privilege or object_not_in_prerequisite_state then null;
        end;
      end loop;
    end loop; end \$\$" || fail "cross-tenant check as $who"
done

# Activity log is append-only for every role.
for stmt in "update app.activity_log set reason = 'x'" "delete from app.activity_log" "truncate app.activity_log"; do
  ! q "$stmt" >/dev/null 2>&1 || fail "postgres could: $stmt"
  ! as $A "$stmt" >/dev/null 2>&1 || fail "authenticated could: $stmt"
done
[ "$(q "select count(*)||'/'||count(reason) from app.activity_log")" = 6/0 ] || fail "activity log changed"

# Personal fields are logged by name only.
q "create table app.probe_person (id uuid primary key, tournament_id uuid, email text, phone text, nick text);
   create trigger log_change after insert on app.probe_person for each row execute function app.log_change('tournament_id', '{email,phone}');
   insert into app.probe_person values ('$S3', '$T3', 'kid@x.test', '98000', 'Ram');
   drop table app.probe_person" >/dev/null
[ "$(q "select (after->>'email')||(after->>'phone')||(after->>'nick') from app.activity_log where row_id='$S3'")" = emailphoneRam ] || fail "personal fields logged"
# Every tenant table (tournament, or any table with tournament_id except the log itself) declares its personal fields on
# its log_change trigger (second argument, real columns only); a trigger without the declaration refuses to log.
decl_sql=$(cat <<'SQL'
select coalesce(string_agg(c.relname, ', ' order by c.relname), '') from pg_class c
where c.relnamespace = 'app'::regnamespace and c.relkind in ('r', 'p') and c.relname not in ('activity_log', 'overlay_state', 'public_page_key')  -- overlay_state is derived, never logged (it would put the key and every score into the log); public_page_key holds a key
  and (c.relname = 'tournament' or exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tournament_id' and not a.attisdropped))
  and not exists (select 1 from pg_trigger t where t.tgrelid = c.oid and t.tgfoid = 'app.log_change'::regproc and t.tgnargs = 2
    and not exists (select 1 from unnest((string_to_array(encode(t.tgargs, 'escape'), '\000'))[2]::text[]) f
      where not exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = f and not a.attisdropped)))
SQL
)
undeclared=$(psql <<<"$decl_sql")
[ -z "$undeclared" ] || fail "tenant tables without a personal-field declaration: $undeclared"
[ "$(q "select string_agg(c.relname || '=' || (string_to_array(encode(t.tgargs, 'escape'), '\\000'))[2], ' ' order by c.relname) from pg_trigger t join pg_class c on c.oid = t.tgrelid
         where t.tgfoid = 'app.log_change'::regproc and (string_to_array(encode(t.tgargs, 'escape'), '\\000'))[2] <> '{}'")" \
  = 'eligibility_record={document_number,scan_path,scan_name} organiser_invite={email,token} photo_consent={given_by,name_given_by} player={date_of_birth,photo_path} staff={photo_path} team={applied_contact,contact_phone,contact_email} terms_acceptance={signer_name,signature_path}' ] || fail "personal-field declarations changed"
q "create table app.probe_a (id uuid primary key, tournament_id uuid, x text);
   create trigger log_change after insert on app.probe_a for each row execute function app.log_change('tournament_id');
   create table app.probe_b (id uuid primary key, tournament_id uuid, x text);
   create trigger log_change after insert on app.probe_b for each row execute function app.log_change('tournament_id', '{y}');
   create table app.probe_c (id uuid primary key, tournament_id uuid)" >/dev/null
undeclared=$(psql <<<"$decl_sql")
[ "$undeclared" = 'probe_a, probe_b, probe_c' ] || fail "declaration check did not name the probes: $undeclared"
! q "insert into app.probe_a values ('$S3', '$T3', 'x')" >/dev/null 2>&1 || fail "log_change logged without a declaration"
q "drop table app.probe_a, app.probe_b, app.probe_c" >/dev/null

# Season rule.
S9=29999999-0000-4000-8000-000000000009
q "insert into app.season (id, tournament_id, number, status) values ('$S9', '$T1', 2, 'started')" >/dev/null
! q "update app.season set status = 'started' where id = '$S1'" >/dev/null 2>&1 || fail "season: setup -> started allowed"
q "update app.season set status = 'registration' where id = '$S1'" >/dev/null || fail "season: setup -> registration refused"
q "update app.season set status = 'setup' where id = '$S1'" >/dev/null 2>&1 && fail "season: registration -> setup allowed"
q "update app.season set status = 'registration' where id = '$S1'" >/dev/null || fail "season: same status refused"
[ "$(q "select app.season_allows('$S9', 'edit_setup')")" = season_started ] || fail "season_allows on started"
[ "$(q "select coalesce(app.season_allows('$S1', 'edit_setup'), 'null')")" = null ] || fail "season_allows on registration"
[ "$(q "select app.authorize('$A', 'edit_setup', '{\"season_id\":\"$S9\"}')")" = season_started ] || fail "authorize: season rule"
[ "$(q "select app.authorize('$B', 'edit_setup', '{\"season_id\":\"$S1\"}')")" = not_authorized ] || fail "authorize: non-member"
[ "$(q "select app.authorize(null, 'create_tournament', '{}')")" = not_signed_in ] || fail "authorize: not signed in"

# --- Hand-back (Story 1.7 B): discard_command is logged; non-members are refused; a discard outside any
# Tournament is visible only to its actor; the clock and error-report helpers are callable by anon.
T4=11111111-0000-4000-8000-000000000004
discard() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end
                     from app.discard_command('$(cmd "$2")', '$3', 'create_tournament', '$4', '$5') r"; }
D1=d1111111-0000-4000-8000-000000000001 D2=d2222222-0000-4000-8000-000000000002 D3=d3333333-0000-4000-8000-000000000003
D4=d4444444-0000-4000-8000-000000000004 D5=d5555555-0000-4000-8000-000000000005
[ "$(discard $A 20 $D1 $S1 name_invalid)" = ok ] || fail "discard: not ok"
[ "$(q "select tournament_id||'/'||actor||'/'||reason from app.discarded_command where id='$D1'")" = "$T1/$A/name_invalid" ] || fail "discard: row"
[ "$(q "select count(*) from app.activity_log where table_name='discarded_command' and row_id='$D1'
        and tournament_id='$T1' and actor='$A' and command_id='$(cmd 20)' and reason='name_invalid'")" = 1 ] || fail "discard: not logged"
[ "$(discard $A 20 $D1 $S1 name_invalid)|$(q "select count(*) from app.discarded_command")" = ok\|1 ] || fail "discard: repeat wrote again"
[ "$(discard $U 23 $D2 global kept_theirs)" = email_not_verified ] || fail "discard: unverified not refused"
[ "$(q "select count(*) from app.discarded_command where actor='$U'")" = 0 ] || fail "discard: unverified wrote a row"
# B scoping A's Tournament or Season, or an unknown id: ok, logged without a Tournament, visible only to B.
[ "$(discard $B 21 $D2 $T1 kept_theirs)|$(discard $B 22 $D3 $S1 kept_theirs)" = ok\|ok ] || fail "discard: non-member scope not ok"
[ "$(q "select count(*) from app.discarded_command where actor='$B' and tournament_id is null and id in ('$D2','$D3')")" = 2 ] \
  || fail "discard: non-member scope got a tournament"
[ "$(as $A "select count(*) from app.discarded_command where actor='$B'")|$(as $A "select count(*) from app.activity_log where row_id in ('$D2','$D3')")" = 0\|0 ] \
  || fail "discard: A sees B's discards on A's tournament"
[ "$(as $B "select count(*) from app.discarded_command")|$(as $B "select count(*) from app.activity_log where row_id in ('$D2','$D3')")" = 2\|2 ] \
  || fail "discard: B cannot read own null-tournament rows"
[ "$(as $B "select count(*) from app.discarded_command where actor='$A'")|$(as $B "select count(*) from app.activity_log where row_id='$D1'")" = 0\|0 ] \
  || fail "discard: B sees A's discards"
[ "$(discard $A 24 $D4 $T4 name_invalid)" = ok ] || fail "discard: never-created tournament not ok"
[ "$(q "select coalesce(tournament_id::text, 'null') from app.discarded_command where id='$D4'")" = null ] || fail "discard: unknown scope got a tournament"
[ "$(as $A "select count(*) from app.discarded_command where id='$D4'")|$(as $A "select count(*) from app.activity_log where row_id='$D4'")" = 1\|1 ] \
  || fail "discard: actor cannot read own null-tournament rows"
# B pre-claiming A's discarded id does not block A's own discard of it.
[ "$(discard $B 26 $D5 global kept_theirs)|$(discard $A 27 $D5 $S1 kept_theirs)" = ok\|ok ] || fail "discard: same id by two actors"
[ "$(q "select string_agg(actor||':'||coalesce(tournament_id::text, 'null'), ',' order by actor) from app.discarded_command where id='$D5'")" = "$A:$T1,$B:null" ] \
  || fail "discard: A's row missing after B used the same id"
[ "$(as $A "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.discard_command('$(cmd 28)', null, 'x', 'global', 'x') r")" = request_failed ] \
  || fail "discard: null discarded_id not refused"
out=$(as anon "select app.discard_command('$(cmd 25)', '$D2', 'x', 'global', 'x')" 2>&1 || true)
[[ $out == *"permission denied for function discard_command"* ]] || fail "anon: can execute discard_command: $out"
for who in anon $A; do
  [ "$(as $who "select abs(extract(epoch from app.server_now() - now())) < 5")" = t ] || fail "server_now as $who"
  as $who "select app.report_client_error('1.0', '/t/:id', 'Error', repeat('x', 500), 'assets/index.js:1')" >/dev/null || fail "report_client_error as $who"
done

# --- Wizard step 1 (Story 1.8): branding with versions and the conflict envelope, setup_step, Storage policies.
# T1 is A's (version 1), T2 is B's; S1 is in registration (setup still editable), S9 started.
brand() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end
                   from app.set_tournament_branding('$(cmd "$2")', '$3', $4, $5) r"; }
[ "$(q "select version||brand_primary||brand_secondary||coalesce(logo_path, 'null') from app.tournament where id='$T1'")" = '1#0a1a3f#f58220null' ] \
  || fail "branding: defaults"
r=$(as $A "select app.set_tournament_branding('$(cmd 30)', '$T1', 1, name => ' Gulmi Cup 2 ', brand_primary => '#1B5E20')")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = true2 ] || fail "branding: not ok with version 2: $r"
[ "$(q "select version||name||brand_primary||brand_secondary from app.tournament where id='$T1'")" = '2Gulmi Cup 2#1b5e20#f58220' ] \
  || fail "branding: not applied or version not bumped"
[ "$(q "select count(*) from app.activity_log where table_name='tournament' and op='update' and command_id='$(cmd 30)' and actor='$A'")" = 1 ] \
  || fail "branding: not logged"
[ "$(brand $A 30 $T1 1 "name => 'Again'")|$(q "select version from app.tournament where id='$T1'")" = ok\|2 ] || fail "branding: repeat wrote again"
r=$(as $A "select app.set_tournament_branding('$(cmd 31)', '$T1', 1, brand_secondary => '#000000')")
[ "$(q "select r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'name', r->'conflict'->'current'->>'brand_primary',
         r->'conflict'->'current'->>'brand_secondary', coalesce(r->'conflict'->'current'->>'logo_path', 'null'), r->'conflict'->>'changed_by',
         (r->'conflict'->>'changed_at')::timestamptz is not null from (select '$r'::jsonb r) x")" = 'version_conflict|2|Gulmi Cup 2|#1b5e20|#f58220|null|a|t' ] \
  || fail "branding: conflict envelope: $r"
[ "$(q "select version||brand_secondary from app.tournament where id='$T1'")" = '2#f58220' ] || fail "branding: stale version wrote"
[ "$(brand $B 32 $T1 2 "name => 'Stolen'")" = not_authorized ] || fail "branding: non-member not refused"
[ "$(brand $A 33 $T1 2 "brand_primary => 'red'")" = colour_invalid ] || fail "branding: bad colour"
[ "$(brand $A 34 $T1 2 "brand_secondary => '#12345g'")" = colour_invalid ] || fail "branding: bad hex"
[ "$(brand $A 35 $T1 2 "logo_path => '$T2/logo.webp'")" = logo_invalid ] || fail "branding: other tournament's logo path"
[ "$(brand $A 36 $T1 2 "logo_path => 'logo.webp'")" = logo_invalid ] || fail "branding: logo path outside a folder"
[ "$(brand $A 37 $T1 2 "logo_path => '$T1/../x.webp'")" = logo_invalid ] || fail "branding: logo path with .."
[ "$(brand $A 38 $T1 2 "name => '  '")" = name_invalid ] || fail "branding: blank name"
[ "$(q "select version from app.tournament where id='$T1'")" = 2 ] || fail "branding: refusals wrote"
[ "$(brand $A 39 $T1 2 "logo_path => '$T1/logo-1.webp'")|$(q "select version||logo_path from app.tournament where id='$T1'")" = "ok|3$T1/logo-1.webp" ] \
  || fail "branding: logo"
[ "$(brand $A 40 $T1 3 "logo_path => ''")|$(q "select version||coalesce(logo_path, 'null') from app.tournament where id='$T1'")" = 'ok|4null' ] \
  || fail "branding: remove logo"
out=$(as anon "select app.set_tournament_branding('$(cmd 41)', '$T1', 4)" 2>&1 || true)
[[ $out == *"permission denied for function set_tournament_branding"* ]] || fail "anon: can execute set_tournament_branding: $out"

step() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.set_setup_step('$(cmd "$2")', '$3', $4) r"; }
sv() { q "select setup_step||'/'||version from app.season where id='$S1'"; }
v0=$(q "select version from app.season where id='$S1'")
[ "$(step $A 50 $S1 1)|$(sv)" = "ok|1/$v0" ] || fail "setup_step: 1 (or bumped the Season version)"
[ "$(step $A 51 $S1 0)|$(sv)" = "ok|1/$v0" ] || fail "setup_step: went back"
[ "$(step $A 53 $S1 3)|$(sv)" = "ok|3/$v0" ] || fail "setup_step: 3"
[ "$(step $A 54 $S1 8)|$(step $A 55 $S1 -1)" = step_invalid\|step_invalid ] || fail "setup_step: out of range"
[ "$(step $A 56 $S9 1)" = season_started ] || fail "setup_step: started season"
[ "$(step $B 57 $S1 5)|$(sv)" = "not_authorized|3/$v0" ] || fail "setup_step: non-member"
# Branding stays editable once a Season has started (T1's Season 2, S9, is started).
[ "$(q "select status from app.season where tournament_id='$T1' and number=2")" = started ] || fail "branding: no started season to test with"
[ "$(brand $A 58 $T1 4 "brand_secondary => '#222222'")|$(q "select brand_secondary from app.tournament where id='$T1'")" = 'ok|#222222' ] \
  || fail "branding: refused after the season started"

# --- Wizard steps 2 and 3 (Story 1.9): rules and dates with versions, the conflict envelope and date order.
rules() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end
                   from app.set_season_rules('$(cmd "$2")', '$3', $4, $5) r"; }
dates() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end
                   from app.set_season_dates('$(cmd "$2")', '$3', $4, $5) r"; }
sver() { q "select version from app.season where id='$S1'"; }
v=$(sver)
[ "$(q "select description||rules||photo_consent||coalesce(starts_on::text, 'null') from app.season where id='$S1'")" = null ] || fail "season: defaults"
r=$(as $A "select app.set_season_rules('$(cmd 60)', '$S1', $v, rules => 'Fair play.', photo_consent => 'Photos may be posted.')")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = "true$((v + 1))" ] || fail "rules: not ok with version: $r"
[ "$(q "select version||'|'||description||'|'||rules||'|'||photo_consent from app.season where id='$S1'")" = "$((v + 1))||Fair play.|Photos may be posted." ] \
  || fail "rules: not applied"
[ "$(q "select count(*) from app.activity_log where table_name='season' and op='update' and command_id='$(cmd 60)' and actor='$A'")" = 1 ] \
  || fail "rules: not logged"
[ "$(rules $A 60 $S1 $v "rules => 'Again'")|$(sver)" = "ok|$((v + 1))" ] || fail "rules: repeat wrote again"
r=$(as $A "select app.set_season_rules('$(cmd 61)', '$S1', $v, description => 'Stale')")
[ "$(q "select r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'rules', r->'conflict'->'current'->>'photo_consent',
         r->'conflict'->>'changed_by' from (select '$r'::jsonb r) x")" = "version_conflict|$((v + 1))|Fair play.|Photos may be posted.|a" ] \
  || fail "rules: conflict envelope: $r"
v=$((v + 1))
[ "$(rules $B 62 $S1 $v "rules => 'Stolen'")" = not_authorized ] || fail "rules: non-member not refused"
[ "$(rules $A 63 $S1 $v "rules => repeat('x', 10001)")" = text_too_long ] || fail "rules: too long"
[ "$(rules $A 64 $S9 1 "rules => 'x'")" = season_started ] || fail "rules: started season"
[ "$(rules $A 65 $S1 $v "description => ''")|$(sver)" = "ok|$((v + 1))" ] || fail "rules: empty description"
v=$((v + 1))
[ "$(dates $A 70 $S1 $v "starts_on => '2026-10-31', ends_on => '2026-11-14', registration_deadline => '2026-10-20'")" = ok ] || fail "dates: not ok"
v=$((v + 1))
[ "$(q "select version||' '||starts_on||' '||ends_on||' '||registration_deadline from app.season where id='$S1'")" = "$v 2026-10-31 2026-11-14 2026-10-20" ] \
  || fail "dates: not applied"
[ "$(dates $A 71 $S1 $v "registration_deadline => '2026-11-01'")" = deadline_after_start ] || fail "dates: deadline after start"
[ "$(dates $A 72 $S1 $v "starts_on => '2026-10-19'")" = deadline_after_start ] || fail "dates: start moved before the deadline"
[ "$(dates $A 73 $S1 $v "ends_on => '2026-10-30'")" = end_before_start ] || fail "dates: end before start"
[ "$(dates $A 74 $S1 $v "registration_deadline => '2026-10-31'")|$(sver)" = "ok|$((v + 1))" ] || fail "dates: deadline on the start day"
r=$(as $A "select app.set_season_dates('$(cmd 75)', '$S1', $v, ends_on => '2026-12-01')")
[ "$(q "select r->>'code', r->'conflict'->'current'->>'starts_on', r->'conflict'->'current'->>'registration_deadline' from (select '$r'::jsonb r) x")" \
  = 'version_conflict|2026-10-31|2026-10-31' ] || fail "dates: conflict envelope: $r"
[ "$(dates $B 76 $S1 $((v + 1)) "ends_on => '2026-12-01'")" = not_authorized ] || fail "dates: non-member not refused"
! q "update app.season set ends_on = '2026-10-01' where id='$S1'" >/dev/null 2>&1 || fail "dates: check constraint missing"
! q "update app.season set registration_deadline = '2026-11-01' where id='$S1'" >/dev/null 2>&1 || fail "dates: deadline check constraint missing"
[ "$(dates $A 79 $S9 1 "ends_on => '2026-12-01'")" = season_started ] || fail "dates: started season"
for f in "set_season_rules('$(cmd 77)', '$S1', 1)" "set_season_dates('$(cmd 78)', '$S1', 1)"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done

# --- Season venue (Story 5.1): optional, 1 to 80 characters, editable before and after start, trimmed, blank clears.
venue() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.set_season_venue('$(cmd "$2")', '$3', $4, $5) r"; }
v=$(sver)
[ "$(venue $A 3900 $S1 $v "'  Tamghas Futsal Arena '")|$(q "select venue||'|'||version from app.season where id='$S1'")" = "ok|Tamghas Futsal Arena|$((v + 1))" ] || fail "venue: not set and trimmed"
[ "$(q "select count(*) from app.activity_log where table_name='season' and op='update' and command_id='$(cmd 3900)' and actor='$A'")" = 1 ] || fail "venue: not logged"
[ "$(venue $A 3900 $S1 $v "'Again'")|$(sver)" = "ok|$((v + 1))" ] || fail "venue: repeat wrote again"
r=$(as $A "select app.set_season_venue('$(cmd 3901)', '$S1', $v, 'Stale')")
[ "$(q "select r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'venue' from (select '$r'::jsonb r) x")" = "version_conflict|$((v + 1))|Tamghas Futsal Arena" ] || fail "venue: conflict envelope: $r"
v=$((v + 1))
[ "$(venue $A 3902 $S1 $v "repeat('x', 81)")|$(venue $A 3903 $S1 $v "E'bad\\x01'")|$(venue $B 3904 $S1 $v "'Stolen'")" = "venue_invalid|venue_invalid|not_authorized" ] || fail "venue: too long, control character or non-member"
[ "$(venue $A 3905 $S1 $v "repeat('x', 80)")" = ok ] || fail "venue: 80 characters refused"
v=$((v + 1))
[ "$(venue $A 3906 $S1 $v "'   '")|$(q "select coalesce(venue, 'none') from app.season where id='$S1'")" = "ok|none" ] || fail "venue: blank did not clear"
! q "update app.season set venue = '' where id='$S1'" >/dev/null 2>&1 || fail "venue: check constraint missing"
[ "$(venue $A 3907 $S9 1 "'Started venue'")|$(q "select venue from app.season where id='$S9'")" = "ok|Started venue" ] || fail "venue: refused after the Season started"
[ "$(dates $A 3908 $S9 2 "ends_on => '2026-12-01'")" = season_started ] || fail "venue: dates unlocked after start"
out=$(as anon "select app.set_season_venue('$(cmd 3909)', '$S1', 1, 'x')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute set_season_venue: $out"

# --- Wizard step 4 (Story 1.10): Format presets from one table, Match settings with versions and range checks.
ms() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end
                from app.set_match_settings('$(cmd "$2")', '$3', $4, $5) r"; }
setting_cols="format_preset, periods, period_minutes, clock, half_time_minutes, extra_time, extra_time_periods, extra_time_minutes,
  shootout, substitutions, max_substitutions, foul_warning, timeouts_per_period, power_play_minutes"
settings() { q "select concat_ws(' ', $setting_cols) from app.season where id='$1'"; }
[ "$(q "select string_agg(key||':'||confirmed||':'||futsal_rules, ',' order by sort) from app.format_preset")" \
  = 'futsal:true:true,5-a-side:false:false,7-a-side:false:false,11-a-side:false:false,custom:true:true' ] || fail "presets: rows"
[ "$(q "select count(*) from (select periods, period_minutes, clock, half_time_minutes, extra_time, extra_time_periods, extra_time_minutes,
        shootout, substitutions, max_substitutions, foul_warning, timeouts_per_period, power_play_minutes
        from app.format_preset where key in ('futsal', 'custom') group by 1,2,3,4,5,6,7,8,9,10,11,12,13) x")" = 1 ] || fail "presets: custom differs from futsal"
[ "$(as $B "select count(*) from app.format_preset")" = 5 ] || fail "presets: not readable by a signed-in client"
v=$(sver)
[ "$(settings $S1)" = '' ] || fail "settings: not empty before a preset"
[ "$(ms $A 80 $S1 $v "period_minutes => 25")" = preset_invalid ] || fail "settings: edit before a preset"
[ "$(ms $A 81 $S1 $v "format_preset => 'futsal-ish'")" = preset_invalid ] || fail "settings: unknown preset"
r=$(as $A "select app.set_match_settings('$(cmd 82)', '$S1', $v, format_preset => 'futsal')")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = "true$((v + 1))" ] || fail "settings: futsal not ok with version: $r"
v=$((v + 1))
[ "$(settings $S1)" = 'futsal 2 20 stopped 15 t 2 5 t rolling 5 1 2' ] || fail "settings: futsal values: $(settings $S1)"
[ "$(q "select count(*) from app.activity_log where table_name='season' and op='update' and command_id='$(cmd 82)' and actor='$A'")" = 1 ] \
  || fail "settings: not logged"
[ "$(ms $A 82 $S1 $((v - 1)) "format_preset => 'futsal'")|$(sver)" = "ok|$v" ] || fail "settings: repeat wrote again"
[ "$(ms $A 83 $S1 $v "period_minutes => 25, extra_time => false")" = ok ] || fail "settings: edit"
v=$((v + 1))
[ "$(settings $S1)" = 'futsal 2 25 stopped 15 f 2 5 t rolling 5 1 2' ] || fail "settings: edit not applied: $(settings $S1)"
r=$(as $A "select app.set_match_settings('$(cmd 84)', '$S1', $((v - 1)), shootout => false)")
[ "$(q "select r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'period_minutes', r->'conflict'->'current'->>'format_preset',
         r->'conflict'->'current'->>'extra_time', r->'conflict'->'current' ? 'rules' from (select '$r'::jsonb r) x")" = "version_conflict|$v|25|futsal|false|f" ] \
  || fail "settings: conflict envelope: $r"
[ "$(ms $A 85 $S1 $v "substitutions => 'limited'")" = substitutions_max_needed ] || fail "settings: limited without a maximum"
for bad in "periods => 0" "period_minutes => 61" "clock => 'paused'" "half_time_minutes => -1" "extra_time_periods => 3" \
           "extra_time_minutes => 0" "substitutions => 'some'" "max_substitutions => 0" "foul_warning => 21" "timeouts_per_period => 4" \
           "power_play_minutes => 6"; do
  [ "$(ms $A 86 $S1 $v "$bad")" = settings_invalid ] || fail "settings: accepted $bad"
  q "delete from app.command_result where command_id='$(cmd 86)'" >/dev/null
done
[ "$(sver)" = "$v" ] || fail "settings: refusals wrote"
[ "$(ms $A 87 $S1 $v "substitutions => 'limited', max_substitutions => 3")" = ok ] || fail "settings: limited with a maximum"
v=$((v + 1))
[ "$(ms $A 88 $S1 $v "format_preset => '7-a-side'")" = ok ] || fail "settings: 7-a-side"
v=$((v + 1))
[ "$(settings $S1)" = '7-a-side 2 30 running 10 f 2 10 t rolling' ] || fail "settings: 7-a-side values: $(settings $S1)"
n=88
for p in 5-a-side 11-a-side custom futsal; do
  n=$((n + 1)); [ "$(ms $A $n $S1 $v "format_preset => '$p'")" = ok ] || fail "settings: preset $p refused"; v=$((v + 1))
done
# Lengths: saved, validated, written as the first length; a preset or a bare period_minutes clears them; a new period count drops a list of another size.
pls() { q "select coalesce(period_lengths::text, 'null')||' '||period_minutes||' '||periods from app.season where id='$S1'"; }
[ "$(ms $A 6101 $S1 $v "period_lengths => '{20,25}'")|$(pls)" = 'ok|{20,25} 20 2' ] || fail "0060: lengths not saved: $(pls)"
v=$((v + 1))
for bad in "'{20}'" "'{20,0}'" "'{20,61}'" "'{20,25,10}'"; do
  [ "$(ms $A 6102 $S1 $v "period_lengths => $bad")" = period_lengths_invalid ] || fail "0060: accepted lengths $bad"
  q "delete from app.command_result where command_id='$(cmd 6102)'" >/dev/null
done
[ "$(sver)|$(pls)" = "$v|{20,25} 20 2" ] || fail "0060: refused lengths wrote: $(pls)"
[ "$(ms $A 6103 $S1 $v "periods => 4")|$(pls)" = 'ok|null 20 4' ] || fail "0060: a new period count kept lengths: $(pls)"
v=$((v + 1))
[ "$(ms $A 6104 $S1 $v "periods => 2, period_lengths => '{15,30}'")|$(pls)" = 'ok|{15,30} 15 2' ] || fail "0060: lengths with periods: $(pls)"
v=$((v + 1))
[ "$(ms $A 6105 $S1 $v "period_minutes => 25")|$(pls)" = 'ok|null 25 2' ] || fail "0060: period_minutes did not clear lengths: $(pls)"
v=$((v + 1))
[ "$(ms $A 6106 $S1 $v "period_lengths => '{15,30}'")" = ok ] || fail "0060: lengths again"
v=$((v + 1))
[ "$(ms $A 6107 $S1 $v "format_preset => 'futsal'")|$(pls)" = 'ok|null 20 2' ] || fail "0060: a preset kept lengths: $(pls)"
[ "$(ms $B 95 $S1 $v "period_minutes => 10")" = not_authorized ] || fail "settings: non-member not refused"
[ "$(ms $A 96 $S9 1 "format_preset => 'futsal'")" = season_started ] || fail "settings: started season"
out=$(as anon "select app.set_match_settings('$(cmd 97)', '$S1', 1)" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute set_match_settings: $out"
! as $A "update app.format_preset set periods = 3" >/dev/null 2>&1 || fail "presets: client could update"
! as anon "select count(*) from app.format_preset" >/dev/null 2>&1 || fail "presets: anon could read"

# --- Wizard steps 5 and 6 (Story 1.11): Line-up rules, Structure and tie-breaks with versions; the shared line-up check.
lr() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end
                from app.set_lineup_rules('$(cmd "$2")', '$3', $4, $5) r"; }
st() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end
                from app.set_structure('$(cmd "$2")', '$3', $4, $5) r"; }
struct() { q "select concat_ws(' ', structure, group_count, teams_per_group, qualifiers_per_group, points_win, points_draw, points_loss, tiebreaks::text) from app.season where id='$1'"; }
[ "$(q "select string_agg(key||':'||starters||'/'||max_bench, ',' order by sort) from app.format_preset")" \
  = 'futsal:5/9,5-a-side:5/5,7-a-side:7/5,11-a-side:11/7,custom:5/9' ] || fail "presets: line-up defaults"
[ "$(q "select concat_ws(' ', starters, max_bench, staff_roles::text) from app.season where id='$S1'")" = '{manager,coach}' ] || fail "lineup: defaults"
[ "$(struct $S1)" = '3 1 0 {h2h_points,h2h_goal_difference,h2h_shootout,goal_difference,goals_scored}' ] || fail "structure: defaults: $(struct $S1)"
v=$(sver)
r=$(as $A "select app.set_lineup_rules('$(cmd 100)', '$S1', $v, starters => 5, max_bench => 9)")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = "true$((v + 1))" ] || fail "lineup: not ok with version: $r"
v=$((v + 1))
[ "$(q "select count(*) from app.activity_log where table_name='season' and op='update' and command_id='$(cmd 100)' and actor='$A'")" = 1 ] \
  || fail "lineup: not logged"
[ "$(lr $A 100 $S1 $((v - 1)) "starters => 7")|$(sver)" = "ok|$v" ] || fail "lineup: repeat wrote again"
[ "$(lr $A 101 $S1 $v "staff_roles => '{manager,coach,physio}'")" = ok ] || fail "lineup: roles"
v=$((v + 1))
[ "$(q "select concat_ws(' ', starters, max_bench, staff_roles::text) from app.season where id='$S1'")" = '5 9 {manager,coach,physio}' ] || fail "lineup: not applied"
for bad in "starters => 0" "starters => 12" "max_bench => -1" "max_bench => 21" "staff_roles => '{manager,captain}'" \
           "staff_roles => '{coach,coach}'" "staff_roles => array[null]::text[]"; do
  [ "$(lr $A 102 $S1 $v "$bad")" = lineup_rules_invalid ] || fail "lineup: accepted $bad"
  q "delete from app.command_result where command_id='$(cmd 102)'" >/dev/null
done
[ "$(lr $A 103 $S1 $v "max_bench => 0, staff_roles => '{}'")" = ok ] || fail "lineup: bench 0 and no roles"
v=$((v + 1))
r=$(as $A "select app.set_lineup_rules('$(cmd 104)', '$S1', $((v - 1)), starters => 6)")
[ "$(q "select r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'starters', r->'conflict'->'current'->>'max_bench',
         r->'conflict'->'current'->>'staff_roles', r->'conflict'->'current' ? 'rules' from (select '$r'::jsonb r) x")" = "version_conflict|$v|5|0|[]|f" ] \
  || fail "lineup: conflict envelope: $r"
[ "$(lr $B 105 $S1 $v "starters => 6")" = not_authorized ] || fail "lineup: non-member not refused"
[ "$(lr $A 106 $S9 1 "starters => 6")" = season_started ] || fail "lineup: started season"
[ "$(lr $A 107 $S1 $v "max_bench => 9, staff_roles => '{manager}'")" = ok ] || fail "lineup: reset"
v=$((v + 1))

# lineup_violations: reasons in words, empty when the rules are met, rules not set skipped, unknown Season raises.
lv() { q "select coalesce(array_to_string(app.lineup_violations('$1', '$2'), ' | '), 'null')"; }
[ "$(lv $S1 '{"starters": [1,2,3,4], "bench": [1,2,3,4,5,6,7,8,9,10], "players": [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15], "staff": ["physio", "manager", "physio"]}')" \
  = "Line-up needs 5 starters. You've picked 4. | Bench can have at most 9 Players. You've picked 10. | Squad can have at most 14 Players. You have 15. | Physio isn't an allowed Staff role." ] \
  || fail "lineup_violations: reasons: $(lv $S1 '{"starters": [1,2,3,4], "bench": [1,2,3,4,5,6,7,8,9,10], "players": [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15], "staff": ["physio", "manager", "physio"]}')"
[ "$(lv $S1 '{"starters": [1,2,3,4,5], "bench": [6,7,8,9,10,11,12,13,14], "players": [1,2,3,4,5,6,7,8,9,10,11,12,13,14], "staff": ["manager"]}')" = '' ] \
  || fail "lineup_violations: a valid squad has reasons"
[ "$(lv $S1 '{}')|$(lv $S1 '{"staff": ["assistant_coach"]}')" = "|Assistant coach isn't an allowed Staff role." ] || fail "lineup_violations: empty squad or role words"
[ "$(lv $S2 '{"starters": [1], "bench": [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22]}')" = '' ] || fail "lineup_violations: unset rules not skipped"
q "update app.season set starters = 1, max_bench = 1 where id='$S2'" >/dev/null
[ "$(lv $S2 '{"starters": [], "bench": [1,2]}')" = "Line-up needs 1 starter. You've picked 0. | Bench can have at most 1 Player. You've picked 2." ] \
  || fail "lineup_violations: singular: $(lv $S2 '{"starters": [], "bench": [1,2]}')"
! q "select app.lineup_violations('$T4', '{}')" >/dev/null 2>&1 || fail "lineup_violations: unknown season did not raise"
for who in anon $A; do
  out=$(as $who "select app.lineup_violations('$S1', '{}')" 2>&1 || true)
  [[ $out == *"permission denied for function lineup_violations"* ]] || fail "lineup_violations: $who can execute: $out"
done

r=$(as $A "select app.set_structure('$(cmd 110)', '$S1', $v, structure => 'groups_knockout', group_count => 2, teams_per_group => 4, qualifiers_per_group => 2)")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = "true$((v + 1))" ] || fail "structure: not ok with version: $r"
v=$((v + 1))
[ "$(struct $S1)" = 'groups_knockout 2 4 2 3 1 0 {h2h_points,h2h_goal_difference,h2h_shootout,goal_difference,goals_scored}' ] || fail "structure: not applied: $(struct $S1)"
[ "$(q "select count(*) from app.activity_log where table_name='season' and op='update' and command_id='$(cmd 110)' and actor='$A'")" = 1 ] \
  || fail "structure: not logged"
[ "$(st $A 110 $S1 $((v - 1)) "structure => 'league'")|$(sver)" = "ok|$v" ] || fail "structure: repeat wrote again"
[ "$(st $A 111 $S1 $v "qualifiers_per_group => 0")" = qualifiers_invalid ] || fail "structure: 0 qualifiers"
[ "$(st $A 112 $S1 $v "qualifiers_per_group => 4")" = qualifiers_invalid ] || fail "structure: qualifiers = teams per group"
[ "$(st $A 113 $S1 $v "teams_per_group => 2")" = qualifiers_invalid ] || fail "structure: teams per group at the qualifiers"
q "update app.season set teams_per_group = null where id='$S2'" >/dev/null
[ "$(as $B "select app.set_structure('$(cmd 123)', '$S2', (select version from app.season where id='$S2'), qualifiers_per_group => 16)->>'code'")" = qualifiers_invalid ] \
  || fail "structure: 16 qualifiers with no group size"
for bad in "structure => 'swiss'" "group_count => 1" "group_count => 17" "teams_per_group => 17" "points_win => 10" "points_draw => -1" \
           "points_loss => 10"; do
  [ "$(st $A 114 $S1 $v "$bad")" = structure_invalid ] || fail "structure: accepted $bad"
  q "delete from app.command_result where command_id='$(cmd 114)'" >/dev/null
done
for bad in "tiebreaks => '{goals_scored,goals_scored}'" "tiebreaks => '{coin_toss}'" "tiebreaks => array[null]::text[]"; do
  [ "$(st $A 115 $S1 $v "$bad")" = tiebreaks_invalid ] || fail "structure: accepted $bad"
  q "delete from app.command_result where command_id='$(cmd 115)'" >/dev/null
done
[ "$(sver)" = "$v" ] || fail "structure: refusals wrote"
[ "$(st $A 116 $S1 $v "tiebreaks => '{h2h_goal_difference,h2h_points,goals_scored}', points_win => 2")" = ok ] || fail "structure: reorder and remove"
v=$((v + 1))
[ "$(struct $S1)" = 'groups_knockout 2 4 2 2 1 0 {h2h_goal_difference,h2h_points,goals_scored}' ] || fail "structure: reorder not applied: $(struct $S1)"
[ "$(st $A 117 $S1 $v "structure => 'league', tiebreaks => '{}'")" = ok ] || fail "structure: league with no tie-breaks"
v=$((v + 1))
r=$(as $A "select app.set_structure('$(cmd 118)', '$S1', $((v - 1)), points_draw => 2)")
[ "$(q "select r->>'code', r->'conflict'->'current'->>'structure', r->'conflict'->'current'->>'tiebreaks', r->'conflict'->'current'->>'qualifiers_per_group'
         from (select '$r'::jsonb r) x")" = 'version_conflict|league|[]|2' ] || fail "structure: conflict envelope: $r"
[ "$(st $B 119 $S1 $v "points_win => 2")" = not_authorized ] || fail "structure: non-member not refused"
[ "$(st $A 120 $S9 1 "tiebreaks => '{goals_scored}'")|$(q "select tiebreaks::text from app.season where id='$S9'")" \
  = 'season_started|{h2h_points,h2h_goal_difference,h2h_shootout,goal_difference,goals_scored}' ] || fail "structure: tie-break change after start"
for f in "set_lineup_rules('$(cmd 121)', '$S1', 1)" "set_structure('$(cmd 122)', '$S1', 1)"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done

# --- Wizard step 7 (Story 1.13): Sponsors with versions, order and the conflict envelope; empty list is no error.
sp() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.$2 r"; }
P1=31111111-0000-4000-8000-000000000001 P2=31111111-0000-4000-8000-000000000002 P3=31111111-0000-4000-8000-000000000003
S8=29999999-0000-4000-8000-000000000008
q "insert into app.season (id, tournament_id, number, status) values ('$S8', '$T1', 3, 'finished')" >/dev/null
[ "$(as $A "select count(*) from app.sponsor where season_id='$S1'")" = 0 ] || fail "sponsors: empty Season not an empty list"
add() { sp "$1" "add_sponsor('$(cmd "$2")', '$3', '$4', $5)"; }
r=$(as $A "select app.add_sponsor('$(cmd 130)', '$P1', '$S1', '  Gulmi Hardware ', '$T1/sponsor-logo-1.webp', '{$T1/ad-1.webp,$T1/ad-2.webp}')")
[ "$(q "select (r->>'ok')||coalesce(r->>'version', '-') from (select '$r'::jsonb r) x")" = 'true-' ] || fail "sponsor add: $r"
[ "$(q "select concat_ws('|', tournament_id, caption, logo_path, ad_paths::text, sort, version) from app.sponsor where id='$P1'")" \
  = "$T1|Gulmi Hardware|$T1/sponsor-logo-1.webp|{$T1/ad-1.webp,$T1/ad-2.webp}|0|1" ] || fail "sponsor add: row"
[ "$(q "select count(*) from app.activity_log where table_name='sponsor' and op='insert' and command_id='$(cmd 130)' and actor='$A' and tournament_id='$T1'")" = 1 ] \
  || fail "sponsor add: not logged"
[ "$(as $A "select app.add_sponsor('$(cmd 130)', '$P1', '$S1', 'Other', '$T1/x.webp')")" = "$r" ] || fail "sponsor add: repeat differs"
[ "$(q "select count(*) from app.sponsor")" = 1 ] || fail "sponsor add: repeat wrote again"
[ "$(add $A 131 $P1 $S1 "'Again', '$T1/x.webp'")" = already_exists ] || fail "sponsor add: reused id"
for bad in "E'Two\\nlines', '$T1/x.webp'" "E'Sep\\u2028x', '$T1/x.webp'" "E'Tab\\there', '$T1/x.webp'" "'', '$T1/x.webp'" "'   ', '$T1/x.webp'" \
           "'$(printf 'x%.0s' $(seq 121))', '$T1/x.webp'"; do
  [ "$(add $A 132 $P2 $S1 "$bad")" = caption_invalid ] || fail "sponsor add: caption accepted: $bad"
  q "delete from app.command_result where command_id='$(cmd 132)'" >/dev/null
done
for bad in "'Cap', null" "'Cap', '$T2/x.webp'" "'Cap', 'x.webp'" "'Cap', '$T1/../x.webp'"; do
  [ "$(add $A 133 $P2 $S1 "$bad")" = logo_invalid ] || fail "sponsor add: logo accepted: $bad"
  q "delete from app.command_result where command_id='$(cmd 133)'" >/dev/null
done
for bad in "'{$T2/a.webp}'" "'{$T1/a.webp,$T1/a.webp}'" "array[null]::text[]" "null" \
           "'{$T1/1.webp,$T1/2.webp,$T1/3.webp,$T1/4.webp,$T1/5.webp,$T1/6.webp}'"; do
  [ "$(add $A 134 $P2 $S1 "'Cap', '$T1/x.webp', $bad")" = ads_invalid ] || fail "sponsor add: ads accepted: $bad"
  q "delete from app.command_result where command_id='$(cmd 134)'" >/dev/null
done
[ "$(q "select count(*) from app.sponsor")" = 1 ] || fail "sponsor add: refusals wrote"
[ "$(add $B 135 $P2 $S1 "'Cap', '$T1/x.webp'")" = not_authorized ] || fail "sponsor add: non-member"
[ "$(add $A 136 $P2 $S8 "'Cap', '$T1/x.webp'")" = season_finished ] || fail "sponsor add: finished season"
[ "$(add $A 137 $P2 $S9 "'Started Co', '$T1/x.webp'")" = ok ] || fail "sponsor add: started season refused"
[ "$(add $A 138 $P3 $S1 "'Second Co', '$T1/y.webp', '{}'")|$(q "select sort from app.sponsor where id='$P3'")" = 'ok|1' ] || fail "sponsor add: second not last"
out=$(as anon "select app.add_sponsor('$(cmd 139)', '$P2', '$S1', 'x', '$T1/x.webp')" 2>&1 || true)
[[ $out == *"permission denied for function add_sponsor"* ]] || fail "anon: can execute add_sponsor: $out"
[ "$(as $B "select count(*) from app.sponsor")" = 0 ] || fail "sponsors: B sees A's Sponsors"
for who in anon $A; do
  out=$(as $who "select app.sponsor_invalid('$T1', 'x', 'y', '{}')" 2>&1 || true)
  [[ $out == *"permission denied for function sponsor_invalid"* ]] || fail "sponsor_invalid: $who can execute: $out"
done

ed() { sp "$1" "edit_sponsor('$(cmd "$2")', '$3', '$4', $5)"; }
r=$(as $A "select app.edit_sponsor('$(cmd 140)', '$P1', '$S1', 1, caption => 'Gulmi Hardware & Paints')")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = true2 ] || fail "sponsor edit: $r"
[ "$(q "select concat_ws('|', caption, logo_path, cardinality(ad_paths), version) from app.sponsor where id='$P1'")" = "Gulmi Hardware & Paints|$T1/sponsor-logo-1.webp|2|2" ] \
  || fail "sponsor edit: only the caption should change"
[ "$(ed $A 141 $P1 $S1 "2, logo_path => '$T1/logo-2.webp', ad_paths => '{}'")" = ok ] || fail "sponsor edit: logo and ads"
[ "$(q "select logo_path||cardinality(ad_paths)||version from app.sponsor where id='$P1'")" = "$T1/logo-2.webp03" ] || fail "sponsor edit: not applied"
r=$(as $A "select app.edit_sponsor('$(cmd 142)', '$P1', '$S1', 2, caption => 'Stale')")
[ "$(q "select r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'caption', r->'conflict'->'current'->>'ad_paths', r->'conflict'->>'changed_by'
         from (select '$r'::jsonb r) x")" = 'version_conflict|3|Gulmi Hardware & Paints|[]|a' ] || fail "sponsor edit: conflict envelope: $r"
for bad in "caption => E'a\\nb'|caption_invalid" "logo_path => '$T2/x.webp'|logo_invalid" "ad_paths => '{$T2/x.webp}'|ads_invalid"; do
  [ "$(ed $A 143 $P1 $S1 "3, ${bad%|*}")" = "${bad#*|}" ] || fail "sponsor edit: accepted ${bad%|*}"
  q "delete from app.command_result where command_id='$(cmd 143)'" >/dev/null
done
[ "$(q "select version from app.sponsor where id='$P1'")" = 3 ] || fail "sponsor edit: refusals wrote"
[ "$(ed $A 144 $P1 $S9 "3, caption => 'x'")" = sponsor_missing ] || fail "sponsor edit: other Season's Sponsor"
[ "$(ed $B 145 $P1 $S1 "3, caption => 'x'")" = not_authorized ] || fail "sponsor edit: non-member"

ro() { sp "$1" "reorder_sponsors('$(cmd "$2")', '$3', $4)"; }
order() { q "select string_agg(caption, ',' order by sort, created_at) from app.sponsor where season_id='$S1'"; }
P4=31111111-0000-4000-8000-000000000004
[ "$(add $A 150 $P4 $S1 "'Third Co', '$T1/z.webp'")" = ok ] || fail "sponsor add: third"
[ "$(ro $A 151 $S1 "'{$P4,$P1}'")|$(order)" = 'ok|Third Co,Gulmi Hardware & Paints,Second Co' ] || fail "reorder: listed first, rest after: $(order)"
[ "$(q "select string_agg(version::text, ',' order by sort) from app.sponsor where season_id='$S1'")" = '1,3,1' ] || fail "reorder: bumped a version"
[ "$(ro $A 152 $S1 "'{$P3,$P4,$P1,$P2}'")|$(order)" = 'ok|Second Co,Third Co,Gulmi Hardware & Paints' ] || fail "reorder: full, unknown id ignored"
[ "$(q "select count(*) from app.activity_log where table_name='sponsor' and op='update' and command_id='$(cmd 152)'")" = 3 ] || fail "reorder: not logged"
for bad in null "'{$P1,$P1}'" "array[null]::uuid[]"; do
  [ "$(ro $A 153 $S1 "$bad")" = sponsors_invalid ] || fail "reorder: accepted $bad"
  q "delete from app.command_result where command_id='$(cmd 153)'" >/dev/null
done
[ "$(ro $B 154 $S1 "'{$P1}'")" = not_authorized ] || fail "reorder: non-member"

[ "$(add $A 129 31111111-0000-4000-8000-000000000029 $S1 "E'C1\\u0085x', '$T1/x.webp'")" = caption_invalid ] || fail "sponsor add: C1 control accepted"
[ "$(ed $A 128 $P2 $S9 "1, caption => 'Still editable'")" = ok ] || fail "sponsor edit: started season refused"
q "insert into app.sponsor (id, tournament_id, season_id, logo_path, caption, sort)
   select gen_random_uuid(), '$T1', '$S8', '$T1/f.webp', 'F'||n, n from generate_series(1, 2) n" >/dev/null
[ "$(ed $A 127 $(q "select id from app.sponsor where season_id='$S8' limit 1") $S8 "1, caption => 'x'")" = season_finished ] || fail "sponsor edit: finished season"
[ "$(ro $A 126 $S8 "'{}'")" = season_finished ] || fail "reorder: finished season"
q "insert into app.sponsor (id, tournament_id, season_id, logo_path, caption, sort)
   select gen_random_uuid(), '$T1', '$S9', '$T1/f.webp', 'F'||n, n from generate_series(1, 29) n" >/dev/null
[ "$(add $A 125 31111111-0000-4000-8000-000000000025 $S9 "'Full Co', '$T1/x.webp'")|$(q "select count(*) from app.sponsor where season_id='$S9'")" = 'sponsors_full|30' ] \
  || fail "sponsor add: 31st Sponsor accepted"
de() { sp "$1" "delete_sponsor('$(cmd "$2")', '$3', '$4', $5)"; }
r=$(as $A "select app.delete_sponsor('$(cmd 160)', '$P1', '$S1', 2)")
[ "$(q "select r->>'code', r->'conflict'->'current'->>'caption' from (select '$r'::jsonb r) x")|$(q "select count(*) from app.sponsor where id='$P1'")" \
  = 'version_conflict|Gulmi Hardware & Paints|1' ] || fail "sponsor delete: stale version: $r"
[ "$(de $B 161 $P1 $S1 3)" = not_authorized ] || fail "sponsor delete: non-member"
[ "$(de $A 162 $P1 $S1 3)|$(q "select count(*) from app.sponsor where id='$P1'")" = 'ok|0' ] || fail "sponsor delete"
[ "$(q "select count(*) from app.activity_log where table_name='sponsor' and op='delete' and command_id='$(cmd 162)' and row_id='$P1'")" = 1 ] || fail "sponsor delete: not logged"
[ "$(de $A 163 $P1 $S1 3)" = ok ] || fail "sponsor delete: already gone not ok"
[ "$(ed $A 164 $P1 $S1 "3, caption => 'x'")" = sponsor_missing ] || fail "sponsor edit: deleted Sponsor"
[ "$(de $A 165 $P2 $S8 1)" = season_finished ] || fail "sponsor delete: finished season"
for f in "edit_sponsor('$(cmd 166)', '$P3', '$S1', 1)" "delete_sponsor('$(cmd 167)', '$P3', '$S1', 1)" "reorder_sponsors('$(cmd 168)', '$S1', '{}')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done

# Storage: the bucket is public; members write only into their Tournament's folder.
[ "$(q "select case when public then 't' else 'f' end||' '||allowed_mime_types::text||' '||file_size_limit from storage.buckets where id='tournament-assets'")" = 't {image/webp,image/png,image/jpeg} 1048576' ] \
  || fail "storage: bucket missing, not public, or without type and size limits"
obj() { as "$1" "insert into storage.objects (bucket_id, name) values ('$2', '$3')"; }
obj $A tournament-assets "$T1/logo-a.webp" >/dev/null || fail "storage: member cannot upload"
! obj $A tournament-assets "$T2/logo-a.webp" >/dev/null 2>&1 || fail "storage: member wrote into another tournament's folder"
! obj $B tournament-assets "$T1/logo-b.webp" >/dev/null 2>&1 || fail "storage: non-member wrote into the folder"
! obj $A tournament-assets "logo-a.webp" >/dev/null 2>&1 || fail "storage: wrote outside a folder"
! obj $A tournament-assets "not-a-uuid/logo.webp" >/dev/null 2>&1 || fail "storage: wrote into a non-tournament folder"
! obj anon tournament-assets "$T1/logo-x.webp" >/dev/null 2>&1 || fail "storage: anon wrote"
q "insert into storage.buckets (id, name) values ('other', 'other')" >/dev/null
! obj $A other "$T1/logo-a.webp" >/dev/null 2>&1 || fail "storage: wrote into another bucket"
[ "$(as $B "with d as (delete from storage.objects returning 1) select count(*) from d")|$(as $B "with u as (update storage.objects set name = name returning 1) select count(*) from u")" = 0\|0 ] \
  || fail "storage: non-member changed A's file"
[ "$(as $B "select count(*) from storage.objects")|$(as $A "select count(*) from storage.objects")" = 0\|1 ] || fail "storage: select scope"
[ "$(as $A "with u as (update storage.objects set name = name returning 1) select count(*) from u")" = 1 ] || fail "storage: member cannot update (upsert)"
[ "$(as $A "with d as (delete from storage.objects returning 1) select count(*) from d")" = 1 ] || fail "storage: member cannot delete"

# --- Teams and Registration links (Story 2.1). A organises T1 (S1 registration, S9 started, S8 finished); B organises T2
# (S2 setup). Only a token's SHA-256 reaches the server; Story 2.2 redeems by sha256(convert_to(token, 'UTF8')), which must
# equal the client's crypto.subtle hex.
tc() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.$2 r"; }
hash() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
TK1=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde
H1=$(hash $TK1) H2=$(hash ${TK1/A/B}) H3=$(hash ${TK1/A/C}) H4=$(hash ${TK1/A/D}) H5=$(hash ${TK1/A/E}) H6=$(hash ${TK1/A/F})
[ "$(q "select encode(sha256(convert_to('$TK1', 'UTF8')), 'hex')")" = "$H1" ] || fail "team: server sha256 differs from the client's"
TM1=51111111-0000-4000-8000-000000000001 TM2=51111111-0000-4000-8000-000000000002 TM3=51111111-0000-4000-8000-000000000003
L1=61111111-0000-4000-8000-000000000001 L2=61111111-0000-4000-8000-000000000002 L3=61111111-0000-4000-8000-000000000003
L4=61111111-0000-4000-8000-000000000004 L5=61111111-0000-4000-8000-000000000005 L6=61111111-0000-4000-8000-000000000006
add_t() { tc "$1" "add_team('$(cmd "$2")', '$3', '$4', $5, '$6', '$7', '$8')"; }
active() { q "select coalesce(string_agg(id::text, ',' order by id), 'none') from app.registration_link where team_id='$1' and revoked_at is null"; }
tcounts="select (select count(*) from app.team)||'/'||(select count(*) from app.registration_link)"
r=$(as $A "select app.add_team('$(cmd 300)', '$TM1', '$S1', '  Friends Sporting Wing ', ' fsw ', '$L1', '$H1')")
[ "$(q "select (r->>'ok')||coalesce(r->>'version', 'none') from (select '$r'::jsonb r) x")" = truenone ] || fail "add_team: not ok, or answered a version: $r"
[ "$(q "select concat_ws('|', tournament_id, season_id, name, code, coalesce(kit_colour, 'null'), status, version) from app.team where id='$TM1'")" \
  = "$T1|$S1|Friends Sporting Wing|FSW|null|invited|1" ] || fail "add_team: team row"
[ "$(q "select concat_ws('|', tournament_id, team_id, token_hash, created_by, coalesce(revoked_at::text, 'active'), version) from app.registration_link where id='$L1'")" \
  = "$T1|$TM1|$H1|$A|active|1" ] || fail "add_team: link row"
[ "$(q "select string_agg(table_name||':'||op, ',' order by id) from app.activity_log where command_id='$(cmd 300)' and actor='$A' and tournament_id='$T1'")" \
  = team:insert,registration_link:insert ] || fail "add_team: not logged"
[ "$(q "select count(*) from app.activity_log where strpos(coalesce(after::text, ''), '$TK1') > 0")" = 0 ] || fail "add_team: token in the log"
before=$(q "$tcounts")
[ "$(as $A "select app.add_team('$(cmd 300)', '$TM1', '$S1', 'Again', 'AGN', '$L1', '$H1')")" = "$r" ] || fail "add_team: repeat gave another answer"
[ "$(add_t $A 301 $TM2 $S1 "'Friends United'" ' Fsw' $L2 $H2)" = team_code_taken ] || fail "add_team: duplicate code"
for bad in "'x'|F|$L2|$H2|code_invalid" "'x'|TOOLNG|$L2|$H2|code_invalid" "'x'|F-W|$L2|$H2|code_invalid" "''|FU|$L2|$H2|name_invalid" \
    "'   '|FU|$L2|$H2|name_invalid" "repeat('x', 81)|FU|$L2|$H2|name_invalid" "E'F\\u0085U'|FU|$L2|$H2|name_invalid" \
    "'x'|FU|$L2|${H2:0:63}|token_invalid" "'x'|FU|$L2|${H2^^}|token_invalid" "'x'|FU|$L1|$H2|already_exists" "'x'|FU|$L2|$H1|already_exists"; do
  IFS='|' read -r n c l h want <<<"$bad"
  [ "$(add_t $A 302 $TM2 $S1 "$n" "$c" $l $h)" = "$want" ] || fail "add_team: $bad"
  q "delete from app.command_result where command_id='$(cmd 302)'" >/dev/null
done
[ "$(tc $A "add_team('$(cmd 303)', '$TM1', '$S1', 'x', 'FU', '$L2', '$H2')")" = already_exists ] || fail "add_team: reused team id"
[ "$(tc $A "add_team('$(cmd 304)', '$TM2', '$S1', 'x', 'FU', null, '$H2')")" = token_invalid ] || fail "add_team: null link id"
[ "$(q "$tcounts")" = "$before" ] || fail "add_team: refusals wrote"
[ "$(add_t $U 305 $TM2 $S1 "'x'" FU $L2 $H2)" = email_not_verified ] || fail "add_team: unverified"
[ "$(add_t $A 309 $TM2 21111111-0000-4000-8000-0000000000ff "'x'" FU $L2 $H2)" = not_authorized ] || fail "add_team: unknown season"
[ "$(add_t $A 306 $TM2 $S9 "'x'" FU $L2 $H2)|$(add_t $A 307 $TM2 $S8 "'x'" FU $L2 $H2)" = season_started\|season_finished ] || fail "add_team: closed season"
# The same code in another Season (B's own) is fine.
[ "$(add_t $B 308 $TM2 $S2 "'Friends Sporting Wing'" FSW $L2 $H2)" = ok ] || fail "add_team: same code in another season"

# Revoke: revoked_at set and version bumped once; repeating is ok; the hash is never active again.
rv() { tc "$1" "revoke_registration_link('$(cmd "$2")', '$3', '$4')"; }
[ "$(rv $A 310 $S1 $L1)|$(active $TM1)" = 'ok|none' ] || fail "revoke"
[ "$(q "select (revoked_at is not null)||'/'||version from app.registration_link where id='$L1'")|$(q "select count(*) from app.activity_log where command_id='$(cmd 310)' and table_name='registration_link' and op='update'")" = true/2\|1 ] \
  || fail "revoke: row or log"
[ "$(rv $A 311 $S1 $L1)|$(q "select version from app.registration_link where id='$L1'")" = ok\|2 ] || fail "revoke: again bumped or refused"
[ "$(rv $A 312 $S1 $L6)" = link_missing ] || fail "revoke: unknown link"
# Reissue: a new link after a revoke; then a reissue replaces the active one; a used hash or id is refused.
ri() { tc "$1" "reissue_registration_link('$(cmd "$2")', '$3', '$4', '$5', '$6')"; }
[ "$(ri $A 313 $S1 $TM1 $L3 $H3)|$(active $TM1)" = "ok|$L3" ] || fail "reissue after revoke"
[ "$(ri $A 314 $S1 $TM1 $L4 $H1)|$(ri $A 315 $S1 $TM1 $L1 $H4)|$(active $TM1)" = "already_exists|already_exists|$L3" ] || fail "reissue: old hash or id reused"
[ "$(ri $A 316 $S1 $TM1 $L4 $H4)|$(active $TM1)|$(q "select version from app.registration_link where id='$L3'")" = "ok|$L4|2" ] || fail "reissue: replace"
[ "$(q "select count(*) from app.registration_link where token_hash in ('$H1', '$H3') and revoked_at is null")" = 0 ] || fail "reissue: an old hash is active"
[ "$(q "select string_agg(table_name||':'||op, ',' order by id) from app.activity_log where command_id='$(cmd 316)'")" = registration_link:update,registration_link:insert ] \
  || fail "reissue: not logged"
[ "$(ri $A 317 $S1 $TM1 $L5 ${H5:1})|$(ri $A 318 $S1 $TM3 $L5 $H5)|$(ri $A 319 $S9 $TM1 $L5 $H5)" = token_invalid\|team_missing\|season_started ] \
  || fail "reissue: refusals"
# Revoking works in every Season status; reissuing and adding only in setup and registration.
q "insert into app.team (id, tournament_id, season_id, name, code) values ('$TM3', '$T1', '$S8', 'Old Boys', 'OB');
   insert into app.registration_link (id, tournament_id, team_id, token_hash, created_by) values ('$L5', '$T1', '$TM3', '$H5', '$A')" >/dev/null
[ "$(ri $A 320 $S8 $TM3 $L6 $H6)|$(rv $A 321 $S8 $L5)|$(active $TM3)" = 'season_finished|ok|none' ] || fail "finished season: reissue or revoke"
# Two reissues at once leave exactly one active link (the Team row is locked).
as $A "select app.reissue_registration_link('$(cmd 322)', '$S1', '$TM1', '$L6', '$H6'); select pg_sleep(1)" >/dev/null & held=$!
for _ in $(seq 100); do [ "$(q "select count(*) from pg_stat_activity where state = 'active' and query like '%pg_sleep(1)%' and pid <> pg_backend_pid()")" = 1 ] && break; sleep 0.1; done
L7=61111111-0000-4000-8000-000000000007
[ "$(ri $A 323 $S1 $TM1 $L7 $(hash ${TK1/A/G}))" = ok ] || fail "race: second reissue"
wait $held
[ "$(active $TM1)" = "$L7" ] || fail "race: active links $(active $TM1)"

# Open registration: needs the photo-consent statement and all three dates; moves setup -> registration without a version bump.
op() { tc "$1" "open_registration('$(cmd "$2")', '$3')"; }
v2=$(q "select version from app.season where id='$S2'")
[ "$(op $B 330 $S2)|$(q "select status from app.season where id='$S2'")" = 'setup_incomplete|setup' ] || fail "open_registration: incomplete setup"
q "update app.season set photo_consent = 'Photos may be posted.', starts_on = '2099-12-01', ends_on = '2099-12-10' where id='$S2'" >/dev/null
[ "$(op $B 331 $S2)" = setup_incomplete ] || fail "open_registration: no deadline"
q "update app.season set registration_deadline = '2099-11-20' where id='$S2'" >/dev/null
[ "$(op $B 332 $S2)|$(q "select status||'/'||version from app.season where id='$S2'")" = "ok|registration/$v2" ] || fail "open_registration"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 332)' and table_name='season' and after->>'status'='registration'")" = 1 ] \
  || fail "open_registration: not logged"
[ "$(op $B 333 $S2)|$(op $A 334 $S9)|$(op $U 335 $S2)" = 'ok|season_started|email_not_verified' ] || fail "open_registration: already open, started or unverified"

# Leaks: B (T2) and anon read none of T1's Teams, links or their log rows, and none of T1's commands work for B.
[ "$(as $A "select count(*) from app.team where tournament_id='$T1'")|$(as $A "select count(*) from app.registration_link where tournament_id='$T1'")" = 2\|6 ] \
  || fail "team: A cannot read own rows"
[ "$(as $B "select count(*) from app.team where tournament_id<>'$T2'")|$(as $B "select count(*) from app.registration_link where tournament_id<>'$T2'")|$(as $B "select count(*) from app.activity_log where table_name in ('team','registration_link') and tournament_id<>'$T2'")" \
  = 0\|0\|0 ] || fail "leak: B reads T1's Teams, links or their log"
[ "$(as $B "select count(*) from app.team")|$(as $B "select count(*) from app.registration_link")" = 1\|1 ] || fail "team: B cannot read own rows"
for t in team registration_link; do
  ! as anon "select count(*) from app.$t" >/dev/null 2>&1 || fail "leak: anon reads $t"
done
for s in "insert into app.team (id, tournament_id, season_id, name, code) values (gen_random_uuid(), '$T1', '$S1', 'x', 'XX')" \
    "update app.registration_link set revoked_at = null" "delete from app.registration_link" "update app.team set code = 'ZZ'"; do
  ! as $A "$s" >/dev/null 2>&1 || fail "member wrote directly: $s"
done
links=$(q "select string_agg(id||':'||coalesce(revoked_at::text, 'active')||':'||version, ',' order by id) from app.registration_link")
[ "$(add_t $B 340 51111111-0000-4000-8000-000000000009 $S1 "'Stolen'" STL 61111111-0000-4000-8000-000000000009 $(hash x))|$(rv $B 341 $S1 $L7)|$(ri $B 342 $S1 $TM1 61111111-0000-4000-8000-000000000009 $(hash x))|$(op $B 343 $S1)" \
  = 'not_authorized|not_authorized|not_authorized|not_authorized' ] || fail "leak: B's Team commands on T1's Season"
# B naming its own Season with T1's ids touches nothing either.
[ "$(rv $B 344 $S2 $L7)|$(ri $B 345 $S2 $TM1 61111111-0000-4000-8000-000000000009 $(hash x))" = 'link_missing|team_missing' ] || fail "leak: B's Season with T1's ids"
[ "$(q "select string_agg(id||':'||coalesce(revoked_at::text, 'active')||':'||version, ',' order by id) from app.registration_link")" = "$links" ] || fail "leak: links changed"
for f in "add_team('$(cmd 346)', '$TM2', '$S1', 'x', 'XX', '$L6', '$H6')" "open_registration('$(cmd 347)', '$S1')" \
    "revoke_registration_link('$(cmd 348)', '$S1', '$L7')" "reissue_registration_link('$(cmd 349)', '$S1', '$TM1', '$L6', '$H6')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done


# --- Delete a Team (FT-11): an Organiser deletes an empty Team in setup or registration, with its links and grants (one with
# Players: 0082 below); another Tournament, a started Season and anon can't.
dt() { tc "$1" "delete_team('$(cmd "$2")', '$3')"; }
TD1=51111111-0000-4000-8000-0000000000d1 TD2=51111111-0000-4000-8000-0000000000d2 TD3=51111111-0000-4000-8000-0000000000d3
LD1=61111111-0000-4000-8000-0000000000d1 LD2=61111111-0000-4000-8000-0000000000d2
[ "$(add_t $A 360 $TD1 $S1 "'Typo FC'" TYP $LD1 $(hash d1))|$(add_t $A 361 $TD2 $S1 "'Kept FC'" KPT $LD2 $(hash d2))" = 'ok|ok' ] || fail "delete_team: setup"
q "insert into app.registration_grant (id, link_id, team_id, season_id, tournament_id) values ('$U', '$LD1', '$TD1', '$S1', '$T1')" >/dev/null
[ "$(dt $B 362 $TD1)" = not_authorized ] || fail "leak: B deletes T1's Team"
[ "$(dt $A 363 $TD1)|$(q "select count(*) from app.team where id='$TD1'")|$(q "select count(*) from app.registration_link where team_id='$TD1'")|$(q "select count(*) from app.registration_grant where team_id='$TD1'")" \
  = 'ok|0|0|0' ] || fail "delete_team: empty Team not deleted with its link and grant"
[ "$(q "select string_agg(table_name||':'||op, ',' order by id) from app.activity_log where command_id='$(cmd 363)' and actor='$A'")" \
  = registration_grant:delete,registration_link:delete,team:delete ] || fail "delete_team: not logged"
[ "$(dt $A 363 $TD1)" = ok ] || fail "delete_team: repeat gave another answer"
# A started Season refuses.
q "insert into app.team (id, tournament_id, season_id, name, code) values ('$TD3', '$T1', '$S9', 'Late FC', 'LTE')" >/dev/null
[ "$(dt $A 365 $TD3)|$(q "select count(*) from app.team where id='$TD3'")" = 'season_started|1' ] || fail "delete_team: started Season"
out=$(as anon "select app.delete_team('$(cmd 366)', '$TD2')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can delete a Team: $out"
q "delete from app.team where id='$TD3'" >/dev/null
[ "$(tc $A "withdraw_team('$(cmd 367)', '$TD2')")|$(dt $A 368 $TD2)|$(q "select count(*) from app.team where id='$TD2'")" = 'ok|ok|0' ] \
  || fail "delete_team: a withdrawn empty Team"

# --- Co-organisers (Story 1.14). A organises T1, B organises T2; C and D are verified, U is not.
C=dddddddd-0000-4000-8000-000000000004 D=eeeeeeee-0000-4000-8000-000000000005
q "insert into auth.users values ('$C','c@x.test',now()), ('$D','d@x.test',now())" >/dev/null
oc() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.$2 r"; }
inv() { oc "$1" "invite_organiser('$(cmd "$2")', '$3', '$4', '$5')"; }
acc() { oc "$1" "accept_invite('$(cmd "$2")', '$3')"; }
rm_() { oc "$1" "remove_organiser('$(cmd "$2")', '$3', '$4')"; }
cnl() { oc "$1" "cancel_invite('$(cmd "$2")', '$3', '$4')"; }
members() { q "select string_agg(user_id::text, ',' order by created_at, user_id) from app.organiser_membership where tournament_id='$T1'"; }
tokof() { q "select token from app.organiser_invite where id='$1'"; }
I1=41111111-0000-4000-8000-000000000001 I2=41111111-0000-4000-8000-000000000002 I3=41111111-0000-4000-8000-000000000003
I4=41111111-0000-4000-8000-000000000004 I5=41111111-0000-4000-8000-000000000005 I6=41111111-0000-4000-8000-000000000006
r=$(as $A "select app.invite_organiser('$(cmd 200)', '$I1', '$T1', '  C@X.Test ')")
tok=$(q "select '$r'::jsonb->>'token'")
[ "$(q "select ('$r'::jsonb->>'ok')||' '||(('$r'::jsonb->>'expires_at')::timestamptz between now() + interval '13 days' and now() + interval '15 days')")" = 'true true' ] \
  || fail "invite: not ok with a 14-day expiry: $r"
[[ $tok =~ ^[A-Za-z0-9_-]{43}$ ]] || fail "invite: token not 43 base64url characters: $tok"
[ "$(q "select email||'|'||token||'|'||invited_by from app.organiser_invite where id='$I1'")" = "c@x.test|$tok|$A" ] || fail "invite: row"
[ "$(as $A "select app.invite_organiser('$(cmd 200)', '$I1', '$T1', 'C@x.test')")" = "$r" ] || fail "invite: repeat gave another answer"
[ "$(q "select count(*) from app.activity_log where table_name='organiser_invite' and row_id='$I1' and after->>'token'='token' and after->>'email'='email'")|$(q "select count(*) from app.activity_log where strpos(after::text, '$tok') > 0 or strpos(before::text, '$tok') > 0")" = 1\|0 ] \
  || fail "invite: token or email in the Activity log"
[ "$(inv $A 201 $I2 $T1 c@x.test)" = already_invited ] || fail "invite: second pending invite to the same email"
[ "$(inv $A 202 $I2 $T1 ' A@X.TEST')" = already_organiser ] || fail "invite: an Organiser's email"
for bad in nope 'a b@x.test' '@x.test' "$(printf 'x%.0s' $(seq 250))@x.test" $'d\u200b@x.test' $'d\u00a0x@x.test'; do
  [ "$(inv $A 203 $I2 $T1 "$bad")" = email_invalid ] || fail "invite: accepted email $bad"
  q "delete from app.command_result where command_id='$(cmd 203)'" >/dev/null
done
[ "$(inv $A 204 $I1 $T1 d@x.test)" = already_exists ] || fail "invite: reused id"
[ "$(q "select count(*) from app.organiser_invite")" = 1 ] || fail "invite: refusals wrote"
# Only T1's Organisers read its invites, tokens and Organisers.
[ "$(as $A "select count(*) from app.organiser_invite")|$(as $A "select string_agg(email, ',') from app.organisers('$T1')")" = '1|a@x.test' ] || fail "invite: A cannot read"
[ "$(as $B "select count(*) from app.organiser_invite")|$(as $B "select count(*) from app.organisers('$T1')")" = 0\|0 ] || fail "invite: B reads T1's invites or Organisers"
# Leak: another tenant (B) can't invite, cancel, remove or accept someone else's invite; nothing changes.
[ "$(inv $B 205 $I2 $T1 b2@x.test)|$(cnl $B 206 $I1 $T1)|$(rm_ $B 207 $T1 $A)|$(acc $B 208 "$tok")" = 'not_authorized|not_authorized|not_authorized|invite_wrong_email' ] \
  || fail "leak: B's co-organiser commands on T1"
[ "$(inv $B 209 $I2 $T2 c@x.test)" = ok ] && q "delete from app.organiser_invite where id='$I2'" >/dev/null || fail "invite: B on own T2"
[ "$(acc $U 210 "$tok")" = email_not_verified ] || fail "accept: unverified"
out=$(as anon "select app.accept_invite('$(cmd 211)', '$tok')" 2>&1 || true)
[[ $out == *"permission denied for function accept_invite"* ]] || fail "anon: can execute accept_invite: $out"
[ "$(members)|$(q "select coalesce(accepted_at::text, 'pending') from app.organiser_invite where id='$I1'")" = "$A|pending" ] || fail "accept: wrong email changed something"
# Accept: C organises T1 only.
r=$(as $C "select app.accept_invite('$(cmd 212)', '$tok')")
[ "$(q "select ('$r'::jsonb->>'ok')||('$r'::jsonb->>'tournament_id')")" = "true$T1" ] || fail "accept: $r"
[ "$(members)" = "$A,$C" ] || fail "accept: no membership"
[ "$(as $C "select count(*) from app.tournament")|$(as $C "select count(*) from app.organisers('$T1')")|$(as $C "select count(*) from app.season where tournament_id='$T2'")" = 1\|2\|0 ] \
  || fail "accept: C's reads"
[ "$(acc $C 213 "$tok")|$(acc $B 214 "$tok")|$(acc $D 215 "$tok")|$(acc $D 216 nope)" = 'ok|invite_wrong_email|invite_wrong_email|invite_missing' ] \
  || fail "accept: used token"
[ "$(cnl $A 217 $I1 $T1)" = invite_used ] || fail "cancel: used invite"
# Cancelled and expired invites say so; a new invite is allowed after either.
[ "$(inv $A 218 $I2 $T1 d@x.test)|$(cnl $A 219 $I2 $T1)|$(cnl $A 220 $I2 $T1)|$(acc $D 221 "$(tokof $I2)")" = 'ok|ok|ok|invite_cancelled' ] || fail "cancel"
[ "$(inv $A 222 $I3 $T1 $' \u00a0d@x.test\u200b')|$(q "select email from app.organiser_invite where id='$I3'")" = 'ok|d@x.test' ] \
  || fail "invite after cancel, with invisible characters around the email"
q "update app.organiser_invite set expires_at = now() - interval '1 second' where id='$I3'" >/dev/null
[ "$(acc $D 223 "$(tokof $I3)")|$(inv $C 224 $I4 $T1 d@x.test)|$(cnl $A 225 $I4 $T2)" = 'invite_expired|ok|not_authorized' ] || fail "expired"
[ "$(members)" = "$A,$C" ] || fail "cancelled or expired invite granted something"
# Remove C: C's reads of T1 are empty and C's next commands are not_authorized; C's pending invites are cancelled.
[ "$(rm_ $A 227 $T1 $C)|$(members)" = "ok|$A" ] || fail "remove C"
[ "$(q "select count(*) from app.organiser_invite where id='$I4' and cancelled_at is not null")" = 1 ] || fail "remove: C's invite still pending"
for t in tournament season organiser_membership organiser_invite activity_log sponsor team registration_link; do
  [ "$(as $C "select count(*) from app.$t where to_jsonb($t)::text like '%$T1%'")" = 0 ] || fail "removed C still reads $t"
done
[ "$(as $C "select count(*) from app.organisers('$T1')")" = 0 ] || fail "removed C reads the Organisers"
[ "$(brand $C 228 $T1 2 "name => 'Taken'")|$(inv $C 229 $I5 $T1 x@x.test)|$(cnl $C 230 $I1 $T1)|$(rm_ $C 231 $T1 $A)|$(acc $C 232 "$tok")" \
  = 'not_authorized|not_authorized|not_authorized|not_authorized|invite_used' ] || fail "leak: removed C's commands"
[ "$(rm_ $A 233 $T1 $A)|$(members)" = "last_organiser|$A" ] || fail "remove: last Organiser"
[ "$(rm_ $A 234 $T1 $D)" = ok ] || fail "remove: non-member not ok"
# Self-removal with two Organisers; a pending invite to the removed email is cancelled too.
[ "$(inv $A 235 $I5 $T1 c@x.test)|$(acc $C 236 "$(tokof $I5)")|$(inv $A 237 $I6 $T1 d@x.test)" = ok\|ok\|ok ] || fail "re-invite C"
q "insert into app.organiser_invite (id, tournament_id, email, token, invited_by, expires_at)
   values ('41111111-0000-4000-8000-000000000009', '$T1', 'c@x.test', repeat('c', 43), '$A', now() + interval '1 day')" >/dev/null
[ "$(rm_ $C 238 $T1 $C)|$(members)" = "ok|$A" ] || fail "remove self"
[ "$(q "select string_agg(id::text || ':' || (cancelled_at is not null), ',' order by id) from app.organiser_invite
        where id in ('$I6', '41111111-0000-4000-8000-000000000009')")" = "$I6:false,41111111-0000-4000-8000-000000000009:true" ] \
  || fail "remove: invite to the removed email not cancelled, or another invite cancelled"
# Invite preview (Story 1.14b): anyone with the link sees the email and Tournament name while pending; a dead or
# unknown token gives only its status, or no row. It writes nothing.
pv() { as "$1" "select concat_ws('|', status, email, tournament_name) from app.invite_preview('$2')"; }
name1=$(q "select name from app.tournament where id='$T1'")
logs=$(q "select count(*) from app.activity_log")
[ "$(pv anon "$(tokof $I6)")|$(pv $B "$(tokof $I6)")" = "pending|d@x.test|$name1|pending|d@x.test|$name1" ] || fail "preview: pending"
[ "$(pv anon "$tok")/$(pv anon "$(tokof $I2)")/$(pv anon "$(tokof $I3)")/$(pv anon nope)/$(pv anon '')" = 'used/cancelled/expired//' ] \
  || fail "preview: dead or unknown tokens"
[ "$(q "select count(*) from app.activity_log")" = "$logs" ] || fail "preview: wrote"
! as anon "select count(*) from app.organiser_invite" >/dev/null 2>&1 || fail "preview: anon reads organiser_invite"
# Concurrent removals: A removes C while C removes A; then both remove themselves. One Organiser is always left.
I7=41111111-0000-4000-8000-000000000007 I8=41111111-0000-4000-8000-000000000008
[ "$(inv $A 239 $I7 $T1 c@x.test)|$(acc $C 240 "$(tokof $I7)")" = ok\|ok ] || fail "re-invite C (2)"
as $A "select app.remove_organiser('$(cmd 241)', '$T1', '$C'); select pg_sleep(1)" >/dev/null & held=$!
for _ in $(seq 100); do [ "$(q "select count(*) from pg_stat_activity where state = 'active' and query like '%pg_sleep(1)%' and pid <> pg_backend_pid()")" = 1 ] && break; sleep 0.1; done
[ "$(rm_ $C 242 $T1 $A)" = not_authorized ] || fail "race: removed C removed A"
wait $held
[ "$(members)" = "$A" ] || fail "race: members after A removed C"
[ "$(inv $A 243 $I8 $T1 c@x.test)|$(acc $C 244 "$(tokof $I8)")" = ok\|ok ] || fail "re-invite C (3)"
as $A "select app.remove_organiser('$(cmd 245)', '$T1', '$A'); select pg_sleep(1)" >/dev/null & held=$!
for _ in $(seq 100); do [ "$(q "select count(*) from pg_stat_activity where state = 'active' and query like '%pg_sleep(1)%' and pid <> pg_backend_pid()")" = 1 ] && break; sleep 0.1; done
[ "$(rm_ $C 246 $T1 $C)" = last_organiser ] || fail "race: both left"
wait $held
[ "$(members)" = "$C" ] || fail "race: members after both left"
for f in "invite_organiser('$(cmd 247)', '$I2', '$T1', 'x@x.test')" "cancel_invite('$(cmd 248)', '$I2', '$T1')" \
    "remove_organiser('$(cmd 249)', '$T1', '$C')" "organisers('$T1')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
[ "$(q "select has_function_privilege('authenticated', 'app.lock_membership(uuid, uuid)', 'execute')")" = f ] || fail "lock_membership granted"

# --- Registration grant (Story 2.2). A organises T5 (S5 and S6 in registration); B organises T2 (S2 in registration).
# G1, G2, G3 and G4 are anonymous Team managers (no email). X and Y are Teams of S5, Z of S6, W of B's S2.
T5=11111111-0000-4000-8000-000000000005 S5=21111111-0000-4000-8000-000000000005 S6=21111111-0000-4000-8000-000000000006
G1=f1111111-0000-4000-8000-000000000001 G2=f1111111-0000-4000-8000-000000000002 G3=f1111111-0000-4000-8000-000000000003
G4=f1111111-0000-4000-8000-000000000004
X=71111111-0000-4000-8000-000000000001 Y=71111111-0000-4000-8000-000000000002 Z=71111111-0000-4000-8000-000000000003
W=71111111-0000-4000-8000-000000000004
LX=81111111-0000-4000-8000-000000000001 LY=81111111-0000-4000-8000-000000000002 LZ=81111111-0000-4000-8000-000000000003
LW=81111111-0000-4000-8000-000000000004 LX2=81111111-0000-4000-8000-000000000005 LX3=81111111-0000-4000-8000-000000000006
TX=${TK1/A/x} TY=${TK1/A/y} TZ=${TK1/A/z} TW=${TK1/A/w} TX2=${TK1/A/2} TX3=${TK1/A/3}
q "insert into auth.users (id, is_anonymous) values ('$G1', true), ('$G2', true), ('$G3', true), ('$G4', true)" >/dev/null
[ "$(create $A 500 $T5 $S5 'Grant Cup' | grep -c '"ok": true')" = 1 ] || fail "grant: fixture tournament"
q "update app.season set status = 'registration', registration_deadline = '2099-11-20' where id = '$S5';
   insert into app.season (id, tournament_id, number, status) values ('$S6', '$T5', 2, 'setup');
   update app.season set status = 'registration' where id = '$S6';
   insert into app.team (id, tournament_id, season_id, name, code) values ('$X', '$T5', '$S5', 'Xenon', 'XEN'),
     ('$Y', '$T5', '$S5', 'Yeti', 'YET'), ('$Z', '$T5', '$S6', 'Zeal', 'ZEA'), ('$W', '$T2', '$S2', 'Wolves', 'WOL');
   insert into app.registration_link (id, tournament_id, team_id, token_hash, created_by) values
     ('$LX', '$T5', '$X', '$(hash $TX)', '$A'), ('$LY', '$T5', '$Y', '$(hash $TY)', '$A'),
     ('$LZ', '$T5', '$Z', '$(hash $TZ)', '$A'), ('$LW', '$T2', '$W', '$(hash $TW)', '$B')" >/dev/null
rd() { tc "$1" "redeem_registration_link('$(cmd "$2")', '$3')"; }
et() { tc "$1" "edit_team('$(cmd "$2")', '$3', $4, $5)"; }
ver() { q "select version from app.team where id='$1'"; }
seen() { as "$1" "select coalesce(string_agg(id::text, ',' order by id), 'none') from app.team"; }
form() { as "$1" "select coalesce((select concat_ws('|', tournament_name, season_number, season_status, registration_deadline) from app.registration_form()), 'none')"; }
# Every command except the grant's own, called as $1 with ids of T5, S5, X and LX: all must be not_authorized.
others=$(q "select string_agg(format('%s(%s)', p.proname, (select string_agg(format('%s => %s', a.n, case
    when a.n = 'command_id' then 'gen_random_uuid()' when a.n = 'tournament_id' then quote_literal('$T5')
    when a.n = 'season_id' then quote_literal('$S5') when a.n = 'team_id' then quote_literal('$X')
    when a.n = 'link_id' then quote_literal('$LX') when a.t = 'uuid'::regtype then 'gen_random_uuid()'
    when a.t in ('integer'::regtype, 'smallint'::regtype, 'numeric'::regtype) then '1' when a.t = 'boolean'::regtype then 'true' when a.t = 'date'::regtype then '''2026-12-01''' when a.t = 'timestamptz'::regtype then 'now()'
    when a.t in ('text[]'::regtype, 'uuid[]'::regtype, 'int[]'::regtype, 'jsonb'::regtype) then '''{}''' else '''x''' end), ', ' order by a.o)
    from unnest(p.proargnames, p.proargtypes::oid[]::regtype[]) with ordinality a(n, t, o))), E'\n' order by p.proname)
  from pg_proc p where p.pronamespace = 'app'::regnamespace and p.prorettype = 'jsonb'::regtype
    and p.proname <> all ('$helpers'::name[] || '{redeem_registration_link,accept_terms,edit_team,discard_command,add_player,edit_player,remove_player,add_staff,edit_staff,remove_staff,submit_team,add_eligibility,edit_eligibility,set_photo,request_scorer_approval,suggest_same_person,set_name_public,set_positions,apply_team,set_team_profile}'::name[])")
[ "$(wc -l <<<"$others")" -ge 20 ] || fail "grant: too few commands listed: $others"
refused_all() {
  while IFS= read -r f; do
    [ "$(tc "$1" "$f")" = not_authorized ] || fail "grant: $1 ran $f"
  done <<<"$others"
}

# No grant yet: an anonymous user reads nothing and changes nothing.
[ "$(seen $G1)|$(form $G1)|$(et $G1 500 $X 1 "name => 'Taken'")" = 'none|none|not_authorized' ] || fail "grant: before redeeming"
# Redeem: the server hashes the token; a bad or unknown token is link_dead; a repeat gives the same answer.
r=$(as $G1 "select app.redeem_registration_link('$(cmd 501)', '$TX')")
[ "$(q "select (r->>'ok')||(r->>'team_id') from (select '$r'::jsonb r) x")" = "true$X" ] || fail "redeem: $r"
[ "$(as $G1 "select app.redeem_registration_link('$(cmd 501)', '$TX')")" = "$r" ] || fail "redeem: repeat gave another answer"
[ "$(q "select concat_ws('|', link_id, team_id, season_id, tournament_id) from app.registration_grant where id='$G1'")" = "$LX|$X|$S5|$T5" ] \
  || fail "redeem: grant row"
[ "$(q "select count(*) from app.activity_log where table_name='registration_grant' and actor='$G1' and tournament_id='$T5' and command_id='$(cmd 501)'")|$(q "select count(*) from app.activity_log where strpos(coalesce(after::text, ''), '$TX') > 0")" = 1\|0 ] \
  || fail "redeem: not logged, or token in the log"
[ "$(rd $G2 502 nope)|$(rd $G2 503 '')|$(rd $G2 504 "$(hash $TY)")|$(q "select count(*) from app.registration_grant where id='$G2'")" = 'link_dead|link_dead|link_dead|0' ] \
  || fail "redeem: bad tokens (or the stored hash itself) accepted"
[ "$(rd $A 505 $TY)|$(rd $U 506 $TY)" = 'not_authorized|email_not_verified' ] || fail "redeem: an account redeemed a link"
# The grant reads its own Team and the form's Season facts, nothing else.
[ "$(seen $G1)|$(form $G1)" = "$X|Grant Cup|1|registration|2099-11-20" ] || fail "grant: G1's reads"
tables=$(q "select string_agg(table_name, ' ' order by table_name) from information_schema.role_table_grants
             where grantee = 'authenticated' and table_schema = 'app' and privilege_type = 'SELECT'
               and table_name not in ('team', 'format_preset', 'price', 'season_transition', 'season_action')")
[[ " $tables " == *" registration_grant "*" season "* ]] || fail "grant: leak table list: $tables"
for t in $tables; do
  [ "$(as $G1 "select count(*) from app.$t")" = 0 ] || fail "leak: grant holder reads $t"
done
[ "$(as $G1 "select count(*) from app.organisers('$T5')")" = 0 ] || fail "leak: grant holder reads the Organisers"
refused_all $G1
# edit_team as the grant: only its Team; name, code and kit colour each alone; versioned.
[ "$(et $G1 510 $X 1 "name => '  Xenon FC '")|$(et $G1 511 $X 2 "code => ' xfc'")|$(et $G1 512 $X 3 "kit_colour => '#FFAA00'")" = ok\|ok\|ok ] \
  || fail "edit_team: grant edits"
[ "$(q "select concat_ws('|', name, code, kit_colour, version) from app.team where id='$X'")" = 'Xenon FC|XFC|#ffaa00|4' ] || fail "edit_team: row"
r=$(as $G1 "select app.edit_team('$(cmd 513)', '$X', 4, name => 'Xenon')")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = true5 ] || fail "edit_team: answer lacks the new version: $r"
[ "$(q "select count(*) from app.activity_log where table_name='team' and row_id='$X' and actor='$G1' and op='update'")" = 4 ] || fail "edit_team: not logged"
[ "$(et $G1 514 $Y 1 "name => 'Taken'")|$(et $G1 515 $Z 1 "name => 'Taken'")|$(et $G1 516 $W 1 "name => 'Taken'")" \
  = 'not_authorized|not_authorized|not_authorized' ] || fail "leak: grant edits another Team"
[ "$(tc $G1 "edit_team('$(cmd 517)', '$X', 5, code => 'YET')")|$(tc $G1 "edit_team('$(cmd 518)', '$X', 5, code => 'ZEA')")" = 'team_code_taken|ok' ] \
  || fail "edit_team: code unique per Season only"
for bad in "code => 'X'|code_invalid" "code => 'X-Y'|code_invalid" "name => ''|name_invalid" "name => repeat('x', 81)|name_invalid" \
    "kit_colour => 'red'|colour_invalid" "kit_colour => '#fff'|colour_invalid"; do
  IFS='|' read -r a want <<<"$bad"
  [ "$(et $G1 519 $X 6 "$a")" = "$want" ] || fail "edit_team: $bad"
  q "delete from app.command_result where command_id='$(cmd 519)'" >/dev/null
done
# Conflicts name a role, never an email; an Organiser edits the same Team through the same command.
[ "$(et $A 520 $X 6 "name => 'Xenon United'")" = ok ] || fail "edit_team: Organiser"
r=$(as $G1 "select app.edit_team('$(cmd 521)', '$X', 6, name => 'Mine')")
[ "$(q "select concat_ws('|', r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'name', r->'conflict'->'current'->>'code', r->'conflict'->>'changed_by') from (select '$r'::jsonb r) x")" \
  = 'version_conflict|7|Xenon United|ZEA|Organiser' ] || fail "edit_team: conflict for the grant: $r"
r=$(as $A "select app.edit_team('$(cmd 522)', '$X', 6, name => 'Theirs')")
[ "$(q "select r->'conflict'->>'changed_by' from (select '$r'::jsonb r) x")|$(et $G1 523 $X 7 "name => 'Xenon'")" = 'Organiser|ok' ] || fail "edit_team: conflict for A"
r=$(as $A "select app.edit_team('$(cmd 524)', '$X', 7, name => 'Theirs')")
[ "$(q "select r->'conflict'->>'changed_by' from (select '$r'::jsonb r) x")" = 'Team manager' ] || fail "edit_team: changed_by for the grant's change: $r"
[ "$(et $G1 528 $X 8 "name => null")|$(ver $X)" = ok\|8 ] || fail "edit_team: nothing to change bumped the version"
[ "$(et $B 525 $X 8 "name => 'Stolen'")|$(et $B 526 $W 1 "name => 'Wolves FC'")" = 'not_authorized|ok' ] || fail "edit_team: other tenant"
# A discard by the grant holder is logged with no Tournament.
[ "$(tc $G1 "discard_command('$(cmd 527)', '$(cmd 521)', 'edit_team', '$X', 'Keep theirs')")" = ok ] || fail "grant: discard"
[ "$(q "select count(*) from app.discarded_command where id='$(cmd 521)' and tournament_id is null and actor='$G1'")" = 1 ] || fail "grant: discard row"
# Organisers see their Tournament's grants; another tenant doesn't.
[ "$(as $A "select count(*) from app.registration_grant")|$(as $B "select count(*) from app.registration_grant")" = 1\|0 ] || fail "grant: Organiser reads"

# Another Season's Team: G3's grant for Z; once S6 starts, it reads but can't edit.
[ "$(rd $G3 530 $TZ)|$(seen $G3)|$(et $G3 531 $Z 1 "kit_colour => '#ffffff'")" = "ok|$Z|ok" ] || fail "grant: G3 on S6"
q "update app.season set status = 'started' where id='$S6'" >/dev/null
[ "$(et $G3 532 $Z 2 "name => 'Late'")|$(form $G3)" = 'season_started|Grant Cup|2|started' ] || fail "grant: started Season"
# Replacing the grant: G2 redeems Y, then B's W; Y is gone at once.
[ "$(rd $G2 533 $TY)|$(seen $G2)|$(rd $G2 534 $TW)|$(seen $G2)|$(et $G2 535 $Y 1 "name => 'Gone'")" = "ok|$Y|ok|$W|not_authorized" ] \
  || fail "grant: replaced"
[ "$(q "select count(*) from app.registration_grant")" = 3 ] || fail "grant: one grant per user"
# Revoke, then reissue: the old grant is dead at once and its token never redeems again; the new token does.
[ "$(rv $A 540 $S5 $LX)|$(seen $G1)|$(form $G1)|$(et $G1 541 $X 8 "name => 'After'")|$(rd $G1 542 $TX)" = 'ok|none|none|not_authorized|link_dead' ] \
  || fail "revoke: grant still works"
refused_all $G1
[ "$(ri $A 543 $S5 $X $LX2 $(hash $TX2))|$(seen $G1)|$(rd $G1 544 $TX)|$(rd $G1 545 $TX2)|$(seen $G1)" = "ok|none|link_dead|ok|$X" ] \
  || fail "reissue after revoke: $(seen $G1)"
[ "$(ri $A 546 $S5 $X $LX3 $(hash $TX3))|$(seen $G1)|$(form $G1)|$(et $G1 547 $X 8 "name => 'After'")|$(rd $G1 548 $TX2)" = 'ok|none|none|not_authorized|link_dead' ] \
  || fail "reissue: old grant still works"
# An anonymous user that never redeemed gets nothing.
[ "$(seen $G4)|$(form $G4)" = 'none|none' ] || fail "grant: G4 reads"
refused_all $G4
for f in "redeem_registration_link('$(cmd 549)', '$TX3')" "edit_team('$(cmd 550)', '$X', 1, 'x')" "registration_form()" "granted_team()"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
! as anon "select count(*) from app.registration_grant" >/dev/null 2>&1 || fail "leak: anon reads registration_grant"
for s in "insert into app.registration_grant (id, link_id, team_id, season_id, tournament_id) values ('$G4', '$LX3', '$X', '$S5', '$T5')" \
    "update app.team set name = 'Direct'" "delete from app.registration_grant"; do
  ! as $G1 "$s" >/dev/null 2>&1 || fail "grant holder wrote directly: $s"
done

# --- Players and Staff (Story 2.3). A organises T5 (S5 in registration, S6 started); B organises T2. G1 holds X's grant
# (link LX3), G5 Y's (LY), G2 W's (B's T2), G3 Z's (S6). S5: 2 starters, 1 on the bench (Squad 2 to 3), Staff manager
# and coach. Minor: under 18 on today's Kathmandu date; exactly 18 today is an adult.
G5=f1111111-0000-4000-8000-000000000005
P1=91111111-0000-4000-8000-000000000001 P2=91111111-0000-4000-8000-000000000002 P3=91111111-0000-4000-8000-000000000003
P4=91111111-0000-4000-8000-000000000004 P5=91111111-0000-4000-8000-000000000005 P6=91111111-0000-4000-8000-000000000006
SF1=a1111111-0000-4000-8000-000000000001 SF2=a1111111-0000-4000-8000-000000000002 SF3=a1111111-0000-4000-8000-000000000003
q "insert into auth.users (id, is_anonymous) values ('$G5', true);
   update app.season set starters = 2, max_bench = 1, staff_roles = '{manager,coach}', photo_consent = 'Photos may be used.' where id = '$S5'" >/dev/null
[ "$(rd $G1 600 $TX3)|$(rd $G5 601 $TY)" = 'ok|ok' ] || fail "squad: fixture grants"
kt="(now() at time zone 'Asia/Kathmandu')::date"
today=$(q "select $kt") adult=$(q "select ($kt - interval '18 years')::date") minor=$(q "select ($kt - interval '18 years' + interval '1 day')::date")
kid=$(q "select ($kt - interval '12 years')::date") grown=$(q "select ($kt - interval '25 years')::date") later=$(q "select ($kt + 1)")
ap() { tc "$1" "add_player('$(cmd "$2")', '$3', '$4', $5)"; }
ep() { tc "$1" "edit_player('$(cmd "$2")', '$3', '$4', $5)"; }
pv() { q "select version from app.player where id='$1'"; }
redo() { q "delete from app.command_result where command_id='$(cmd "$1")'" >/dev/null; }
msg() { as "$1" "select r->>'message' from app.$2 r"; }

# lineup_violations: a complete Squad needs at least the starters; other callers see no minimum.
[ "$(lv $S5 '{"players": [1], "complete": true}')|$(lv $S5 '{"players": [1]}')|$(lv $S5 '{"players": [1, 2], "complete": true}')" \
  = "Squad needs at least 2 Players. You have 1.||" ] || fail "lineup_violations: minimum"
[ "$(lv $S2 '{"players": [], "complete": true}')" = "Squad needs at least 1 Player. You have 0." ] || fail "lineup_violations: minimum singular"

# Add: a minor with a guardian's name; one call writes the Player, the Squad entry and the consent; repeat answers alike.
[ "$(ap $G1 610 $X $P1 "name => '  Bisho Basnet ', shirt_number => 7, date_of_birth => '$kid', consent => true, given_by => ' Mina Basnet '")" = ok ] \
  || fail "add_player: minor with guardian"
[ "$(q "select concat_ws('|', p.tournament_id, p.name, p.date_of_birth, p.version, e.team_id, e.shirt_number, c.season_id, c.consent_given, c.given_by)
       from app.player p join app.squad_entry e on e.player_id = p.id join app.photo_consent c on c.player_id = p.id where p.id = '$P1'")" \
  = "$T5|Bisho Basnet|$kid|1|$X|7|$S5|t|Mina Basnet" ] || fail "add_player: rows"
[ "$(ap $G1 610 $X $P1 "name => 'Again', shirt_number => 8, date_of_birth => '$kid', consent => false")|$(q "select count(*) from app.player")" = 'ok|1' ] \
  || fail "add_player: repeat wrote again"
[ "$(q "select string_agg(table_name || ':' || (actor = '$G1') || ':' || coalesce(after->>'date_of_birth', after->>'given_by', '-'), ',' order by id)
       from app.activity_log where command_id = '$(cmd 610)'")" = 'player:true:date_of_birth,squad_entry:true:-,photo_consent:true:given_by' ] \
  || fail "add_player: log rows, or personal fields logged by value"
# Consent needs a name: a parent or guardian's for a minor (the day before the 18th birthday too), else the giver's.
[ "$(ap $G1 611 $X $P2 "name => 'Anup', shirt_number => 9, date_of_birth => '$minor', consent => true")" = guardian_required ] || fail "minor without guardian"
[ "$(msg $G1 "add_player('$(cmd 612)', '$X', '$P2', 'Anup', 9, '$kid', true, '   ')")" = "Add the parent or guardian's name." ] || fail "minor: blank guardian"
[ "$(ap $G1 613 $X $P2 "name => 'Anup', shirt_number => 9, date_of_birth => '$adult', consent => true")" = consent_name_required ] || fail "adult without a name"
[ "$(ap $G1 614 $X $P2 "name => 'Anup', shirt_number => 9, date_of_birth => '$minor', consent => false, given_by => 'Ignored'")" = ok ] || fail "minor without consent"
[ "$(q "select concat(c.consent_given, coalesce(c.given_by, 'null')) from app.photo_consent c where c.player_id = '$P2'")" = fnull ] || fail "no consent kept a name"
for bad in "name => '', shirt_number => 10, date_of_birth => '$grown', consent => false|name_invalid" \
    "name => 'Z', shirt_number => 0, date_of_birth => '$grown', consent => false|shirt_invalid" \
    "name => 'Z', shirt_number => 100, date_of_birth => '$grown', consent => false|shirt_invalid" \
    "name => 'Z', shirt_number => 10, date_of_birth => '$later', consent => false|dob_invalid" \
    "name => 'Z', shirt_number => 10, date_of_birth => '1939-12-31', consent => false|dob_invalid" \
    "name => 'Z', shirt_number => 10, date_of_birth => null, consent => false|dob_invalid" \
    "name => 'Z', shirt_number => 10, date_of_birth => '$grown', consent => true, given_by => repeat('x', 81)|given_by_invalid" \
    "name => 'Z', shirt_number => 7, date_of_birth => '$grown', consent => false|shirt_taken" \
    "name => 'Z', shirt_number => 10, date_of_birth => '$grown', consent => false, player_id => '$P1'|already_exists"; do
  IFS='|' read -r a want <<<"$bad"
  pid=$P6; [[ $a == *"player_id =>"* ]] && { pid=; a=${a/, player_id => /|}; IFS='|' read -r a pid <<<"$a"; pid=${pid//\'/}; }
  [ "$(ap $G1 615 $X $pid "$a")" = "$want" ] || fail "add_player: $bad"
  redo 615
done
[ "$(q "select count(*) from app.player")|$(q "select count(*) from app.squad_entry where player_id = '$P1'")" = '2|1' ] || fail "add_player: refusals wrote"
# Squad size: the 3rd Player fits, the 4th is refused in words.
[ "$(ap $G1 616 $X $P3 "name => 'Sita KC', shirt_number => 10, date_of_birth => '$grown', consent => true, given_by => 'Sita KC'")" = ok ] || fail "3rd player"
[ "$(msg $G1 "add_player('$(cmd 617)', '$X', '$P4', 'Extra', 11, '$grown', false)")|$(as $G1 "select r->>'code' from app.add_player('$(cmd 617)', '$X', '$P4', 'Extra', 11, '$grown', false) r")" \
  = 'Squad can have at most 3 Players. You have 4.|lineup_violation' ] || fail "squad full"
[ "$(q "select count(*) from app.player where id = '$P4'")" = 0 ] || fail "squad full: wrote"

# Reads: the grant reads its own Team's Squad and consent; Y's grant, another Tournament's Organiser and grant read none.
squad() { as "$1" "select (select count(*) from app.player)||'/'||(select count(*) from app.squad_entry)||'/'||(select count(*) from app.photo_consent)||'/'||(select count(*) from app.staff)"; }
[ "$(squad $G1)|$(squad $A)|$(squad $G5)|$(squad $B)|$(squad $G2)|$(squad $G3)|$(squad $G4)" = '3/3/3/0|3/3/3/0|0/0/0/0|0/0/0/0|0/0/0/0|0/0/0/0|0/0/0/0' ] \
  || fail "leak: squad reads $(squad $G5) $(squad $B)"
for t in player squad_entry photo_consent staff; do
  ! as anon "select count(*) from app.$t" >/dev/null 2>&1 || fail "leak: anon reads $t"
done
rr() { as "$1" "select coalesce((select concat_ws('|', consent_statement, starters, max_bench, staff_roles) from app.registration_rules()), 'none')"; }
[ "$(rr $G1)|$(rr $A)|$(rr $G4)" = 'Photos may be used.|2|1|{manager,coach}|none|none' ] || fail "registration_rules: $(rr $G1) $(rr $A)"
# Y's grant can't touch X's Players, through Y or X.
[ "$(ep $G5 620 $Y $P1 "1, name => 'Stolen'")|$(ep $G5 621 $X $P1 "1, name => 'Stolen'")|$(ap $G5 622 $X $P5 "name => 'Z', shirt_number => 20, date_of_birth => '$grown', consent => false")" \
  = 'player_missing|not_authorized|not_authorized' ] || fail "leak: Y's grant changes X's Player"
[ "$(tc $G5 "remove_player('$(cmd 623)', '$Y', '$P1', 1)")|$(tc $G5 "remove_player('$(cmd 624)', '$X', '$P1', 1)")|$(tc $G5 "submit_team('$(cmd 625)', '$X')")" \
  = 'ok|not_authorized|not_authorized' ] || fail "leak: Y's grant removes or submits for X"
[ "$(q "select count(*) from app.squad_entry where player_id = '$P1' and team_id = '$X'")|$(q "select status from app.team where id = '$X'")" = '1|invited' ] \
  || fail "leak: X's Squad changed by Y's grant"
[ "$(ep $B 626 $X $P1 "1, name => 'Stolen'")|$(tc $B "add_staff('$(cmd 627)', '$X', '$SF3', 'Z', 'coach')")" = 'not_authorized|not_authorized' ] \
  || fail "leak: another Tournament's Organiser changes X"

# Edit: each field alone, versioned; the Organiser too; conflicts name a role; consent and the minor rule.
[ "$(ep $G1 630 $X $P1 "1, name => 'Bisho B'")|$(ep $G1 631 $X $P1 "2, shirt_number => 9")|$(ep $G1 632 $X $P1 "2, shirt_number => 8")|$(pv $P1)" = 'ok|shirt_taken|ok|3' ] \
  || fail "edit_player: name and shirt"
r=$(as $G1 "select app.edit_player('$(cmd 633)', '$X', '$P1', 3, date_of_birth => '$minor')")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")|$(q "select date_of_birth from app.player where id='$P1'")" = "true4|$minor" ] \
  || fail "edit_player: date of birth: $r"
[ "$(ep $G1 634 $X $P1 "4")|$(pv $P1)" = 'ok|4' ] || fail "edit_player: nothing to change bumped the version"
[ "$(ep $G1 635 $X $P1 "4, consent => false")|$(q "select concat(consent_given, coalesce(given_by, 'null')) from app.photo_consent where player_id='$P1'")" = 'ok|fnull' ] \
  || fail "edit_player: consent withdrawn"
[ "$(ep $G1 636 $X $P1 "5, consent => true")|$(ep $G1 637 $X $P1 "5, consent => true, given_by => 'Hari Basnet'")" = 'guardian_required|ok' ] \
  || fail "edit_player: consent again for a minor"
[ "$(q "select concat(consent_given, given_by) from app.photo_consent where player_id='$P1'")" = 'tHari Basnet' ] || fail "edit_player: consent row"
# An adult consenting for themselves who turns out a minor: the guardian's name is needed with the change.
[ "$(ep $G1 638 $X $P3 "1, date_of_birth => '$kid'")|$(ep $G1 639 $X $P3 "1, date_of_birth => '$kid', given_by => 'Gita KC'")" = 'guardian_required|ok' ] \
  || fail "edit_player: becoming a minor"
[ "$(ep $A 640 $X $P1 "6, name => 'Bisho Basnet'")" = ok ] || fail "edit_player: Organiser"
r=$(as $G1 "select app.edit_player('$(cmd 641)', '$X', '$P1', 6, name => 'Mine')")
[ "$(q "select concat_ws('|', r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'name', r->'conflict'->'current'->>'shirt_number',
         r->'conflict'->'current'->>'date_of_birth', r->'conflict'->'current'->>'consent', r->'conflict'->'current'->>'given_by', r->'conflict'->>'changed_by') from (select '$r'::jsonb r) x")" \
  = "version_conflict|7|Bisho Basnet|8|$minor|true|Hari Basnet|Organiser" ] || fail "edit_player: conflict: $r"
[ "$(ep $G1 642 $X $P1 "7, name => 'Bisho'")" = ok ] || fail "edit_player: after conflict"
r=$(as $A "select app.edit_player('$(cmd 643)', '$X', '$P1', 7, name => 'Theirs')")
[ "$(q "select r->'conflict'->>'changed_by' from (select '$r'::jsonb r) x")" = 'Team manager' ] || fail "edit_player: changed_by for the grant: $r"
for bad in "name => ''|name_invalid" "shirt_number => 100|shirt_invalid" "date_of_birth => '$later'|dob_invalid" "given_by => repeat('x', 81)|given_by_invalid"; do
  IFS='|' read -r a want <<<"$bad"
  [ "$(ep $G1 644 $X $P1 "8, $a")" = "$want" ] || fail "edit_player: $bad"
  redo 644
done
[ "$(pv $P1)" = 8 ] || fail "edit_player: refusals wrote"

# No date of birth or consent name ever reaches the Activity log, only the field names.
for v in "$kid" "$minor" "$grown" Mina Hari Gita; do
  [ "$(q "select count(*) from app.activity_log where strpos(coalesce(before::text, '') || coalesce(after::text, ''), '$v') > 0 and table_name <> 'season'")" \
    = 0 ] || fail "personal value in the Activity log: $v"
done
[ "$(q "select count(*) from app.activity_log where table_name = 'player' and after->>'date_of_birth' = 'date_of_birth'")" -ge 5 ] || fail "player log rows"

# Remove: versioned; a Player in no other Squad goes with their consent; already gone is ok.
[ "$(tc $G1 "remove_player('$(cmd 650)', '$X', '$P2', 2)")|$(tc $G1 "remove_player('$(cmd 651)', '$X', '$P2', 1)")" = 'version_conflict|ok' ] || fail "remove_player"
[ "$(q "select concat((select count(*) from app.player where id='$P2'), (select count(*) from app.photo_consent where player_id='$P2'), (select count(*) from app.squad_entry where player_id='$P2'))")" = 000 ] \
  || fail "remove_player: rows left"
[ "$(q "select before->>'date_of_birth' from app.activity_log where table_name='player' and op='delete' and row_id='$P2'")|$(tc $G1 "remove_player('$(cmd 652)', '$X', '$P2', 1)")" = 'date_of_birth|ok' ] \
  || fail "remove_player: log or repeat"
# A Player also in another Squad stays (Organiser puts P1 in Y too), only X's entry goes.
q "insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T5', '$Y', '$P1', 4)" >/dev/null
[ "$(tc $A "remove_player('$(cmd 653)', '$Y', '$P1', $(pv $P1))")|$(q "select count(*) from app.player where id='$P1'")|$(q "select count(*) from app.photo_consent where player_id='$P1'")" = 'ok|1|1' ] \
  || fail "remove_player: Player in another Squad"

# Staff: only allowed roles; versioned edits and removes; Y's grant can't reach X's Staff.
ast() { tc "$1" "add_staff('$(cmd "$2")', '$3', '$4', $5)"; }
[ "$(ast $G1 660 $X $SF1 "' Ram Thapa ', 'manager'")|$(q "select concat_ws('|', tournament_id, team_id, name, role, version) from app.staff where id='$SF1'")" = "ok|$T5|$X|Ram Thapa|manager|1" ] \
  || fail "add_staff"
[ "$(msg $G1 "add_staff('$(cmd 661)', '$X', '$SF2', 'Hari', 'physio')")|$(ast $G1 662 $X $SF2 "'Hari', null")|$(ast $G1 663 $X $SF2 "'', 'coach'")|$(ast $G1 664 $X $SF1 "'Dup', 'coach'")" \
  = "Physio isn't an allowed Staff role.|role_required|name_invalid|already_exists" ] || fail "add_staff: refusals"
[ "$(ast $G1 665 $X $SF2 "'Hari', 'coach'")" = ok ] || fail "add_staff: coach"
es() { tc "$1" "edit_staff('$(cmd "$2")', '$3', '$4', $5)"; }
[ "$(es $G1 666 $X $SF1 "1, role => 'coach'")|$(es $G1 667 $X $SF1 "2, role => 'doctor'")|$(es $G1 668 $X $SF1 "1, name => 'Old'")|$(es $G5 669 $Y $SF1 "2, name => 'Stolen'")|$(es $G1 670 $X $SF1 "2")" \
  = 'ok|lineup_violation|version_conflict|staff_missing|ok' ] || fail "edit_staff"
r=$(as $G1 "select app.edit_staff('$(cmd 671)', '$X', '$SF1', 1, name => 'Old')")
[ "$(q "select concat_ws('|', r->'conflict'->>'current_version', r->'conflict'->'current'->>'name', r->'conflict'->'current'->>'role', r->'conflict'->>'changed_by') from (select '$r'::jsonb r) x")" \
  = '2|Ram Thapa|coach|Team manager' ] || fail "edit_staff: conflict: $r"

# Send for review: the whole Squad and Staff against the rules, in words; then Submitted (version kept); Organiser sees it.
q "update app.season set staff_roles = '{manager}' where id = '$S5'" >/dev/null
[ "$(msg $G1 "submit_team('$(cmd 680)', '$X')")" = "Coach isn't an allowed Staff role." ] || fail "submit_team: staff role"
q "update app.season set staff_roles = '{manager,coach}' where id = '$S5'" >/dev/null
[ "$(tc $G1 "remove_staff('$(cmd 681)', '$X', '$SF2', 2)")|$(tc $G1 "remove_staff('$(cmd 682)', '$X', '$SF2', 1)")|$(tc $G1 "remove_staff('$(cmd 683)', '$X', '$SF2', 1)")|$(q "select count(*) from app.staff where id='$SF2'")" \
  = 'version_conflict|ok|ok|0' ] || fail "remove_staff"
[ "$(tc $G1 "remove_player('$(cmd 689)', '$X', '$P3', $(pv $P3))")" = ok ] || fail "remove P3"
[ "$(msg $G1 "submit_team('$(cmd 684)', '$X')")" = "Squad needs at least 2 Players. You have 1." ] || fail "submit_team: too few"
[ "$(ap $G1 685 $X $P5 "name => 'Yugal', shirt_number => 11, date_of_birth => '$grown', consent => false")" = ok ] || fail "squad: 2nd player"
# Documents (FT-11): a manager can't send until every Player has a type and a number; set_positions keeps GK, DF, MF, FW
# order and drops duplicates, refuses anything else and a Player not in the Team.
[ "$(tc $G1 "submit_team('$(cmd 8201)', '$X')")|$(q "select status from app.team where id='$X'")" = 'documents_missing|invited' ] || fail "documents: sent with none"
# 0086: a number is needed for every Player, a scan for none (the next refusal is the logo).
q "insert into app.eligibility_record (id, tournament_id, player_id, season_id, document_type, document_number)
   select gen_random_uuid(), '$T5', e.player_id, '$S5', 'citizenship', case when e.player_id <> '$P5' then '12345' end from app.squad_entry e where e.team_id = '$X'" >/dev/null
[ "$(tc $G1 "submit_team('$(cmd 8202)', '$X')")" = documents_missing ] || fail "0086: a manager sent a Player without a document number"
q "update app.eligibility_record d set document_number = '12345' where d.player_id = '$P5'" >/dev/null
[ "$(tc $G1 "submit_team('$(cmd 86002)', '$X')")" = logo_missing ] || fail "0086: a number without a scan was refused"
q "update app.eligibility_record d set scan_path = 'x/'||d.id||'.webp', scan_name = 'doc.webp' from app.squad_entry e where e.team_id = '$X' and d.player_id = e.player_id" >/dev/null
sp() { tc "$1" "set_positions('$(cmd "$2")', '$3', '$4', $5)"; }
[ "$(sp $G1 8203 $X $P5 "'{FW,GK,FW}'")|$(q "select array_to_string(positions, ',') from app.squad_entry where player_id='$P5'")|$(sp $G1 8204 $X $P5 "'{ST}'")|$(sp $G1 8205 $X $P3 "'{GK}'")|$(sp $B 8206 $X $P5 "'{GK}'")" \
  = 'ok|GK,FW|positions_invalid|player_missing|not_authorized' ] || fail "set_positions"
[ "$(q "select string_agg(table_name||':'||op, ',') from app.activity_log where command_id='$(cmd 8203)'")" = squad_entry:update ] || fail "set_positions: not logged"
# FT-17: a manager also needs the Team's logo and a contact (0083); each refusal leaves the Team as it is.
[ "$(tc $G1 "submit_team('$(cmd 8207)', '$X')")" = logo_missing ] || fail "submit_team: sent without a logo"
q "update app.team set logo_path = 'x' where id = '$X'" >/dev/null
[ "$(tc $G1 "submit_team('$(cmd 8208)', '$X')")|$(q "select status from app.team where id='$X'")" = 'contact_missing|invited' ] || fail "submit_team: sent without a contact"
q "update app.team set contact_phone = '9800000000' where id = '$X'" >/dev/null
tv=$(ver $X)
[ "$(tc $G1 "submit_team('$(cmd 686)', '$X')")|$(q "select status from app.team where id='$X'")|$(ver $X)|$(tc $G1 "submit_team('$(cmd 687)', '$X')")" = "ok|submitted|$tv|ok" ] \
  || fail "submit_team"
[ "$(as $A "select status from app.team where id='$X'")|$(as $B "select count(*) from app.team where id='$X'")" = 'submitted|0' ] || fail "submit_team: Organiser reads"
q "update app.team set status = 'approved' where id = '$Y'" >/dev/null
[ "$(tc $A "submit_team('$(cmd 688)', '$Y')")" = team_approved ] || fail "submit_team: approved"
q "update app.team set status = 'invited' where id = '$Y'" >/dev/null
# --- Registration terms (FT-10): X is submitted here; its grant G1, Y's grant G5, Organiser A, other Tournament's Organiser B.
SG1=d3111111-0000-4000-8000-000000000001 SG2=d3111111-0000-4000-8000-000000000002 SG3=d3111111-0000-4000-8000-000000000003
sgp() { echo "$T5/$X/$1.png"; }
at() { tc $1 "accept_terms('$(cmd "$2")', '$X', '$3', '$4', ${5:-(select rules from app.registration_terms())})"; }
q "update app.team set status = 'invited' where id = '$X'" >/dev/null
# No rules: nothing to sign, so sending is not blocked; accept_terms says why.
obj $G1 registration-signatures "$(sgp $SG1)" >/dev/null || fail "terms: grant cannot upload its signature"
[ "$(at $G1 8100 'Ram Sharma' "$(sgp $SG1)")" = terms_missing ] || fail "terms: no rules"
q "update app.season set rules = 'Rule one.' where id = '$S5'" >/dev/null
[ "$(tc $G1 "submit_team('$(cmd 8101)', '$X')")|$(at $G1 8102 'R' "$(sgp $SG1)")|$(at $G1 8103 'Ram Sharma' "$(sgp $SG2)")|$(at $G1 8104 'Ram Sharma' "$T5/$Y/$SG1.png")" \
  = 'terms_unsigned|signer_invalid|signature_missing|signature_missing' ] || fail "terms: refusals"
# Storage fences: own Team's folder only, PNG path under the Tournament, no grant/other Tournament/anon.
for p in "$T5/$Y/$SG2.png" "$T2/$X/$SG2.png" "$T5/$SG2.png"; do
  ! obj $G1 registration-signatures "$p" >/dev/null 2>&1 || fail "terms: grant uploaded to $p"
done
! obj $G5 registration-signatures "$(sgp $SG2)" >/dev/null 2>&1 || fail "terms: Y's grant uploaded into X's folder"
! obj $B registration-signatures "$(sgp $SG2)" >/dev/null 2>&1 || fail "terms: other Organiser uploaded"
! obj $G4 registration-signatures "$(sgp $SG2)" >/dev/null 2>&1 || fail "terms: grant-less user uploaded"
! obj anon registration-signatures "$(sgp $SG2)" >/dev/null 2>&1 || fail "terms: anon uploaded"
[ "$(at $G5 8105 'Ram Sharma' "$(sgp $SG1)")|$(at $G4 8106 'Ram Sharma' "$(sgp $SG1)")" = 'not_authorized|not_authorized' ] || fail "terms: other grant accepted"
# Rules changed since the page loaded: refused, nothing stored.
[ "$(at $G1 8113 'Ram Sharma' "$(sgp $SG1)" "'Old rules.'")|$(q "select count(*) from app.terms_acceptance")" = 'terms_changed|0' ] || fail "terms: changed while reading"
# Happy path: the server snapshots the rules itself; then sending works.
[ "$(at $G1 8107 'Ram Sharma' "$(sgp $SG1)")|$(q "select signer_name||'|'||terms||'|'||(signed_by = '$G1')::text from app.terms_acceptance")|$(tc $G1 "submit_team('$(cmd 8108)', '$X')")|$(q "select status from app.team where id='$X'")" \
  = 'ok|Ram Sharma|Rule one.|true|ok|submitted' ] || fail "terms: happy path"
# Rules change after signing: a new signature is needed; the first row stays.
q "update app.season set rules = 'Rule one. Rule two.' where id = '$S5'; update app.team set status = 'returned' where id = '$X'" >/dev/null
obj $G1 registration-signatures "$(sgp $SG2)" >/dev/null || fail "terms: second upload"
[ "$(tc $G1 "submit_team('$(cmd 8109)', '$X')")|$(at $G1 8110 'Ram Sharma' "$(sgp $SG2)")|$(tc $G1 "submit_team('$(cmd 8111)', '$X')")|$(q "select count(*) from app.terms_acceptance")" \
  = 'terms_unsigned|ok|ok|2' ] || fail "terms: re-sign after change"
# An Organiser sends a paper Team without a signature.
q "update app.season set rules = 'Rule three.' where id = '$S5'; update app.team set status = 'invited' where id = '$X'" >/dev/null
[ "$(tc $A "submit_team('$(cmd 8112)', '$X')")" = ok ] || fail "terms: Organiser sending asked to sign"
# Reads and no client writes.
cnt() { as "$1" "select count(*) from app.terms_acceptance"; }
sg() { as "$1" "select count(*) from storage.objects where bucket_id = 'registration-signatures'"; }
[ "$(cnt $G1)|$(cnt $A)|$(cnt $G5)|$(cnt $B)|$(cnt $G4)" = '2|2|0|0|0' ] || fail "terms: acceptance reads"
[ "$(sg $G1)|$(sg $A)|$(sg $G5)|$(sg $B)|$(sg $G4)|$(sg anon)" = '2|2|0|0|0|0' ] || fail "terms: signature reads"
! as anon "select count(*) from app.terms_acceptance" >/dev/null 2>&1 || fail "terms: anon reads acceptances"
for who in $G1 $A; do
  [ "$(as $who "with u as (update storage.objects set name = name where bucket_id = 'registration-signatures' returning 1) select count(*) from u")|$(as $who "with d as (delete from storage.objects where bucket_id = 'registration-signatures' returning 1) select count(*) from d")" = '0|0' ] \
    || fail "terms: $who changed a signature"
  ! as $who "delete from app.terms_acceptance" >/dev/null 2>&1 || fail "terms: $who deleted an acceptance"
  ! as $who "update app.terms_acceptance set terms = 'x'" >/dev/null 2>&1 || fail "terms: $who edited an acceptance"
done
[ "$(as $G1 "select rules from app.registration_terms()")|$(as $G4 "select count(*) from app.registration_terms()")" = 'Rule three.|0' ] || fail "terms: registration_terms"
# Put things back for the sections below.
q "delete from app.terms_acceptance; delete from storage.objects where bucket_id = 'registration-signatures'; update app.season set rules = '' where id = '$S5'; update app.team set status = 'submitted' where id = '$X'" >/dev/null
# Started Season: no Squad changes; revoked link: no reads or changes.
[ "$(ap $G3 690 $Z $P6 "name => 'Late', shirt_number => 1, date_of_birth => '$grown', consent => false")|$(tc $G3 "submit_team('$(cmd 691)', '$Z')")" = 'season_started|season_started' ] \
  || fail "squad: started Season"
[ "$(rv $A 692 $S5 $LX3)|$(squad $G1)|$(ap $G1 693 $X $P6 "name => 'Gone', shirt_number => 12, date_of_birth => '$grown', consent => false")|$(es $G1 694 $X $SF1 "2, name => 'Gone'")" \
  = 'ok|0/0/0/0|not_authorized|not_authorized' ] || fail "squad: revoked link"
for f in "add_player('$(cmd 695)', '$X', '$P6', 'x', 1, '2000-01-01', false)" "edit_player('$(cmd 696)', '$X', '$P1', 1)" "remove_player('$(cmd 697)', '$X', '$P1', 1)" \
    "add_staff('$(cmd 698)', '$X', '$SF3', 'x', 'coach')" "edit_staff('$(cmd 699)', '$X', '$SF1', 1)" "remove_staff('$(cmd 700)', '$X', '$SF1', 1)" \
    "submit_team('$(cmd 701)', '$X')" "registration_rules()" "registration_terms()" "accept_terms('$(cmd 702)', '$X', 'Ram Sharma', 'x', 'x')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
for f in "conflict('$T5', 'player', '$P1', 1, '{}')"; do
  out=$(as $A "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "client can execute $f: $out"
done

# The documents added for the FT-11 submit check go, so this section starts with none.
q "delete from app.eligibility_record d using app.squad_entry e where e.team_id = '$X' and d.player_id = e.player_id" >/dev/null

# --- Eligibility proof (Story 2.4). A organises T5 (S5 in registration, S6 started); B organises T2. X's link was revoked
# above: A reissues it (LX4) and G1 redeems it again. X's Squad: P1 (minor) and P5; G5 holds Y's grant (Y has no Players),
# G3 Z's (S6 started), G4 none. Scans: <tournament>/<team>/<player>/<uuid>.webp in the private eligibility-scans bucket.
LX4=81111111-0000-4000-8000-000000000007 TX4=${TK1/A/4}
R1=b1111111-0000-4000-8000-000000000001 R2=b1111111-0000-4000-8000-000000000002 R3=b1111111-0000-4000-8000-000000000003
U1=c2111111-0000-4000-8000-000000000001 U2=c2111111-0000-4000-8000-000000000002 U3=c2111111-0000-4000-8000-000000000003
[ "$(ri $A 800 $S5 $X $LX4 $(hash $TX4))|$(rd $G1 801 $TX4)" = 'ok|ok' ] || fail "eligibility: fixture grant"
[ "$(q "select case when public then 't' else 'f' end||' '||allowed_mime_types::text||' '||file_size_limit from storage.buckets where id='eligibility-scans'")" \
  = 'f {image/webp,image/png} 1048576' ] || fail "eligibility: bucket missing, public, or without type and size limits"
# Stricter than membership: the table has exactly one policy, Organisers' select (no Scorer or grant policy).
[ "$(q "select string_agg(policyname||':'||cmd||':'||array_to_string(roles, ',')||':'||qual, ';') from pg_policies where schemaname='app' and tablename='eligibility_record'")" \
  = 'organiser_read:SELECT:authenticated:app.is_member(tournament_id)' ] || fail "eligibility: table policies"

# Storage: the grant adds its own Team's scans only, and reads none back, not even its own; Organisers read; nobody else.
scan() { as "$1" "select count(*) from storage.objects where bucket_id = 'eligibility-scans'"; }
obj $G1 eligibility-scans "$T5/$X/$P1/$U1.webp" >/dev/null || fail "scan: grant cannot upload into its Team's folder"
for p in "$T5/$Y/$P1/$U2.webp" "$T5/$X/$P6/$U2.webp" "$T2/$X/$P1/$U2.webp" "$T5/$X/$U2.webp" "$T5/$X/$P1/x/$U2.webp" "$T5/$X/nope/$U2.webp"; do
  ! obj $G1 eligibility-scans "$p" >/dev/null 2>&1 || fail "scan: grant uploaded to $p"
done
! obj $G1 tournament-assets "$T5/$X/$P1/$U2.webp" >/dev/null 2>&1 || fail "scan: grant wrote into tournament-assets"
! obj $G5 eligibility-scans "$T5/$X/$P1/$U2.webp" >/dev/null 2>&1 || fail "scan: Y's grant uploaded into X's folder"
! obj $B eligibility-scans "$T5/$X/$P1/$U2.webp" >/dev/null 2>&1 || fail "scan: another Tournament's Organiser uploaded"
! obj $G3 eligibility-scans "$T5/$Z/$P1/$U2.webp" >/dev/null 2>&1 || fail "scan: grant uploaded once the Season started"
! obj $G4 eligibility-scans "$T5/$X/$P1/$U2.webp" >/dev/null 2>&1 || fail "scan: anonymous user without a grant uploaded"
! obj anon eligibility-scans "$T5/$X/$P1/$U2.webp" >/dev/null 2>&1 || fail "scan: anon uploaded"
obj $A eligibility-scans "$T5/$X/$P5/$U2.webp" >/dev/null || fail "scan: Organiser cannot upload"
# Organisers read only a scan an unverified record points to (Story 2.7): none yet.
[ "$(scan $G1)|$(scan $G5)|$(scan $B)|$(scan $G3)|$(scan $G4)|$(scan anon)|$(scan $A)" = '0|0|0|0|0|0|0' ] \
  || fail "leak: scan objects read $(scan $G1) $(scan $B) $(scan anon) $(scan $A)"
for who in $G1 $A; do
  [ "$(as $who "with u as (update storage.objects set name = name where bucket_id = 'eligibility-scans' returning 1) select count(*) from u")|$(as $who "with d as (delete from storage.objects where bucket_id = 'eligibility-scans' returning 1) select count(*) from d")" = '0|0' ] \
    || fail "scan: $who changed or deleted a scan object"
done

# add_eligibility: insert-only, any fields; the number is trimmed; a repeat answers alike; personal fields logged by name.
ae() { tc "$1" "add_eligibility('$(cmd "$2")', '$3', '$4', '$5', $6)"; }
ee() { tc "$1" "edit_eligibility('$(cmd "$2")', '$3', '$4', $5)"; }
r=$(as $G1 "select app.add_eligibility('$(cmd 810)', '$X', '$P1', '$R1', 'emis', ' 430010248 ')")
[ "$(q "select (r->>'ok')||coalesce(r->>'version', '-') from (select '$r'::jsonb r) x")" = true- ] || fail "add_eligibility: $r"
[ "$(q "select concat_ws('|', tournament_id, player_id, season_id, document_type, document_number, coalesce(scan_path, '-'), version) from app.eligibility_record where id='$R1'")" \
  = "$T5|$P1|$S5|emis|430010248|-|1" ] || fail "add_eligibility: row"
[ "$(as $G1 "select app.add_eligibility('$(cmd 810)', '$X', '$P1', '$R1', 'passport', '1')")|$(q "select count(*) from app.eligibility_record")" = "$r|1" ] \
  || fail "add_eligibility: repeat wrote again"
[ "$(ae $G1 811 $X $P5 $R2 "scan_path => '$T5/$X/$P5/$U2.webp', scan_name => ' emis-yugal.jpg '")" = ok ] || fail "add_eligibility: scan only"
[ "$(q "select concat_ws('|', document_type is null, scan_path, scan_name, scan_uploaded_at is not null) from app.eligibility_record where id='$R2'")" \
  = "t|$T5/$X/$P5/$U2.webp|emis-yugal.jpg|t" ] || fail "add_eligibility: scan row"
[ "$(q "select string_agg(table_name||':'||coalesce(after->>'document_number', '-')||':'||coalesce(after->>'scan_path', '-')||':'||coalesce(after->>'scan_name', '-')||':'||(actor = '$G1'), ',' order by id)
       from app.activity_log where command_id in ('$(cmd 810)', '$(cmd 811)')")" \
  = 'eligibility_record:document_number:-:-:true,eligibility_record:-:scan_path:scan_name:true' ] || fail "add_eligibility: log rows, or personal fields by value"
for bad in "$P1|$R3|'emis'|eligibility_exists" "$P5|$R3|'emis'|eligibility_exists" "$P2|$R3|'emis'|player_missing" \
    "$P1|$R3|'licence'|type_invalid" "$P1|$R3|null, repeat('9', 41)|number_invalid" "$P1|$R3|null, '   '|number_invalid" \
    "$P1|$R3|null, E'12\\n3'|number_invalid" \
    "$P1|$R3|scan_path => '$T5/$Y/$P1/$U3.webp', scan_name => 'a.jpg'|scan_invalid" \
    "$P1|$R3|scan_path => '$T5/$X/$P5/$U3.webp', scan_name => 'a.jpg'|scan_invalid" \
    "$P1|$R3|scan_path => '$T5/$X/$P1/$U3.png', scan_name => 'a.jpg'|scan_invalid" \
    "$P1|$R3|scan_path => '$T5/$X/$P1/$U3.webp'|scan_invalid" "$P1|$R3|scan_name => 'a.jpg'|scan_invalid" \
    "$P1|$R3|scan_path => '$T5/$X/$P1/$U3.webp', scan_name => repeat('n', 121)|scan_invalid"; do
  IFS='|' read -r pl rid a want <<<"$bad"
  [ "$(ae $G1 812 $X $pl $rid "$a")" = "$want" ] || fail "add_eligibility: $bad"
  redo 812
done
q "delete from app.eligibility_record where id='$R2'" >/dev/null
[ "$(ae $G1 813 $X $P5 $R1 "'emis'")" = already_exists ] || fail "add_eligibility: reused id"
[ "$(ae $G1 814 $X $P5 $R2 "'citizenship', '12-34', '$T5/$X/$P5/$U2.webp', 'emis-yugal.jpg'")" = ok ] || fail "add_eligibility: all fields"

# Fences: Y's grant, another Tournament's Organiser, a started Season and anon can't add or change X's records.
[ "$(ae $G5 815 $X $P1 $R3 "'emis'")|$(ae $G5 816 $Y $P1 $R3 "'emis'")|$(ee $G5 817 $Y $P1 "1, document_number => '1'")|$(ae $B 818 $X $P1 $R3 "'emis'")|$(ee $B 819 $X $P1 "1, document_number => '1'")|$(ae $G3 820 $Z $P1 $R3 "'emis'")" \
  = 'not_authorized|player_missing|player_missing|not_authorized|not_authorized|season_started' ] || fail "leak: eligibility commands across Teams"
for f in "add_eligibility('$(cmd 821)', '$X', '$P1', '$R3', 'emis')" "edit_eligibility('$(cmd 822)', '$X', '$P1', 1, 'emis')" \
    "registration_eligibility()" "can_upload_scan('$T5/$X/$P1/$U3.webp')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
out=$(as $A "select app.eligibility_invalid(null::app.team, null, null, null, null, null)" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "client can execute eligibility_invalid: $out"

# Reads: the grant reads its own Team's records through the helper, without the scan path, and never the table.
re() { as "$1" "select coalesce(string_agg(concat_ws(':', player_id, coalesce(document_type, '-'), coalesce(document_number, '-'), coalesce(scan_name, '-'), verified, version), ',' order by player_id), 'none') from app.registration_eligibility()"; }
[ "$(re $G1)" = "$P1:emis:430010248:-:f:1,$P5:citizenship:12-34:emis-yugal.jpg:f:1" ] || fail "registration_eligibility: $(re $G1)"
[ "$(as $G1 "select count(*) from app.registration_eligibility() r where to_jsonb(r)::text ~ '$U2'")" = 0 ] || fail "registration_eligibility: scan path read"
rt() { as "$1" "select count(*) from app.eligibility_record"; }
[ "$(rt $G1)|$(rt $G5)|$(rt $B)|$(rt $G3)|$(rt $G4)|$(rt $A)|$(re $G5)|$(re $B)|$(re $G4)|$(re $A)" = '0|0|0|0|0|2|none|none|none|none' ] \
  || fail "leak: eligibility reads $(rt $G1) $(rt $B) $(rt $A)"
! as anon "select count(*) from app.eligibility_record" >/dev/null 2>&1 || fail "leak: anon reads eligibility_record"
for s in "insert into app.eligibility_record (id, tournament_id, player_id, season_id) values ('$R3', '$T5', '$P1', '$S5')" \
    "update app.eligibility_record set document_number = '1'" "delete from app.eligibility_record"; do
  ! as $G1 "$s" >/dev/null 2>&1 || fail "grant holder wrote eligibility_record directly: $s"
  ! as $A "$s" >/dev/null 2>&1 || fail "Organiser wrote eligibility_record directly: $s"
done

# edit_eligibility: versioned, each field alone, scan path and name together; conflicts never carry the scan path.
[ "$(ee $G1 830 $X $P1 "1, document_number => '430010249'")|$(ee $G1 831 $X $P1 "2, scan_path => '$T5/$X/$P1/$U1.webp', scan_name => 'emis-bisho.jpg'")|$(ee $G1 832 $X $P1 "3, document_type => 'birth_certificate'")" \
  = 'ok|ok|ok' ] || fail "edit_eligibility: fields"
[ "$(q "select concat_ws('|', document_type, document_number, scan_path, scan_name, scan_uploaded_at is not null, version) from app.eligibility_record where id='$R1'")" \
  = "birth_certificate|430010249|$T5/$X/$P1/$U1.webp|emis-bisho.jpg|t|4" ] || fail "edit_eligibility: row"
r=$(as $G1 "select app.edit_eligibility('$(cmd 833)', '$X', '$P1', 4)")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = true4 ] || fail "edit_eligibility: nothing to change: $r"
[ "$(ee $A 834 $X $P1 "4, document_number => '430010250'")" = ok ] || fail "edit_eligibility: Organiser"
r=$(as $G1 "select app.edit_eligibility('$(cmd 835)', '$X', '$P1', 4, document_number => 'mine')")
[ "$(q "select concat_ws('|', r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'document_type', r->'conflict'->'current'->>'document_number', r->'conflict'->'current'->>'scan_name', r->'conflict'->>'changed_by', r::text ~ '$U1') from (select '$r'::jsonb r) x")" \
  = 'version_conflict|5|birth_certificate|430010250|emis-bisho.jpg|Organiser|f' ] || fail "edit_eligibility: conflict: $r"
r=$(as $A "select app.edit_eligibility('$(cmd 836)', '$X', '$P5', 9, document_number => 'x')")
[ "$(q "select r->'conflict'->>'changed_by' from (select '$r'::jsonb r) x")" = 'Team manager' ] || fail "edit_eligibility: changed_by for the grant: $r"
for bad in "document_type => 'licence'|type_invalid" "document_number => ''|number_invalid" "scan_path => '$T5/$X/$P5/$U3.webp', scan_name => 'a.jpg'|scan_invalid" \
    "scan_name => 'a.jpg'|scan_invalid"; do
  IFS='|' read -r a want <<<"$bad"
  [ "$(ee $G1 837 $X $P1 "5, $a")" = "$want" ] || fail "edit_eligibility: $bad"
  redo 837
done
q "update app.eligibility_record set verified_by = '$A', verified_at = now() where id = '$R2'" >/dev/null
[ "$(ee $G1 838 $X $P5 "1, document_number => 'changed'")|$(re $G1 | cut -d, -f2 | cut -d: -f5)" = 'eligibility_verified|t' ] || fail "edit_eligibility: verified"
[ "$(ee $G5 839 $Y $P5 "1, document_number => 'x'")|$(ee $G5 840 $X $P1 "5, document_number => 'x'")" = 'player_missing|not_authorized' ] || fail "leak: Y edits X's record"

# A Player with no record: eligibility_missing; removing a Player takes their record with them.
[ "$(ap $G1 841 $X $P4 "name => 'Extra', shirt_number => 12, date_of_birth => '$grown', consent => false")|$(ee $G1 842 $X $P4 "1, document_type => 'emis'")" \
  = 'ok|eligibility_missing' ] || fail "edit_eligibility: no record"
[ "$(ae $G1 843 $X $P4 $R3 "'passport', 'PA123'")|$(tc $G1 "remove_player('$(cmd 844)', '$X', '$P4', 1)")|$(q "select count(*) from app.eligibility_record where id='$R3'")|$(q "select count(*) from app.player where id='$P4'")" \
  = 'ok|ok|0|0' ] || fail "remove_player: Eligibility record left"
[ "$(q "select before->>'document_number' from app.activity_log where table_name='eligibility_record' and op='delete' and row_id='$R3'")" = document_number ] \
  || fail "remove_player: record delete not logged by name"

# No document number, file name or scan path ever reaches the Activity log.
# "12-34" is searched quoted, as a whole JSON value: bare, it also turns up inside a random uuid (…a012-34b5…).
for v in 430010248 430010249 430010250 '"12-34"' PA123 emis-yugal emis-bisho "$U1" "$U2"; do
  [ "$(q "select count(*) from app.activity_log where strpos(coalesce(before::text, '') || coalesce(after::text, ''), '$v') > 0")" = 0 ] \
    || fail "personal value in the Activity log: $v"
done

# Revoked link: no reads, no commands, no uploads.
[ "$(rv $A 850 $S5 $LX4)|$(re $G1)|$(ee $G1 851 $X $P1 "5, document_number => 'x'")|$(ae $G1 852 $X $P1 $R3 "'emis'")" = 'ok|none|not_authorized|not_authorized' ] \
  || fail "eligibility: revoked link"
! obj $G1 eligibility-scans "$T5/$X/$P1/$U3.webp" >/dev/null 2>&1 || fail "scan: revoked grant uploaded"

# --- Player and Staff photos (Story 2.5). A organises T5 (S5 in registration, S6 started); B organises T2. X's link was
# revoked above: A reissues it (LX5) and G1 redeems it again. X's Squad: P1 (minor, consent from a guardian) and P5 (no
# consent); X's Staff: SF1. G5 holds Y's grant (Y has no Players), G3 Z's (S6 started), G4 none.
# Photos: <tournament>/<team>/<person>/<uuid>.webp in the private player-photos bucket.
LX5=81111111-0000-4000-8000-000000000008 TX5=${TK1/A/5}
V1=d2111111-0000-4000-8000-000000000001 V2=d2111111-0000-4000-8000-000000000002 V3=d2111111-0000-4000-8000-000000000003
V4=d2111111-0000-4000-8000-000000000004
[ "$(ri $A 900 $S5 $X $LX5 $(hash $TX5))|$(rd $G1 901 $TX5)" = 'ok|ok' ] || fail "photos: fixture grant"
q "update app.photo_consent set consent_given = true, given_by = 'Mina Basnet' where player_id = '$P1' and season_id = '$S5';
   update app.photo_consent set consent_given = false, given_by = null where player_id = '$P5' and season_id = '$S5'" >/dev/null
[ "$(q "select case when public then 't' else 'f' end||' '||allowed_mime_types::text||' '||file_size_limit from storage.buckets where id='player-photos'")" \
  = 'f {image/webp,image/png} 2097152' ] || fail "photos: bucket missing, public, or without type and size limits"

# Storage: the grant adds and reads its own Team's photos (Squad and Staff) only; Organisers too; nobody else.
pho() { as "$1" "select count(*) from storage.objects where bucket_id = 'player-photos'"; }
obj $G1 player-photos "$T5/$X/$P1/$V1.webp" >/dev/null || fail "photo: grant cannot upload a Player's photo"
obj $G1 player-photos "$T5/$X/$SF1/$V2.webp" >/dev/null || fail "photo: grant cannot upload a Staff photo"
for p in "$T5/$Y/$P1/$V3.webp" "$T5/$X/$P6/$V3.webp" "$T2/$X/$P1/$V3.webp" "$T5/$X/$V3.webp" "$T5/$X/$P1/x/$V3.webp" "$T5/$X/nope/$V3.webp"; do
  ! obj $G1 player-photos "$p" >/dev/null 2>&1 || fail "photo: grant uploaded to $p"
done
! obj $G5 player-photos "$T5/$X/$P1/$V3.webp" >/dev/null 2>&1 || fail "photo: Y's grant uploaded into X's folder"
! obj $B player-photos "$T5/$X/$P1/$V3.webp" >/dev/null 2>&1 || fail "photo: another Tournament's Organiser uploaded"
! obj $G3 player-photos "$T5/$Z/$P1/$V3.webp" >/dev/null 2>&1 || fail "photo: grant uploaded once the Season started"
! obj $G4 player-photos "$T5/$X/$P1/$V3.webp" >/dev/null 2>&1 || fail "photo: anonymous user without a grant uploaded"
! obj anon player-photos "$T5/$X/$P1/$V3.webp" >/dev/null 2>&1 || fail "photo: anon uploaded"
obj $A player-photos "$T5/$X/$P5/$V3.webp" >/dev/null || fail "photo: Organiser cannot upload"
[ "$(pho $G1)|$(pho $G5)|$(pho $B)|$(pho $G3)|$(pho $G4)|$(pho anon)|$(pho $A)" = '3|0|0|0|0|0|3' ] \
  || fail "leak: photo objects read $(pho $G1) $(pho $G5) $(pho $B) $(pho anon) $(pho $A)"
for who in $G1 $A; do
  [ "$(as $who "with u as (update storage.objects set name = name where bucket_id = 'player-photos' returning 1) select count(*) from u")|$(as $who "with d as (delete from storage.objects where bucket_id = 'player-photos' returning 1) select count(*) from d")" = '0|0' ] \
    || fail "photo: $who changed or deleted a photo object"
done

# set_photo: a Player's or Staff member's photo, versioned on that person; the path logged by name only.
sp_() { tc "$1" "set_photo('$(cmd "$2")', '$3', '$4', $5)"; }
r=$(as $G1 "select app.set_photo('$(cmd 910)', '$X', '$P1', $(pv $P1), '$T5/$X/$P1/$V1.webp', true)")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = "true$(pv $P1)" ] || fail "set_photo: $r"
[ "$(q "select concat_ws('|', photo_path, is_cutout) from app.player where id='$P1'")" = "$T5/$X/$P1/$V1.webp|t" ] || fail "set_photo: row"
[ "$(as $G1 "select app.set_photo('$(cmd 910)', '$X', '$P1', 1, '$T5/$X/$P1/$V4.webp', false)")" = "$r" ] || fail "set_photo: repeat ran again"
sv1=$(q "select version from app.staff where id='$SF1'")
[ "$(sp_ $G1 911 $X $SF1 "$sv1, '$T5/$X/$SF1/$V2.webp', false")|$(q "select concat_ws('|', photo_path, is_cutout, version) from app.staff where id='$SF1'")" \
  = "ok|$T5/$X/$SF1/$V2.webp|f|$((sv1 + 1))" ] || fail "set_photo: Staff kept with its background"
[ "$(q "select string_agg(table_name||':'||coalesce(after->>'photo_path', '-')||':'||(actor = '$G1'), ',' order by id) from app.activity_log where command_id in ('$(cmd 910)', '$(cmd 911)')")" \
  = 'player:photo_path:changed:true,staff:photo_path:changed:true' ] || fail "set_photo: log rows, or the path logged by value"
v1=$(pv $P1)
for bad in "$P1|'$T5/$X/$P5/$V3.webp', true|photo_invalid" "$P1|'$T5/$X/$P1/$V3.png', true|photo_invalid" \
    "$P1|'$T5/$Y/$P1/$V3.webp', true|photo_invalid" "$P1|'$T5/$X/$P1/$V3.webp', null|photo_invalid" "$P1|null, true|photo_invalid" \
    "$P6|'$T5/$X/$P6/$V3.webp', true|person_missing"; do
  IFS='|' read -r who a want <<<"$bad"
  [ "$(sp_ $G1 912 $X $who "$v1, $a")" = "$want" ] || fail "set_photo: $bad"
  redo 912
done
r=$(as $G1 "select app.set_photo('$(cmd 913)', '$X', '$P1', $((v1 - 1)), '$T5/$X/$P1/$V3.webp', false)")
[ "$(q "select concat_ws('|', r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'is_cutout', r::text ~ '$V1') from (select '$r'::jsonb r) x")" \
  = "version_conflict|$v1|true|f" ] || fail "set_photo: conflict: $r"

# Fences: Y's grant, another Tournament's Organiser, a started Season and anon can't set X's photos.
[ "$(sp_ $G5 914 $X $P1 "$v1, '$T5/$X/$P1/$V3.webp', true")|$(sp_ $G5 915 $Y $P1 "$v1, '$T5/$Y/$P1/$V3.webp', true")|$(sp_ $B 916 $X $P1 "$v1, '$T5/$X/$P1/$V3.webp', true")|$(sp_ $G3 917 $Z $P1 "$v1, '$T5/$Z/$P1/$V3.webp', true")" \
  = 'not_authorized|person_missing|not_authorized|season_started' ] || fail "leak: set_photo across Teams"
for f in "set_photo('$(cmd 918)', '$X', '$P1', 1, '$T5/$X/$P1/$V3.webp', true)" "can_use_photo('$T5/$X/$P1/$V3.webp', true)"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
! as anon "select count(*) from app.player_photo_public" >/dev/null 2>&1 || fail "leak: anon reads player_photo_public"

# The consent gate: a path only with consent (from a guardian for this minor) and a cut-out; else null.
[ "$(sp_ $A 920 $X $P5 "$(pv $P5), '$T5/$X/$P5/$V3.webp', true")" = ok ] || fail "set_photo: Organiser"
gate() { as "$1" "select coalesce(string_agg(player_id||':'||coalesce(photo_path, 'null'), ',' order by player_id), 'none') from app.player_photo_public where team_id = '$X'"; }
[ "$(gate $A)" = "$P1:$T5/$X/$P1/$V1.webp,$P5:null" ] || fail "player_photo_public: consent and cut-out: $(gate $A)"
[ "$(sp_ $G1 921 $X $P1 "$v1, '$T5/$X/$P1/$V4.webp', false")|$(gate $A)" = "ok|$P1:null,$P5:null" ] || fail "player_photo_public: kept photo given as a cut-out"
[ "$(sp_ $G1 922 $X $P1 "$((v1 + 1)), '$T5/$X/$P1/$V1.webp', true")|$(gate $G1)" = "ok|$P1:$T5/$X/$P1/$V1.webp,$P5:null" ] || fail "player_photo_public: grant read"
q "update app.photo_consent set consent_given = false, given_by = null where player_id = '$P1' and season_id = '$S5'" >/dev/null
[ "$(gate $A)" = "$P1:null,$P5:null" ] || fail "player_photo_public: photo without consent"
q "delete from app.photo_consent where player_id = '$P1' and season_id = '$S5'" >/dev/null
[ "$(gate $A)" = "$P1:null,$P5:null" ] || fail "player_photo_public: photo with no consent row"
q "insert into app.photo_consent (tournament_id, player_id, season_id, consent_given, given_by) values ('$T5', '$P1', '$S5', true, 'Mina Basnet')" >/dev/null
[ "$(gate $A)|$(gate $G5)|$(gate $B)|$(gate $G3)|$(gate $G4)" = "$P1:$T5/$X/$P1/$V1.webp,$P5:null|none|none|none|none" ] || fail "leak: player_photo_public read across Teams"

# No photo path reaches the Activity log.
for v in "$V1" "$V2" "$V3" "$V4"; do
  [ "$(q "select count(*) from app.activity_log where strpos(coalesce(before::text, '') || coalesce(after::text, ''), '$v') > 0")" = 0 ] \
    || fail "photo path in the Activity log: $v"
done

# Revoked link: no reads, no commands, no uploads.
[ "$(rv $A 930 $S5 $LX5)|$(pho $G1)|$(gate $G1)|$(sp_ $G1 931 $X $P1 "$(pv $P1), '$T5/$X/$P1/$V3.webp', true")" = 'ok|0|none|not_authorized' ] \
  || fail "photos: revoked link"
! obj $G1 player-photos "$T5/$X/$P1/$V4.webp" >/dev/null 2>&1 || fail "photo: revoked grant uploaded"

# --- Organiser enters a Team from a paper sheet (Story 2.6). A organises T5 (S5 in registration: Squad 2 to 3, Staff
# manager and coach); B organises T2. Q is added by A and its link never shared; the same commands run as the Organiser,
# with the same Line-up and Photo consent checks. G5 holds Y's grant. Later G6 redeems Q's link: a manager's edit and an
# Organiser's edit of the same Player conflict either way round.
Q=71111111-0000-4000-8000-000000000006 LQ=81111111-0000-4000-8000-000000000009 TQ=${TK1/A/q} G6=f1111111-0000-4000-8000-000000000006
Q1=91111111-0000-4000-8000-000000000011 Q2=91111111-0000-4000-8000-000000000012 Q3=91111111-0000-4000-8000-000000000013
Q4=91111111-0000-4000-8000-000000000014 QS=a1111111-0000-4000-8000-000000000011 QR=b1111111-0000-4000-8000-000000000011
QV=d2111111-0000-4000-8000-000000000011
q "insert into auth.users (id, is_anonymous) values ('$G6', true)" >/dev/null
[ "$(add_t $A 1400 $Q $S5 "'Paper Sheet FC'" PSF $LQ $(hash $TQ))" = ok ] || fail "paper: add Team"
[ "$(tc $A "edit_team('$(cmd 1401)', '$Q', 1, kit_colour => '#1d4ed8')")" = ok ] || fail "paper: Organiser edits Team details"
[ "$(ap $A 1402 $Q $Q1 "name => 'Sita Rana', shirt_number => 4, date_of_birth => '$kid', consent => true")" = guardian_required ] \
  || fail "paper: minor's consent without a guardian accepted from the Organiser"
[ "$(ap $A 1403 $Q $Q1 "name => 'Sita Rana', shirt_number => 4, date_of_birth => '$kid', consent => true, given_by => 'Gita Rana'")|$(ap $A 1404 $Q $Q2 "name => 'Rita Rana', shirt_number => 5, date_of_birth => '$grown', consent => false")|$(ap $A 1405 $Q $Q3 "name => 'Mina Rana', shirt_number => 6, date_of_birth => '$grown', consent => false")" \
  = 'ok|ok|ok' ] || fail "paper: Organiser adds Players"
[ "$(msg $A "add_player('$(cmd 1406)', '$Q', '$Q4', 'Too Many', 7, '$grown', false)")" = "Squad can have at most 3 Players. You have 4." ] \
  || fail "paper: Line-up rules not applied to the Organiser"
[ "$(ep $A 1407 $Q $Q2 "1, shirt_number => 4")|$(ep $A 1408 $Q $Q2 "1, name => 'Rita K. Rana'")|$(tc $A "remove_player('$(cmd 1409)', '$Q', '$Q3', 1)")" \
  = 'shirt_taken|ok|ok' ] || fail "paper: Organiser edits and removes Players"
[ "$(ast $A 1410 $Q $QS "'Hari Rana', 'manager'")|$(ast $A 1411 $Q $Q4 "'Physio', 'physio'")" = 'ok|lineup_violation' ] || fail "paper: Organiser adds Staff"
obj $A player-photos "$T5/$Q/$Q1/$QV.webp" >/dev/null || fail "paper: Organiser cannot upload a photo"
[ "$(ae $A 1412 $Q $Q1 $QR "'birth_certificate', '12-34'")|$(sp_ $A 1413 $Q $Q1 "$(pv $Q1), '$T5/$Q/$Q1/$QV.webp', true")" = 'ok|ok' ] \
  || fail "paper: Organiser adds Eligibility and a photo"
# 0085: Rita has no document yet, and the Organiser may still send the Team; a paper record needs no scan.
[ "$(tc $A "submit_team('$(cmd 8210)', '$Q')")|$(ae $A 8211 $Q $Q2 b1111111-0000-4000-8000-000000000012 "'emis', '55'")" = 'ok|ok' ] \
  || fail "paper: not sent with a Player missing a document"
[ "$(tc $A "submit_team('$(cmd 1414)', '$Q')")|$(q "select status from app.team where id='$Q'")" = 'ok|submitted' ] || fail "paper: Organiser sends the Team"
q "delete from app.eligibility_record where id = 'b1111111-0000-4000-8000-000000000012'" >/dev/null # the verify section adds Rita's own
[ "$(q "select count(*) filter (where actor is distinct from '$A')||'/'||(count(*) > 0) from app.activity_log where command_id between '$(cmd 1400)' and '$(cmd 1414)'")" = 0/true ] \
  || fail "paper: log rows not the Organiser's"
[ "$(q "select count(*) from app.activity_log where strpos(coalesce(before::text, '') || coalesce(after::text, ''), 'Gita Rana') + strpos(coalesce(before::text, '') || coalesce(after::text, ''), '\"12-34\"') > 0")" = 0 ] \
  || fail "paper: personal fields logged by value"
# The Organiser reads every section the form shows (Team, Squad, consent, Staff, Eligibility, photos).
[ "$(as $A "select concat_ws('|', (select status||kit_colour from app.team where id='$Q'), (select count(*) from app.squad_entry where team_id='$Q'),
       (select string_agg(c.given_by, ',') from app.photo_consent c join app.squad_entry e on e.player_id = c.player_id where e.team_id='$Q'),
       (select count(*) from app.staff where team_id='$Q'), (select document_number from app.eligibility_record where id='$QR'),
       (select count(*) from storage.objects where name like '$T5/$Q/%'))")" = 'submitted#1d4ed8|2|Gita Rana|1|12-34|1' ] || fail "paper: Organiser reads"

# Leaks: another Tournament's Organiser and another Team's grant neither change nor read Q.
for who in $B $G5; do
  [ "$(ep $who 1420 $Q $Q1 "$(pv $Q1), name => 'Stolen'")|$(ast $who 1421 $Q $Q4 "'X', 'coach'")|$(tc $who "submit_team('$(cmd 1422)', '$Q')")|$(tc $who "edit_team('$(cmd 1423)', '$Q', $(ver $Q), name => 'Stolen')")|$(ae $who 1424 $Q $Q2 $Q4 "'emis', '1'")" \
    = 'not_authorized|not_authorized|not_authorized|not_authorized|not_authorized' ] || fail "leak: $who changed the paper Team"
  for r in 1420 1421 1422 1423 1424; do redo $r; done
  [ "$(as $who "select (select count(*) from app.team where id='$Q')+(select count(*) from app.squad_entry where team_id='$Q')+(select count(*) from app.player where id in ('$Q1','$Q2'))
       +(select count(*) from app.photo_consent where player_id in ('$Q1','$Q2'))+(select count(*) from app.staff where team_id='$Q')+(select count(*) from app.eligibility_record where player_id in ('$Q1','$Q2'))
       +(select count(*) from storage.objects where name like '$T5/$Q/%')")" = 0 ] || fail "leak: $who reads the paper Team"
  ! obj $who player-photos "$T5/$Q/$Q2/$QV.webp" >/dev/null 2>&1 || fail "leak: $who uploaded into the paper Team"
done
[ "$(q "select name from app.player where id='$Q1'")" = 'Sita Rana' ] || fail "leak: Q1 renamed"

# Manager and Organiser edit the same Player from the same version: the second gets the conflict, naming the other as a role.
[ "$(rd $G6 1430 $TQ)" = ok ] || fail "paper: redeem Q's link"
v=$(pv $Q2)
[ "$(ep $G6 1431 $Q $Q2 "$v, name => 'Manager Rita'")" = ok ] || fail "paper: manager edit"
r=$(as $A "select app.edit_player('$(cmd 1432)', '$Q', '$Q2', $v, name => 'Organiser Rita')")
[ "$(q "select concat_ws('|', r->>'code', r->'conflict'->>'changed_by', r->'conflict'->'current'->>'name') from (select '$r'::jsonb r) x")|$(q "select name from app.player where id='$Q2'")" \
  = "version_conflict|Team manager|Manager Rita|Manager Rita" ] || fail "paper: Organiser's stale edit not a conflict: $r"
v=$(pv $Q2)
[ "$(ep $A 1433 $Q $Q2 "$v, name => 'Organiser Rita'")" = ok ] || fail "paper: Organiser edit at the current version"
r=$(as $G6 "select app.edit_player('$(cmd 1434)', '$Q', '$Q2', $v, name => 'Manager again')")
[ "$(q "select concat_ws('|', r->>'code', r->'conflict'->>'changed_by') from (select '$r'::jsonb r) x")|$(q "select name from app.player where id='$Q2'")" \
  = "version_conflict|Organiser|Organiser Rita" ] || fail "paper: manager's stale edit not a conflict: $r"

# --- Organiser verifies Eligibility; scans are deleted by the scheduled job (Story 2.7). A organises T5 (S5 in registration,
# S6 started); B organises T2. Q (submitted, A's paper Team): Q1 has QR (birth certificate 12-34), Q2 no record. G6 holds Q's
# grant, G5 Y's. X's P1 has R1 (unverified, scan U1), P5 R2 (verified above, scan U2). S7: a finished Season of T5.
QU=d2111111-0000-4000-8000-000000000021 O1=d2111111-0000-4000-8000-000000000022 O2=d2111111-0000-4000-8000-000000000023
FU=d2111111-0000-4000-8000-000000000024 S7=21111111-0000-4000-8000-000000000007 RF=b1111111-0000-4000-8000-000000000021
QR2=b1111111-0000-4000-8000-000000000022
vf() { tc "$1" "verify_eligibility('$(cmd "$2")', '$3', '$4', $5)"; }
rv_() { q "select version from app.eligibility_record where id='$1'"; }
svc() { psql <<<"begin; set local role service_role; $1; commit;"; }
obj $A eligibility-scans "$T5/$Q/$Q1/$QU.webp" >/dev/null || fail "verify: Organiser cannot upload a scan"
[ "$(ee $A 1500 $Q $Q1 "1, scan_path => '$T5/$Q/$Q1/$QU.webp', scan_name => 'birth-sita.jpg'")" = ok ] || fail "verify: fixture scan"

# Reads: Organisers read a scan only while an unverified record points to it (QU, U1; not U2, whose record is verified).
[ "$(scan $A)|$(scan $B)|$(scan $G6)|$(scan $G5)|$(scan anon)" = '2|0|0|0|0' ] || fail "verify: scan reads $(scan $A) $(scan $B) $(scan $G6)"
[ "$(as $A "select string_agg(name, ',' order by name) from storage.objects where bucket_id = 'eligibility-scans'")" \
  = "$T5/$X/$P1/$U1.webp,$T5/$Q/$Q1/$QU.webp" ] || fail "verify: Organiser reads the wrong scans"

# Fences: a grant (even Q's own), another Tournament's Organiser and anon can't verify; nothing changes.
[ "$(vf $G6 1501 $Q $Q1 2)|$(vf $G5 1502 $Q $Q1 2)|$(vf $B 1503 $Q $Q1 2)" = 'not_authorized|not_authorized|not_authorized' ] \
  || fail "leak: verify_eligibility by a grant or another Tournament"
for f in "verify_eligibility('$(cmd 1504)', '$Q', '$Q1', 2)" "scans_to_delete()" "scans_deleted('{}')" "can_read_scan('$T5/$Q/$Q1/$QU.webp')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
for f in "scans_to_delete()" "scans_deleted('{}')"; do
  out=$(as $A "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "Organiser can execute $f: $out"
done
[ "$(q "select count(*) from app.eligibility_record where verified_at is not null and id <> '$R2'")" = 0 ] || fail "leak: a refused verify wrote"

# Refusals in words: no record, not in the Squad (a started Season's too, 0085), no number yet, a stale version (conflict without the path).
[ "$(ae $A 1505 $Q $Q2 $QR2 "'emis'")" = ok ] || fail "verify: fixture record without a number"
[ "$(vf $A 1506 $Q $P1 1)|$(vf $A 1507 $Q $Q2 1)|$(vf $A 1508 $Z $P1 1)" = 'player_missing|document_incomplete|player_missing' ] \
  || fail "verify: refusals"
[ "$(as $A "select r->>'message' from app.verify_eligibility('$(cmd 1509)', '$Q', '$Q2', 1) r")" = 'Add the document type and number first.' ] \
  || fail "verify: incomplete in words"
q "delete from app.eligibility_record where id='$QR2'" >/dev/null
[ "$(vf $A 1510 $Q $Q2 1)" = eligibility_missing ] || fail "verify: no record"
r=$(as $A "select app.verify_eligibility('$(cmd 1511)', '$Q', '$Q1', 1)")
[ "$(q "select concat_ws('|', r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'document_number', r->'conflict'->>'changed_by', r::text ~ '$QU') from (select '$r'::jsonb r) x")" \
  = 'version_conflict|2|12-34|Organiser|f' ] || fail "verify: conflict: $r"

# Verify: type and number kept, verifier and time set, version bumped once, the scan path kept for the job; a repeat is ok.
r=$(as $A "select app.verify_eligibility('$(cmd 1512)', '$Q', '$Q1', 2)")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = true3 ] || fail "verify: $r"
[ "$(q "select concat_ws('|', document_type, document_number, verified_by, verified_at is not null, scan_path, version) from app.eligibility_record where id='$QR'")" \
  = "birth_certificate|12-34|$A|t|$T5/$Q/$Q1/$QU.webp|3" ] || fail "verify: row"
[ "$(as $A "select app.verify_eligibility('$(cmd 1512)', '$Q', '$Q1', 2)")" = "$r" ] || fail "verify: repeat answered differently"
[ "$(vf $A 1513 $Q $Q1 1)|$(rv_ $QR)" = 'ok|3' ] || fail "verify: verifying again changed the record"
[ "$(q "select count(*)||':'||bool_and(actor = '$A')||':'||bool_and(after->>'scan_path' = 'scan_path') from app.activity_log where command_id = '$(cmd 1512)'")" = '1:true:true' ] \
  || fail "verify: log row"
# Once verified: no Organiser reads the scan, and the Team manager can't change the record.
[ "$(scan $A)|$(ee $G6 1514 $Q $Q1 "3, document_number => '1'")" = '1|eligibility_verified' ] || fail "verify: verified scan still readable or editable"

# Finished Season: its records' scans go too (S7 inserted finished, as S8 was).
q "insert into app.season (id, tournament_id, number, status) values ('$S7', '$T5', 7, 'finished');
   insert into storage.objects (bucket_id, name) values ('eligibility-scans', '$T5/$Q/$Q2/$FU.webp');
   insert into app.eligibility_record (id, tournament_id, player_id, season_id, document_type, document_number, scan_path, scan_name)
     values ('$RF', '$T5', '$Q2', '$S7', 'emis', '77', '$T5/$Q/$Q2/$FU.webp', 'old.jpg')" >/dev/null
# Orphans: O1 just uploaded (its command may still be on its way), O2 two days old; U1 is old but its record is live.
q "insert into storage.objects (bucket_id, name) values ('eligibility-scans', '$T5/$X/$P1/$O1.webp');
   insert into storage.objects (bucket_id, name, created_at) values ('eligibility-scans', '$T5/$X/$P1/$O2.webp', now() - interval '2 days');
   update storage.objects set created_at = now() - interval '3 days' where name = '$T5/$X/$P1/$U1.webp';
   insert into storage.objects (bucket_id, name, created_at) values ('player-photos', '$T5/$X/$P1/$O2.webp', now() - interval '2 days')" >/dev/null
pick="select coalesce(string_agg(n, ',' order by n), 'none') from app.scans_to_delete() n"
[ "$(svc "$pick")" = "$T5/$X/$P1/$O2.webp,$T5/$X/$P5/$U2.webp,$T5/$Q/$Q1/$QU.webp,$T5/$Q/$Q2/$FU.webp" ] || fail "job: selection $(svc "$pick")"
[ "$(svc "select count(*) from app.scans_to_delete(1)")" = 1 ] || fail "job: limit"

# The Edge Function deletes through the Storage API (here: the rows), then reports what went; U2 "fails" and stays selected.
q "delete from storage.objects where bucket_id = 'eligibility-scans' and name in ('$T5/$Q/$Q1/$QU.webp', '$T5/$Q/$Q2/$FU.webp', '$T5/$X/$P1/$O2.webp')" >/dev/null
[ "$(svc "select app.scans_deleted(array['$T5/$Q/$Q1/$QU.webp', '$T5/$Q/$Q2/$FU.webp', '$T5/$X/$P1/$O2.webp'])")" = 2 ] || fail "job: records cleared"
[ "$(q "select concat_ws('|', coalesce(scan_path, '-'), coalesce(scan_name, '-'), document_type, document_number, verified_by, version) from app.eligibility_record where id='$QR'")" \
  = "-|-|birth_certificate|12-34|$A|4" ] || fail "job: verified record after deletion"
[ "$(q "select coalesce(scan_path, '-')||document_number from app.eligibility_record where id='$RF'")|$(q "select scan_path from app.eligibility_record where id='$R1'")" \
  = "-77|$T5/$X/$P1/$U1.webp" ] || fail "job: finished record not cleared, or a live record cleared"
[ "$(svc "$pick")" = "$T5/$X/$P5/$U2.webp" ] || fail "job: a failed deletion is not retried: $(svc "$pick")"
# Next run: U2 deleted, but reporting failed; the run after clears a verified record whose file is already gone.
q "delete from storage.objects where bucket_id = 'eligibility-scans' and name = '$T5/$X/$P5/$U2.webp'" >/dev/null
[ "$(svc "$pick")|$(svc "select app.scans_deleted('{}')")|$(q "select coalesce(scan_path, '-') from app.eligibility_record where id='$R2'")" = 'none|1|-' ] \
  || fail "job: verified record with its file gone not cleared"
[ "$(q "select count(*) from storage.objects where bucket_id = 'player-photos' and name = '$T5/$X/$P1/$O2.webp'")" = 1 ] || fail "job: touched another bucket"
[ "$(q "select count(*) filter (where reason = 'Scan deleted')||':'||count(*) filter (where strpos(coalesce(before::text, '') || coalesce(after::text, ''), '$QU') > 0)
       from app.activity_log where table_name = 'eligibility_record'")" = '3:0' ] || fail "job: log rows without the reason, or with the path"

# The schedule: one hourly job by name (applied twice), calling the Edge Function with its URL and secret from Vault.
[ "$(q "select string_agg(jobname||' '||schedule, ',') from cron.job")" = 'delete-eligibility-scans 17 * * * *' ] || fail "cron: job"
[ "$(q "select (command ~ 'net\.http_post') and (command ~ 'vault\.decrypted_secrets') and command ~ 'scan_cleanup_secret' from cron.job")" = t ] \
  || fail "cron: command"
! (echo "begin; drop schema cron cascade;"; cat "$dir/0016_verify_eligibility.sql") | psql >/dev/null 2>&1 || fail "0016 applied without pg_cron"

# --- Approve, return or withdraw a Team (Story 2.8). A organises T5 (S5 in registration: Squad 2 to 3, Staff manager and
# coach; S6 started); B organises T2. Q (A's paper Team) is submitted with 2 Players and a manager; G6 holds Q's grant, G5
# Y's (Y invited). app.draw_team lists only approved Teams, through the reader's RLS.
apt() { tc "$1" "approve_team('$(cmd "$2")', '$3')"; }
ret() { tc "$1" "return_team('$(cmd "$2")', '$3', $4)"; }
wd() { tc "$1" "withdraw_team('$(cmd "$2")', '$3')"; }
qst() { q "select status||'/'||coalesce(return_note, '-')||'/'||version from app.team where id='$Q'"; }
draw() { as "$1" "select coalesce(string_agg(code, ',' order by code), 'none') from app.draw_team"; }
qv=$(ver $Q)
[ "$(qst)" = "submitted/-/$qv" ] || fail "review: fixture $(qst)"

# Fences: Q's own grant, another Team's grant and another Tournament's Organiser can't review; anon can't call.
for who in $G6 $G5 $B; do
  [ "$(apt $who 1600 $Q)|$(ret $who 1601 $Q "'x'")|$(wd $who 1602 $Q)" = 'not_authorized|not_authorized|not_authorized' ] \
    || fail "leak: $who reviewed Q"
  for r in 1600 1601 1602; do redo $r; done
done
for f in "approve_team('$(cmd 1603)', '$Q')" "return_team('$(cmd 1603)', '$Q', 'x')" "withdraw_team('$(cmd 1603)', '$Q')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
[ "$(qst)" = "submitted/-/$qv" ] || fail "leak: a refused review wrote"

# Refusals: not sent for review, no note, a started Season, the Line-up rules in words.
[ "$(apt $A 1604 $Y)|$(ret $A 1605 $Y "'Fix it'")|$(ret $A 1606 $Q "'   '")|$(ret $A 1607 $Q "null")|$(ret $A 1608 $Q "repeat('x', 501)")|$(apt $A 1609 $Z)" \
  = 'team_not_submitted|team_not_submitted|note_invalid|note_invalid|note_invalid|season_started' ] || fail "review: refusals"
q "update app.season set staff_roles = '{coach}' where id = '$S5'" >/dev/null
[ "$(msg $A "approve_team('$(cmd 1610)', '$Q')")|$(qst)" = "Manager isn't an allowed Staff role.|submitted/-/$qv" ] || fail "approve: Line-up rules"
q "update app.season set staff_roles = '{manager,coach}' where id = '$S5'" >/dev/null

# Approve: status approved (version kept), in the Draw for A only; a repeat is ok; the manager's form is read-only, the
# Organiser still edits.
[ "$(apt $A 1611 $Q)|$(qst)|$(apt $A 1612 $Q)" = "ok|approved/-/$qv|ok" ] || fail "approve"
[ "$(draw $A)|$(draw $B)|$(draw $G5)" = 'PSF|none|none' ] || fail "draw_team: $(draw $A) $(draw $B) $(draw $G5)"
[ "$(et $G6 1613 $Q $qv "name => 'Late'")|$(ep $G6 1614 $Q $Q1 "$(pv $Q1), name => 'Late'")|$(tc $G6 "submit_team('$(cmd 1615)', '$Q')")" \
  = 'team_approved|team_approved|team_approved' ] || fail "approved: manager not locked"
[ "$(et $A 1616 $Q $qv "kit_colour => '#1d4ed8'")" = ok ] || fail "approved: Organiser locked"
qv=$(ver $Q)
[ "$(q "select count(*)||':'||bool_and(actor = '$A') from app.activity_log where command_id = '$(cmd 1611)' and after->>'status' = 'approved'")" = '1:true' ] \
  || fail "approve: log row"

# Return with a note (trimmed): returned, out of the Draw; the manager reads the note, edits and sends again.
[ "$(ret $A 1620 $Q "'  Add the coach''s name.  '")|$(qst)" = "ok|returned/Add the coach's name./$qv" ] || fail "return: $(qst)"
[ "$(as $G6 "select status||'/'||return_note from app.team")|$(as $B "select count(*) from app.team where id='$Q'")|$(draw $A)" \
  = "returned/Add the coach's name.|0|none" ] || fail "return: reads"
# FT-17: a Team sent on paper has neither logo nor contact; its manager adds both before sending again.
q "update app.team set logo_path = 'x', contact_phone = '9800000000' where id = '$Q'" >/dev/null
# FT-11: a manager sending needs a scan (or a verified record) for every Player.
q "insert into app.eligibility_record (id, tournament_id, player_id, season_id, document_type, document_number, scan_path, scan_name)
   select gen_random_uuid(), '$T5', e.player_id, '$S5', 'emis', '1', 'x/'||e.player_id||'.webp', 'doc.webp' from app.squad_entry e where e.team_id = '$Q'
   on conflict (player_id, season_id) do update set document_type = coalesce(app.eligibility_record.document_type, 'emis'),
     document_number = coalesce(app.eligibility_record.document_number, '1'),
     scan_path = coalesce(app.eligibility_record.scan_path, excluded.scan_path), scan_name = coalesce(app.eligibility_record.scan_name, excluded.scan_name)
   where app.eligibility_record.verified_at is null" >/dev/null
[ "$(apt $A 1621 $Q)|$(ep $G6 1622 $Q $Q1 "$(pv $Q1), name => 'Sita K. Rana'")|$(tc $G6 "submit_team('$(cmd 1623)', '$Q')")|$(q "select status from app.team where id='$Q'")" \
  = 'team_not_submitted|ok|ok|submitted' ] || fail "return: manager edits and sends again"

# 0093: a Team confirmed before its Squad is approved for the Draw while its manager's link stays open; sending, returning and approving the Squad
# never take it out of the Draw, and only a whole approval locks the link.
cft() { tc "$1" "confirm_team('$(cmd "$2")', '$Q')"; }
sst() { q "select status||'/'||coalesce(squad_state, '-') from app.team where id='$Q'"; }
[ "$(cft $B 93001)|$(cft $G6 93002)|$(sst)" = 'not_authorized|not_authorized|submitted/-' ] || fail "confirm: fences"
[ "$(cft $A 93003)|$(sst)|$(draw $A)" = 'ok|approved/sent|PSF' ] || fail "confirm: a sent Team: $(sst)"
[ "$(ret $A 93004 $Q "'One more Player'")|$(sst)|$(draw $A)|$(apt $A 93005 $Q)|$(ret $A 93006 $Q "'again'")" = 'ok|approved/due|PSF|team_not_submitted|team_not_submitted' ] \
  || fail "confirm: returned: $(sst)"
[ "$(et $G6 93007 $Q $(ver $Q) "kit_colour => '#1d4ed9'")|$(tc $G6 "submit_team('$(cmd 93008)', '$Q')")|$(sst)|$(tc $G6 "submit_team('$(cmd 93009)', '$Q')")" = 'ok|ok|approved/sent|ok' ] \
  || fail "confirm: manager registers late: $(sst)"
[ "$(apt $A 93010 $Q)|$(sst)|$(tc $G6 "submit_team('$(cmd 93011)', '$Q')")|$(cft $A 93012)|$(sst)" = 'ok|approved/-|team_approved|ok|approved/-' ] || fail "confirm: approved: $(sst)"
q "update app.team set status = 'returned' where id='$Q'" >/dev/null
[ "$(cft $A 93013)|$(sst)|$(draw $A)" = 'ok|approved/due|PSF' ] || fail "confirm: a Team with no Squad sent"
q "update app.team set squad_state = null where id='$Q'" >/dev/null

# Withdraw (from any status): read-only for everyone, out of the Draw; the grant still reads; repeat ok; review refused.
[ "$(apt $A 1630 $Q)|$(wd $A 1631 $Q)|$(q "select status from app.team where id='$Q'")|$(wd $A 1632 $Q)|$(draw $A)" = 'ok|ok|withdrawn|ok|none' ] \
  || fail "withdraw"
[ "$(et $G6 1633 $Q $(ver $Q) "name => 'Back'")|$(et $A 1634 $Q $(ver $Q) "name => 'Back'")|$(ap $A 1635 $Q $Q4 "name => 'Z', shirt_number => 30, date_of_birth => '$grown', consent => false")|$(tc $A "submit_team('$(cmd 1636)', '$Q')")" \
  = 'team_withdrawn|team_withdrawn|team_withdrawn|team_withdrawn' ] || fail "withdrawn: still editable"
[ "$(apt $A 1637 $Q)|$(ret $A 1638 $Q "'x'")|$(as $G6 "select count(*) from app.team")" = 'team_withdrawn|team_withdrawn|1' ] || fail "withdrawn: review or read"

# --- Links close at the deadline; reopen one for a reason (Story 2.9). A organises T5 (S5 in registration); B organises T2.
# G1 holds X's grant, G5 Y's. A link is open through the deadline day in Asia/Kathmandu; a grant's command counts by its
# x-entered-at header (capped at now) if received within app.grace_window(). The check widens the window to 2 days to
# place "now" inside it, then puts it back.
at_() { psql <<<"begin; set local role authenticated; set local request.jwt.claims to '{\"sub\":\"$1\"}';
  set local request.headers to '{\"x-entered-at\":\"$2\"}'; select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.$3 r; commit;"; }
kit() { echo "kit_colour => '#$(printf '%06x' "$1")'"; }
today=$(q "select (now() at time zone 'Asia/Kathmandu')::date")
deadline() { q "update app.season set registration_deadline = '$1' where id='$S5'" >/dev/null; }
closes=$(q "select (('$today'::date)::timestamp) at time zone 'Asia/Kathmandu'")
[ "$(q "select app.grace_window()")" = '01:00:00' ] || fail "deadline: grace window"
ast_="add_staff('$(cmd 1709)', '$X', gen_random_uuid(), 'Late', 'coach')"
LX6=81111111-0000-4000-8000-000000000029 TX6=${TK1/A/6}
[ "$(ri $A 1699 $S5 $X $LX6 $(hash $TX6))|$(rd $G1 1698 $TX6)" = 'ok|ok' ] || fail "deadline: fixture grant"

# Open through the deadline day: a grant edits with no header (counts as now).
deadline "$today"
[ "$(et $G5 1700 $Y $(ver $Y) "$(kit 1)")" = ok ] || fail "deadline: open on the deadline day"
# Closed since midnight: entered before the close and received within the window is accepted; entered after, or no header,
# a future (capped) or unreadable one, refused; the Squad too. The Organiser still edits.
deadline "$(q "select '$today'::date - 1")"
q "create or replace function app.grace_window() returns interval language sql immutable security definer set search_path = '' as \$\$ select interval '2 days' \$\$" >/dev/null
[ "$(at_ $G5 "$(q "select '$closes'::timestamptz - interval '1 minute'")" "edit_team('$(cmd 1701)', '$Y', $(ver $Y), $(kit 2))")" = ok ] \
  || fail "deadline: entered before the close, within the window"
r=$(echo "$(at_ $G5 "$(q "select '$closes'::timestamptz + interval '1 minute'")" "edit_team('$(cmd 1702)', '$Y', $(ver $Y), $(kit 3))")|$(et $G5 1703 $Y $(ver $Y) "$(kit 3)")|$(at_ $G5 2999-01-01T00:00:00Z "edit_team('$(cmd 1704)', '$Y', $(ver $Y), $(kit 3))")|$(at_ $G5 nonsense "edit_team('$(cmd 1705)', '$Y', $(ver $Y), $(kit 3))")|$(at_ $G1 "$(q "select '$closes'::timestamptz + interval '1 minute'")" "$ast_")"); [ "$r" \
  = 'registration_closed|registration_closed|registration_closed|registration_closed|registration_closed' ] || fail "deadline: late commands accepted: $r"
[ "$(msg $G5 "edit_team('$(cmd 1703)', '$Y', $(ver $Y), $(kit 3))")" = 'Not allowed.' ] || fail "deadline: stored refusal"
[ "$(et $A 1706 $Y $(ver $Y) "$(kit 4)")" = ok ] || fail "deadline: Organiser locked out"
# Outside the window (the real 1 hour, deadline two days back): entered before the close is refused too.
q "create or replace function app.grace_window() returns interval language sql immutable security definer set search_path = '' as \$\$ select interval '1 hour' \$\$" >/dev/null
deadline "$(q "select '$today'::date - 2")"
[ "$(at_ $G5 "$(q "select '$closes'::timestamptz - interval '1 day 1 minute'")" "edit_team('$(cmd 1707)', '$Y', $(ver $Y), $(kit 5))")" = registration_closed ] \
  || fail "deadline: accepted outside the grace window"
deadline "$(q "select '$today'::date - 1")"

# Reopen: fences first (grants, another Tournament, anon); nothing changes.
ro_() { tc "$1" "reopen_registration_link('$(cmd "$2")', '$3', $4, $5)"; }
reopen() { q "select coalesce(reopened_until::text, '-')||'/'||coalesce(reopen_reason, '-')||'/'||version from app.team where id='$1'"; }
yv=$(ver $Y)
[ "$(ro_ $G5 1710 $Y "'x'" "'$today'")|$(ro_ $G1 1711 $Y "'x'" "'$today'")|$(ro_ $B 1712 $Y "'x'" "'$today'")" = 'not_authorized|not_authorized|not_authorized' ] \
  || fail "leak: reopen by a grant or another Tournament"
out=$(as anon "select app.reopen_registration_link('$(cmd 1713)', '$Y', 'x', '$today')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can reopen: $out"
for f in "grace_window()" "link_closes_at('$Y')" "season_allows('$S5', 'edit_team', '$Y')"; do
  out=$(as $A "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "Organiser can execute $f: $out"
done
# Refusals in words: no reason, a past date, no date, a date after the start.
q "update app.season set starts_on = '$today'::date + 10, ends_on = '$today'::date + 20 where id='$S5'" >/dev/null
[ "$(ro_ $A 1714 $Y "'   '" "'$today'")|$(ro_ $A 1715 $Y "'Injury'" "'$today'::date - 1")|$(ro_ $A 1716 $Y "'Injury'" null)|$(ro_ $A 1717 $Y "'Injury'" "'$today'::date + 11")|$(reopen $Y)" \
  = "reason_invalid|reopen_date_invalid|reopen_date_invalid|reopen_date_invalid|-/-/$yv" ] || fail "reopen: refusals"
[ "$(msg $A "reopen_registration_link('$(cmd 1718)', '$Y', repeat('x', 201), '$today')")" = 'Write a reason of 1 to 200 characters.' ] \
  || fail "reopen: reason in words"
# Reopened through today: only Y's grant edits again (X's stays closed); the reopen and the manager's change carry the reason,
# the change its device (G5's grant); the Team's version is kept by the reopen.
[ "$(ro_ $A 1720 $Y "'  Injury replacement '" "'$today'")|$(reopen $Y)" = "ok|$today/Injury replacement/$yv" ] || fail "reopen"
[ "$(et $G5 1721 $Y $yv "$(kit 6)")|$(et $G1 1722 $X $(ver $X) "$(kit 6)")|$(at_ $G1 "$today" "${ast_//$(cmd 1709)/$(cmd 1719)}")" = 'ok|registration_closed|registration_closed' ] \
  || fail "reopen: not only that Team"
[ "$(q "select reason||':'||actor from app.activity_log where command_id='$(cmd 1720)'")|$(q "select reason||':'||actor from app.activity_log where command_id='$(cmd 1721)'")" \
  = "Injury replacement:$A|Injury replacement:$G5" ] || fail "reopen: log rows"
[ "$(as $G5 "select concat_ws('|', reopened_until, reopen_reason) from app.team")" = "$today|Injury replacement" ] || fail "reopen: the manager reads it"
# Before the deadline a manager's change carries no reason; the reopen date past, the link closes again.
deadline "$today"
[ "$(et $G5 1723 $Y $(ver $Y) "$(kit 7)")|$(q "select coalesce(reason, '-') from app.activity_log where command_id='$(cmd 1723)'")" = 'ok|-' ] \
  || fail "reopen: reason on a change before the deadline"
q "update app.team set reopened_until = '$today'::date - 1 where id='$Y'" >/dev/null
deadline "$(q "select '$today'::date - 1")"
[ "$(et $G5 1724 $Y $(ver $Y) "$(kit 8)")" = registration_closed ] || fail "reopen: past reopen date still open"
q "update app.season set registration_deadline = '2099-11-20', starts_on = null, ends_on = null where id='$S5'" >/dev/null

# --- Delete a Player's photo and personal details on request (Story 2.10). A organises T5 (S5 in registration); B organises
# T2. G1 holds X's grant, G5 Y's. X's P1 (minor, consent from Mina Basnet) has photo V1 and record R1 (scan U1); in P1's
# folders also an old orphan photo O2 and a fresh orphan scan O1. P5's photo V3 and SF1's V2 stay. Q (withdrawn) has Q1.
er() { tc "$1" "erase_player_personal_data('$(cmd "$2")', '$3', '$4', $5)"; }
dob=$(q "select date_of_birth from app.player where id='$P1'")
num=$(q "select document_number from app.eligibility_record where id='$R1'")
[ -n "$dob" ] && [ -n "$num" ] && [ "$(q "select given_by from app.photo_consent where player_id='$P1' and season_id='$S5'")" = 'Mina Basnet' ] \
  && [ "$(q "select photo_path from app.player where id='$P1'")" = "$T5/$X/$P1/$V1.webp" ] || fail "erase: fixture"
v=$(pv $P1)
# A stored conflict answer that carries P1's date of birth (dropped by the erase).
[ "$(ep $A 1800 $X $P1 "$((v - 1)), name => 'Old'")" = version_conflict ] || fail "erase: fixture conflict"

# Fences: X's own grant, another Team's grant, another Tournament's Organiser can't erase; anon and Organisers can't call
# the job's functions. Nothing changes.
[ "$(er $G1 1801 $X $P1 $v)|$(er $G5 1802 $X $P1 $v)|$(er $B 1803 $X $P1 $v)|$(pv $P1)" = "not_authorized|not_authorized|not_authorized|$v" ] \
  || fail "leak: erase by a grant or another Tournament"
for f in "erase_player_personal_data('$(cmd 1804)', '$X', '$P1', $v)" "file_queued('player-photos', 'x')" "photos_to_delete()" "files_deleted('player-photos', '{}')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
for f in "photos_to_delete()" "files_deleted('player-photos', '{}')"; do
  out=$(as $A "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "Organiser can execute $f: $out"
done
[ "$(er $A 1805 $Y $P1 $v)|$(er $A 1806 $X $P1 $((v - 1)))" = 'player_missing|version_conflict' ] || fail "erase: refusals"
r=$(as $A "select app.erase_player_personal_data('$(cmd 1806)', '$X', '$P1', $((v - 1)))")
[ "$(q "select (r->'conflict'->'current') ? 'date_of_birth' from (select '$r'::jsonb r) x")" = f ] || fail "erase: conflict carries personal values: $r"
[ "$(q "select count(*) from app.file_to_delete")" = 0 ] || fail "erase: a refused erase queued files"

r=$(as $A "select app.erase_player_personal_data('$(cmd 1807)', '$X', '$P1', $v)")
[ "$(q "select (r->>'ok')||(r->>'version') from (select '$r'::jsonb r) x")" = "true$((v + 1))" ] || fail "erase: $r"
# Cleared: date of birth, photo, guardian (consent not given), document number and scan; kept: name, Squad entry, type.
[ "$(q "select concat_ws('|', name, coalesce(date_of_birth::text, '-'), coalesce(photo_path, '-'), coalesce(is_cutout::text, '-'), version) from app.player where id='$P1'")" \
  = "$(q "select name from app.player where id='$P1'")|-|-|-|$((v + 1))" ] || fail "erase: player row"
[ "$(q "select count(*) from app.squad_entry where player_id='$P1' and team_id='$X'")|$(q "select string_agg(consent_given||':'||coalesce(given_by, '-'), ',') from app.photo_consent where player_id='$P1'")" \
  = '1|false:-' ] || fail "erase: Squad entry or consent"
[ "$(q "select concat_ws('|', document_type is not null, coalesce(document_number, '-'), coalesce(scan_path, '-'), coalesce(scan_name, '-'), coalesce(scan_uploaded_at::text, '-')) from app.eligibility_record where id='$R1'")" \
  = 't|-|-|-|-' ] || fail "erase: Eligibility record"
# Queued for the Storage API: every file in P1's folders (current and orphan photos and scans); nobody else's.
[ "$(q "select string_agg(bucket_id||':'||name, ',' order by bucket_id, name) from app.file_to_delete")" \
  = "$(q "select string_agg(bucket_id||':'||name, ',' order by bucket_id, name) from storage.objects where name like '%/$P1/%'")" ] || fail "erase: queue"
[ "$(q "select count(*) from app.file_to_delete where name like '%/$P1/%'")" = 4 ] || fail "erase: queue size $(q "select count(*) from app.file_to_delete")"
# Activity log: one row per changed table, with the reason; field names only, never the values.
[ "$(q "select string_agg(table_name||':'||reason, ',' order by table_name) from app.activity_log where command_id='$(cmd 1807)'")" \
  = 'eligibility_record:Personal details deleted on request,photo_consent:Personal details deleted on request,player:Personal details deleted on request' ] \
  || fail "erase: log rows"
[ "$(q "select concat_ws('|', before->>'date_of_birth', before->>'photo_path', after->>'date_of_birth') from app.activity_log where command_id='$(cmd 1807)' and table_name='player'")" \
  = 'date_of_birth|photo_path' ] || fail "erase: log names"
for val in "$dob" "Mina Basnet" "$num" "$V1" "$U1"; do
  [ "$(q "select count(*) from app.activity_log where strpos(coalesce(before::text, '') || coalesce(after::text, ''), \$v\$$val\$v\$) > 0")" = 0 ] \
    || fail "erase: value in the Activity log: $val"
done
# Stored command answers keep no copy of the erased values.
[ "$(q "select count(*) from app.command_result where strpos(result::text, '$dob') > 0 or strpos(result::text, \$v\$Mina Basnet\$v\$) > 0 or strpos(result::text, \$v\$$num\$v\$) > 0")" = 0 ] \
  || fail "erase: values left in command_result"
[ "$(q "select result->>'code' from app.command_result where command_id='$(cmd 1800)'")" = version_conflict ] || fail "erase: stored conflict lost"

# Reads: nobody signs P1's queued photo, the consent gate gives none; other Teams, Tournaments and anon read nothing of P1.
[ "$(as $A "select count(*) from storage.objects where name like '%/$P1/%'")|$(as $G1 "select count(*) from storage.objects where name like '%/$P1/%'")|$(as $A "select count(*) from storage.objects where name like '%/$P5/%'")" \
  = '0|0|1' ] || fail "erase: queued files still readable, or others' photos hidden"
[ "$(gate $A)" = "$P1:null,$P5:null" ] || fail "erase: player_photo_public gives a photo"
[ "$(as $G1 "select concat_ws('|', coalesce(date_of_birth::text, '-'), coalesce(photo_path, '-')) from app.player where id='$P1'")|$(as $G1 "select coalesce(document_number, '-') from app.registration_eligibility() where player_id='$P1'")" \
  = '-|-|-' ] || fail "erase: the Team's own form"
for who in $G5 $B; do
  [ "$(as $who "select count(*) from app.player where id='$P1'")|$(as $who "select count(*) from app.eligibility_record")|$(as $who "select count(*) from app.photo_consent where player_id='$P1'")|$(gate $who)" \
    = '0|0|0|none' ] || fail "leak: $who reads P1 after erase"
done
! as anon "select count(*) from app.player" >/dev/null 2>&1 || [ "$(as anon "select count(*) from app.player")" = 0 ] || fail "leak: anon reads players"

# Repeat: same answer; a new erase with nothing left is ok and changes nothing.
[ "$(as $A "select app.erase_player_personal_data('$(cmd 1807)', '$X', '$P1', $v)")" = "$r" ] || fail "erase: repeat answered differently"
[ "$(er $A 1808 $X $P1 $v)|$(pv $P1)" = "ok|$((v + 1))" ] || fail "erase: nothing left changed the Player"
# A withdrawn Team's Player (Q1, verified) is erased too: number gone, type and verification kept.
[ "$(er $A 1809 $Q $Q1 $(pv $Q1))|$(q "select concat_ws('|', document_type, coalesce(document_number, '-'), verified_at is not null) from app.eligibility_record where id='$QR'")" \
  = 'ok|birth_certificate|-|t' ] || fail "erase: withdrawn Team"

# The job: photos nobody points to (queued now, or a day old), queued scans at once; then the queue empties.
ppick="select coalesce(string_agg(n, ',' order by n), 'none') from app.photos_to_delete() n"
[ "$(svc "$ppick")" = "$(q "select string_agg(name, ',' order by name) from storage.objects where bucket_id='player-photos' and (name like '%/$P1/%' or name like '%/$Q1/%')")" ] \
  || fail "job: photo selection $(svc "$ppick")"
[ "$(svc "$pick")" = "$(q "select string_agg(name, ',' order by name) from storage.objects where bucket_id='eligibility-scans' and name like '%/$P1/%'")" ] \
  || fail "job: queued scans not selected at once $(svc "$pick")"
q "delete from storage.objects where bucket_id = 'player-photos' and (name like '%/$P1/%' or name like '%/$Q1/%')" >/dev/null
nq=$(q "select count(*) from app.file_to_delete where bucket_id = 'player-photos'")
[ "$(svc "select app.files_deleted('player-photos', array['$T5/$X/$P1/$V1.webp'])")|$(svc "$ppick")" = "$nq|none" ] \
  || fail "job: photos reported"
q "delete from storage.objects where bucket_id = 'eligibility-scans' and name = '$T5/$X/$P1/$U1.webp'" >/dev/null
[ "$(svc "select app.files_deleted('eligibility-scans', array['$T5/$X/$P1/$U1.webp'])")|$(svc "$pick")" = "1|$T5/$X/$P1/$O1.webp" ] \
  || fail "job: a failed scan deletion is not retried"
[ "$(q "select count(*) from storage.objects where bucket_id='player-photos' and name in ('$T5/$X/$SF1/$V2.webp', '$T5/$X/$P5/$V3.webp')")|$(q "select count(*) from app.file_to_delete where bucket_id = 'player-photos'")" = '2|0' ] \
  || fail "job: deleted a photo still in use, or the queue kept deleted photos"

# --- Record the live chit Draw (Story 3.1). A organises T6 (S10: 2 groups of 4; 8 approved Teams D1..D8, plus DI invited and
# DW withdrawn; OS is an approved Team of A's other Season S5); B organises T2 (S2 setup). Slot ids are made on the client.
T6=11111111-0000-4000-8000-0000000000d6 S10=21111111-0000-4000-8000-0000000000d6
sid() { printf '71111111-0000-4000-8000-%012d' "$1"; }
dt() { printf '72111111-0000-4000-8000-%012d' "$1"; }
pl() { tc "$1" "place_team_in_draw('$(cmd "$2")', '$S10', '$(sid "$2")', '$(dt "$3")', $4, $5${6:+, $6})"; }
un() { tc "$1" "unplace_team_from_draw('$(cmd "$2")', '$S10', '$(dt "$3")')"; }
rnd() { tc "$1" "place_rest_at_random('$(cmd "$2")', '$S10')"; }
slots() { q "select coalesce(string_agg(grp||'.'||pos||'='||t.code, ' ' order by grp, pos), '-') from app.draw_slot d join app.team t on t.id = d.team_id where d.season_id='$S10'"; }
[ "$(create $A 1900 $T6 $S10 'Draw Cup')" != "" ] || fail "draw: fixture"
q "update app.season set structure = 'groups_knockout', group_count = 2, teams_per_group = 4, qualifiers_per_group = 2 where id='$S10'" >/dev/null
for i in 1 2 3 4 5 6 7 8; do
  q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(dt $i)', '$T6', '$S10', 'Draw team $i', 'D$i', 'approved')" >/dev/null
done
q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(dt 9)', '$T6', '$S10', 'Invited', 'DI', 'invited'),
   ('$(dt 10)', '$T6', '$S10', 'Withdrawn', 'DW', 'withdrawn'), ('$(dt 11)', '$T5', '$S5', 'Other season', 'OS', 'approved')" >/dev/null

# Not before registration: the Season is still in setup.
[ "$(pl $A 1901 1 1 1)|$(un $A 1902 1)|$(rnd $A 1903)" = 'season_setup|season_setup|season_setup' ] || fail "draw: allowed in setup"
q "update app.season set status = 'registration' where id='$S10'" >/dev/null

# Fences: another Tournament's Organiser can't place or send back; anon can't call; no client writes or helper calls.
for who in $B $G1; do
  [ "$(pl $who 1904 1 1 1)|$(un $who 1905 1)|$(rnd $who 1906)" = 'not_authorized|not_authorized|not_authorized' ] || fail "leak: $who recorded the Draw"
  for r in 1904 1905 1906; do redo $r; done
done
for f in "place_team_in_draw('$(cmd 1907)', '$S10', '$(sid 1907)', '$(dt 1)', 1, 1)" "unplace_team_from_draw('$(cmd 1907)', '$S10', '$(dt 1)')" \
         "place_rest_at_random('$(cmd 1907)', '$S10')" "draw_slots('$S10')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
out=$(as $A "select app.draw_slots('$S10')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "Organiser can execute draw_slots: $out"
out=$(as $A "insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T6', '$S10', 1, 1, '$(dt 1)')" 2>&1 || true)
[[ $out == *"permission denied"* ]] || fail "Organiser can write draw_slot: $out"
[ "$(slots)" = - ] || fail "draw: a refused command wrote"

# Only approved Teams of the same Season, and slots the Structure offers.
[ "$(pl $A 1910 9 1 1)|$(pl $A 1911 10 1 1)|$(pl $A 1912 11 1 1)|$(pl $A 1913 99 1 1)" = 'team_not_approved|team_not_approved|team_not_approved|team_not_approved' ] \
  || fail "draw: unapproved Teams placed"
[ "$(pl $A 1914 1 3 1)|$(pl $A 1915 1 1 5)|$(pl $A 1916 1 0 1)|$(pl $A 1917 1 1 0)" = 'slot_invalid|slot_invalid|slot_invalid|slot_invalid' ] || fail "draw: slot out of range"
q "update app.season set structure = 'league' where id='$S10'" >/dev/null
[ "$(pl $A 1918 1 1 1)|$(rnd $A 1919)" = 'no_draw|no_draw' ] || fail "draw: a League has a Draw"
q "update app.season set structure = 'groups_knockout' where id='$S10'" >/dev/null
[ "$(slots)" = - ] || fail "draw: refusals wrote"

# Place: a row with the Team, version 1, logged; a repeat answers alike; the same Team in the same slot again is ok.
r1=$(as $A "select app.place_team_in_draw('$(cmd 1920)', '$S10', '$(sid 1920)', '$(dt 1)', 1, 1)")
[ "$(q "select (r->>'ok')||(r->>'version')||(r->>'complete') from (select '$r1'::jsonb r) x")" = true1false ] || fail "place: $r1"
[ "$(as $A "select app.place_team_in_draw('$(cmd 1920)', '$S10', '$(sid 1920)', '$(dt 1)', 1, 1)")" = "$r1" ] || fail "place: repeat answered differently"
[ "$(slots)" = '1.1=D1' ] || fail "place: $(slots)"
[ "$(q "select count(*)||':'||bool_and(actor = '$A') from app.activity_log where command_id='$(cmd 1920)' and table_name = 'draw_slot' and op = 'insert'")" = '1:true' ] \
  || fail "place: log row"
[ "$(pl $A 1921 1 1 1)|$(pl $A 1922 1 1 2)|$(pl $A 1923 2 1 1)" = 'ok|team_placed|version_conflict' ] || fail "place: repeat, moved Team, taken slot"
[ "$(slots)" = '1.1=D1' ] || fail "place: refusals changed the Draw"
[ "$(pl $A 1924 3 1 2 0)" = ok ] || fail "place: a wrong expected_version on an empty slot"

# Taken slot: the conflict names the occupant and a role-free name; Use mine (expected_version = theirs) replaces them.
r=$(as $A "select app.place_team_in_draw('$(cmd 1925)', '$S10', '$(sid 1925)', '$(dt 2)', 1, 1)")
[ "$(q "select (r->>'code')||(r->'conflict'->>'current_version')||(r->'conflict'->'current'->>'team_id')||(r->'conflict'->>'changed_by') from (select '$r'::jsonb r) x")" = "version_conflict1$(dt 1)a" ] \
  || fail "place: conflict envelope $r"
[ "$(pl $A 1926 2 1 1 1)|$(slots)" = 'ok|1.1=D2 1.2=D3' ] || fail "place: Use mine"

# Send back: the slot empties, a repeat and a Team never placed are ok.
[ "$(un $A 1930 3)|$(slots)|$(un $A 1931 3)|$(un $A 1932 1)" = 'ok|1.1=D2|ok|ok' ] || fail "unplace"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 1930)' and table_name = 'draw_slot' and op = 'delete'")" = 1 ] || fail "unplace: log row"

# Seeds stay: D1 and D8 pinned, then the rest at random, in one command; every Team in a distinct slot of a Structure slot.
[ "$(pl $A 1933 1 1 2)|$(pl $A 1934 8 2 4)|$(slots)" = 'ok|ok|1.1=D2 1.2=D1 2.4=D8' ] || fail "seeds: $(slots)"
r=$(as $A "select app.place_rest_at_random('$(cmd 1935)', '$S10')")
[ "$(q "select (r->>'ok')||(r->>'placed')||(r->>'complete') from (select '$r'::jsonb r) x")" = true5true ] || fail "random: $r"
[ "$(q "select count(*)||':'||count(distinct team_id)||':'||count(distinct (grp, pos)) from app.draw_slot where season_id='$S10'")" = '8:8:8' ] || fail "random: not 8 distinct"
[ "$(q "select string_agg(code, ',' order by code) from app.team t join app.draw_slot d on d.team_id = t.id where d.season_id='$S10' and grp between 1 and 2 and pos between 1 and 4")" = D1,D2,D3,D4,D5,D6,D7,D8 ] \
  || fail "random: Teams outside the groups"
[ "$(q "select string_agg(t.code, ',' order by t.code) from app.draw_slot d join app.team t on t.id = d.team_id where (grp, pos) in ((1,1), (1,2), (2,4))")" = D1,D2,D8 ] \
  || fail "random: a seed moved"
[ "$(as $A "select (r->>'placed')||(r->>'complete') from app.place_rest_at_random('$(cmd 1936)', '$S10') r")" = 0true ] || fail "random: nothing left"
[ "$(as $A "select app.place_rest_at_random('$(cmd 1935)', '$S10')")" = "$r" ] || fail "random: repeat answered differently"
# Every placement can still be sent back one by one; the last one back in completes the Draw.
last=$(q "select grp||','||pos from app.draw_slot where team_id='$(dt 5)'")
[ "$(un $A 1939 5)|$(as $A "select (r->>'ok')||(r->>'complete') from app.place_team_in_draw('$(cmd 1940)', '$S10', '$(sid 1940)', '$(dt 5)', $last) r")" = 'ok|truetrue' ] \
  || fail "complete flag on the last placement"

# Knockout-only: bracket slots 1..8 in group 0; group numbers are invalid; random fills the rest.
q "delete from app.draw_slot where season_id='$S10'; update app.season set structure = 'knockout' where id='$S10'" >/dev/null
[ "$(pl $A 1950 1 0 1)|$(pl $A 1951 2 1 1)|$(pl $A 1952 3 0 9)|$(slots)" = 'ok|slot_invalid|slot_invalid|0.1=D1' ] || fail "knockout: $(slots)"
[ "$(as $A "select (r->>'placed')||(r->>'complete') from app.place_rest_at_random('$(cmd 1953)', '$S10') r")" = 7true ] || fail "knockout: random"
[ "$(q "select count(distinct pos)||':'||min(pos)||':'||max(pos) from app.draw_slot where season_id='$S10' and grp = 0")" = '8:1:8' ] || fail "knockout: slots"

# Leaks: another Tournament sees no slot and no log row; anon reads nothing.
[ "$(as $B "select count(*) from app.draw_slot")|$(as $B "select count(*) from app.activity_log where table_name = 'draw_slot'")|$(as $A "select count(*) from app.draw_slot")" = '0|0|8' ] \
  || fail "leak: another Tournament reads the Draw"
out=$(as anon "select count(*) from app.draw_slot" 2>&1 || true)
[[ $out == *"permission denied"* ]] || fail "leak: anon reads the Draw: $out"
# B naming its own Season with T6's Team places nothing.
S2n=$(q "select id from app.season where tournament_id='$T2'")
[ "$(as $B "select r->>'code' from app.place_team_in_draw('$(cmd 1960)', '$S2n', '$(sid 1960)', '$(dt 1)', 1, 1) r")" != ok ] \
  && [ "$(as $B "select count(*) from app.draw_slot")" = 0 ] || fail "leak: B placed in its own Season"

# --- Suggested fixtures (Story 3.2). Same Season S10 (knockout, 8 Teams all placed); A organises it, B and G1 do not.
mid() { printf '73111111-0000-4000-8000-%012d' "$1"; }
# A SQL jsonb expression: $2 Fixtures, ids mid($1 + i), Team i v Team i+1.
fx() { echo "(select jsonb_agg(jsonb_build_object('id', format('73111111-0000-4000-8000-%s', lpad(($1 + i)::text, 12, '0')), 'stage', 'knockout',
  'round', 'Round 1', 'label', 'QF' || i, 'ord', i, 'home_team', format('72111111-0000-4000-8000-%s', lpad(i::text, 12, '0')),
  'away_team', format('72111111-0000-4000-8000-%s', lpad((i + 1)::text, 12, '0')), 'home_src', null, 'away_src', null)) from generate_series(1, $2) i)"; }
sf() { tc "$1" "suggest_fixtures('$(cmd "$2")', '$S10', $3${4:+, $4})"; }
ms() { q "select count(*) from app.match where season_id='$S10'"; }
for who in $B $G1; do
  [ "$(sf $who 1981 "$(fx 100 3)")" = not_authorized ] || fail "leak: $who suggested Fixtures"
  redo 1981
done
out=$(as anon "select app.suggest_fixtures('$(cmd 1982)', '$S10', '[]'::jsonb)" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute suggest_fixtures: $out"
out=$(as $A "insert into app.match (id, tournament_id, season_id, stage, round, ord) values (gen_random_uuid(), '$T6', '$S10', 'group', 'x', 1)" 2>&1 || true)
[[ $out == *"permission denied"* ]] || fail "Organiser can write match: $out"
# Refusals write nothing: a bad list, duplicate order, an unapproved or foreign Team, an incomplete Draw.
[ "$(sf $A 1983 "'[]'::jsonb")|$(sf $A 1984 "'{}'::jsonb")|$(sf $A 1985 "(select jsonb_set($(fx 100 2), '{1,ord}', '1'))")" = 'fixtures_invalid|fixtures_invalid|fixtures_invalid' ] \
  || fail "fixtures: bad lists"
[ "$(sf $A 1986 "(select jsonb_set($(fx 100 2), '{0,stage}', '\"cup\"'))")" = fixtures_invalid ] || fail "fixtures: bad stage"
[ "$(sf $A 1987 "(select jsonb_set($(fx 100 2), '{0,home_team}', '\"$(dt 9)\"'))")|$(sf $A 1988 "(select jsonb_set($(fx 100 2), '{0,away_team}', '\"$(dt 11)\"'))")" \
  = 'team_not_approved|team_not_approved' ] || fail "fixtures: unapproved or foreign Team"
pos8=$(q "select pos from app.draw_slot where team_id='$(dt 8)'")
q "delete from app.draw_slot where team_id='$(dt 8)'" >/dev/null
[ "$(sf $A 1989 "$(fx 100 3)")" = draw_incomplete ] || fail "fixtures: incomplete Draw"
q "insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T6', '$S10', 0, $pos8, '$(dt 8)')" >/dev/null
[ "$(ms)" = 0 ] || fail "fixtures: refusals wrote"
# Suggest: rows with version 1, status scheduled, no score, logged; a repeat answers alike; a second list is refused until replace.
r1=$(as $A "select app.suggest_fixtures('$(cmd 1990)', '$S10', $(fx 100 3))")
[ "$(q "select (r->>'ok')||(r->>'count') from (select '$r1'::jsonb r) x")" = true3 ] || fail "fixtures: $r1"
[ "$(as $A "select app.suggest_fixtures('$(cmd 1990)', '$S10', $(fx 100 3))")" = "$r1" ] || fail "fixtures: repeat answered differently"
[ "$(q "select count(*)||':'||min(version)||':'||min(status)||':'||count(hg)||':'||count(kick_off) from app.match")" = '3:1:scheduled:0:0' ] || fail "fixtures: row shape"
[ "$(q "select count(*)||':'||bool_and(actor = '$A') from app.activity_log where command_id='$(cmd 1990)' and table_name = 'match' and op = 'insert'")" = '3:true' ] \
  || fail "fixtures: log rows"
[ "$(sf $A 1991 "$(fx 200 2)")|$(sf $A 1992 "$(fx 100 2)" true)" = 'fixtures_exist|already_exists' ] || fail "fixtures: second list or reused id"
[ "$(sf $A 1993 "$(fx 200 2)" true)|$(ms)|$(q "select string_agg(id::text, ',' order by ord) from app.match")" = "ok|2|$(mid 201),$(mid 202)" ] || fail "fixtures: replace"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 1993)' and table_name = 'match' and op = 'delete'")" = 3 ] || fail "fixtures: replace log"
# Leaks: another Tournament sees no Fixture and no log row; anon reads nothing.
[ "$(as $B "select count(*) from app.match")|$(as $B "select count(*) from app.activity_log where table_name = 'match'")|$(as $A "select count(*) from app.match")" = '0|0|2' ] \
  || fail "leak: another Tournament reads Fixtures"
out=$(as anon "select count(*) from app.match" 2>&1 || true)
[[ $out == *"permission denied"* ]] || fail "leak: anon reads Fixtures: $out"
# A League needs no Draw.
q "delete from app.draw_slot where season_id='$S10'; update app.season set structure = 'league' where id='$S10'" >/dev/null
[ "$(sf $A 1994 "$(fx 300 2)" true)|$(ms)" = 'ok|2' ] || fail "fixtures: League without a Draw"
# Put the Draw back for the started-Season check below.
q "update app.season set structure = 'knockout' where id='$S10'" >/dev/null
for i in 1 2 3 4 5 6 7 8; do
  q "insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T6', '$S10', 0, $i, '$(dt $i)')" >/dev/null
done

# --- Arrange, schedule and publish Fixtures (Story 3.3). S10 has 2 Fixtures M1 (ord 1) and M2 (ord 2), version 1, no kick-off.
M1=$(mid 301) M2=$(mid 302)
sw() { tc "$1" "swap_fixtures('$(cmd "$2")', '$S10', '$3', $4, '$5', $6)"; }
ko() { tc "$1" "set_kick_off('$(cmd "$2")', '$S10', '$3', $4, '$5'::timestamptz)"; }
pub() { tc "$1" "publish_fixtures('$(cmd "$2")', '$S10')"; }
ords() { q "select string_agg(ord||':'||version, ' ' order by id) from app.match where season_id='$S10'"; }
for who in $B $G1; do
  [ "$(sw $who 2001 $M1 1 $M2 1)|$(ko $who 2002 $M1 1 '2026-11-12 10:00+05:45')|$(pub $who 2003)" = 'not_authorized|not_authorized|not_authorized' ] \
    || fail "leak: $who arranged Fixtures"
  redo 2001; redo 2002; redo 2003
done
for f in "swap_fixtures('$(cmd 2004)', '$S10', '$M1', 1, '$M2', 1)" "set_kick_off('$(cmd 2004)', '$S10', '$M1', 1, now())" "publish_fixtures('$(cmd 2004)', '$S10')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
# Swap: the two Matches exchange order and both versions bump; a repeat answers alike; refusals write nothing.
r1=$(as $A "select app.swap_fixtures('$(cmd 2010)', '$S10', '$M1', 1, '$M2', 1)")
[ "$(ords)" = "2:2 1:2" ] || fail "swap: $r1 / $(ords)"
[ "$(as $A "select app.swap_fixtures('$(cmd 2010)', '$S10', '$M1', 1, '$M2', 1)")" = "$r1" ] && [ "$(ords)" = "2:2 1:2" ] || fail "swap: repeat"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 2010)' and table_name='match' and op='update'")" = 2 ] || fail "swap: log rows"
[ "$(sw $A 2011 $M1 1 $M2 2)|$(sw $A 2012 $M1 2 $M1 2)|$(sw $A 2013 $M1 2 "$(mid 999)" 1)" = 'version_conflict|match_missing|match_missing' ] || fail "swap: refusals"
[ "$(as $A "select r->'conflict'->'resend' from app.swap_fixtures('$(cmd 2014)', '$S10', '$M1', 1, '$M2', 2) r")" = '{"version_a": 2, "version_b": 2}' ] || fail "swap: resend"
[ "$(ords)" = "2:2 1:2" ] || fail "swap: refusals wrote"
[ "$(sw $A 2015 $M1 2 $M2 2)" = ok ] && [ "$(ords)" = "1:3 2:3" ] || fail "swap: back"
# Kick-off: a Kathmandu day inside the Season's dates only (23:30 Kathmandu on the 20th is 17:45 UTC; 00:30 on the 21st is outside).
q "update app.season set starts_on = '2026-11-10', ends_on = '2026-11-20' where id='$S10'" >/dev/null
[ "$(ko $A 2020 $M1 3 '2026-11-09 23:59+05:45')|$(ko $A 2021 $M1 3 '2026-11-20 23:59+05:45')|$(ko $A 2022 $M1 3 '2026-11-21 00:30+05:45')" \
  = 'kickoff_outside_season|ok|kickoff_outside_season' ] || fail "kick-off: season dates"
[ "$(ko $A 2023 $M1 3 '2026-11-12 10:00+05:45')|$(ko $A 2024 $(mid 999) 1 '2026-11-12 10:00+05:45')" = 'version_conflict|match_missing' ] || fail "kick-off: stale or unknown"
[ "$(q "select version||' '||(kick_off at time zone 'Asia/Kathmandu') from app.match where id='$M1'")" = '4 2026-11-20 23:59:00' ] || fail "kick-off: stored"
# Publish needs every Match to have a kick-off, then sets the time once; a published Season can't be suggested again.
[ "$(pub $A 2030)" = kickoff_missing ] && [ "$(q "select fixtures_published_at is null from app.season where id='$S10'")" = t ] || fail "publish: missing kick-off"
[ "$(ko $A 2031 $M2 3 '2026-11-12 10:00+05:45')|$(pub $A 2032)" = 'ok|ok' ] || fail "publish: ok"
p1=$(q "select fixtures_published_at from app.season where id='$S10'")
[ -n "$p1" ] && [ "$(pub $A 2033)" = ok ] && [ "$(q "select fixtures_published_at from app.season where id='$S10'")" = "$p1" ] || fail "publish: twice"
[ "$(sf $A 2034 "$(fx 500 2)" true)|$(ms)" = 'fixtures_published|2' ] || fail "publish: suggest again"
# Edits still save after publishing (before the Season starts).
[ "$(sw $A 2035 $M1 4 $M2 4)|$(ko $A 2036 $M1 5 '2026-11-13 10:00+05:45')" = 'ok|ok' ] || fail "publish: edits after"
# Leaks: another Tournament sees no published time on this Season.
[ "$(as $B "select count(*) from app.season where fixtures_published_at is not null")" = 0 ] || fail "leak: published Season visible"
q "update app.season set fixtures_published_at = null, starts_on = null, ends_on = null where id='$S10'" >/dev/null

# After the Season starts the Draw is locked.
q "update app.season set status = 'started' where id='$S10'" >/dev/null
[ "$(un $A 1970 1)|$(rnd $A 1971)|$(pl $A 1972 1 0 1)" = 'season_started|season_started|season_started' ] || fail "draw: started Season still changes"
[ "$(as $A "select count(*) from app.draw_slot")" = 8 ] || fail "draw: a locked Draw changed"
# The Season has started: Fixtures can't be suggested or replaced.
[ "$(sf $A 1980 "$(fx 400 3)" true)|$(ms)" = 'confirmation_required|2' ] || fail "fixtures: allowed after start"
[ "$(sw $A 2040 $M1 6 $M2 5)|$(ko $A 2041 $M1 6 '2026-11-13 10:00+05:45')|$(pub $A 2042)" = 'confirmation_required|confirmation_required|confirmation_required' ] || fail "fixtures: arranged after start without confirming"

# --- Standings and knockout progression (Story 3.4). A organises T7 (S11: 2 groups of 3, X1..X3 in Group A, X4..X6 in Group B,
# semi-finals A1 v B2 and B1 v A2, then the Final); B and G1 do not. Results are seeded with SQL: no command writes a score yet.
T7=11111111-0000-4000-8000-0000000000d7 S11=21111111-0000-4000-8000-0000000000d7
xt() { printf '74111111-0000-4000-8000-%012d' "$1"; }
xm() { printf '75111111-0000-4000-8000-%012d' "$1"; }
shoot() { tc "$1" "record_tiebreak_shootout('$(cmd "$2")', '$S11', '$(sid "$2")', '$(xt "$3")', '$(xt "$4")')"; }
st() { as $A "select string_agg(s.grp||'.'||s.pos||'='||t.code||':'||s.pts||(case when s.provisional then '?' else '' end), ' ' order by s.grp, s.pos)
  from app.standings('$S11') s join app.team t on t.id = s.team_id"; }
sides() { as $A "select string_agg(coalesce(h.code, r.home_src, '-')||'v'||coalesce(a.code, r.away_src, '-'), ' ' order by m.ord)
  from app.match_sides('$S11') r join app.match m on m.id = r.match_id left join app.team h on h.id = r.home_team_id
  left join app.team a on a.id = r.away_team_id where m.stage = 'knockout'"; }
gm() { q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id) values ('$(xm "$1")', '$T7', '$S11', 'group', 'Group', $1, '$(xt "$2")', '$(xt "$3")')" >/dev/null; }
fin() { q "update app.match set status = 'finished', hg = $2, ag = $3 where id = '$(xm "$1")'" >/dev/null; }
[ "$(create $A 2100 $T7 $S11 'Standings Cup')" != "" ] || fail "standings: fixture"
q "update app.season set structure = 'groups_knockout', group_count = 2, teams_per_group = 3, qualifiers_per_group = 2 where id='$S11'" >/dev/null
for i in 1 2 3 4 5 6; do
  q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(xt $i)', '$T7', '$S11', 'Standing team $i', 'X$i', 'approved');
     insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T7', '$S11', $(( (i - 1) / 3 + 1 )), $(( (i - 1) % 3 + 1 )), '$(xt $i)')" >/dev/null
done
gm 1 1 2; gm 2 2 3; gm 3 3 1; gm 4 4 5; gm 5 5 6; gm 6 4 6
q "insert into app.match (id, tournament_id, season_id, stage, round, label, ord, home_src, away_src) values
  ('$(xm 20)', '$T7', '$S11', 'knockout', 'SF', 'SF1', 20, 'A1', 'B2'), ('$(xm 21)', '$T7', '$S11', 'knockout', 'SF', 'SF2', 21, 'B1', 'A2'),
  ('$(xm 22)', '$T7', '$S11', 'knockout', 'Final', 'Final', 22, 'Winner SF1', 'Winner SF2')" >/dev/null
# No result yet: every row on 0, no shootout needed, labels kept.
[ "$(st)" = '1.1=X1:0 1.2=X2:0 1.3=X3:0 2.1=X4:0 2.2=X5:0 2.3=X6:0' ] || fail "standings: empty table $(st)"
[ "$(sides)" = 'A1vB2 B1vA2 Winner SF1vWinner SF2' ] || fail "standings: labels $(sides)"
# Fences: another Tournament's Organiser reads nothing and records nothing; anon can't call; no client writes; helpers closed.
[ "$(as $B "select count(*) from app.standings('$S11')")|$(as $B "select count(*) from app.match_sides('$S11')")|$(as $A "select count(*) from app.match_sides('$S11')")" = '0|0|9' ] \
  || fail "leak: another Tournament reads standings or sides"
[ "$(as $B "select count(*) from app.tiebreak_shootout")|$(as $B "select count(*) from app.match where season_id = '$S11'")" = '0|0' ] || fail "leak: shootouts or Matches visible"
for f in "standings('$S11')" "match_sides('$S11')" "record_tiebreak_shootout('$(cmd 2101)', '$S11', '$(sid 2101)', '$(xt 1)', '$(xt 2)')" "standings_calc('$S11')" "match_resolve('$S11')"; do
  out=$(as anon "select * from app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
for f in "standings_calc('$S11')" "match_resolve('$S11')"; do
  out=$(as $A "select * from app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "Organiser can execute $f: $out"
done
out=$(as anon "select count(*) from app.tiebreak_shootout" 2>&1 || true)
[[ $out == *"permission denied"* ]] || fail "leak: anon reads shootouts: $out"
out=$(as $A "insert into app.tiebreak_shootout (id, tournament_id, season_id, winner_team_id, loser_team_id) values (gen_random_uuid(), '$T7', '$S11', '$(xt 1)', '$(xt 2)')" 2>&1 || true)
[[ $out == *"permission denied"* ]] || fail "Organiser can write tiebreak_shootout: $out"
[ "$(shoot $A 2102 1 2)" = season_setup ] || fail "shootout: allowed in setup"
q "update app.season set status = 'registration' where id='$S11'; update app.season set status = 'started' where id='$S11'" >/dev/null
for who in $B $G1; do
  [ "$(shoot $who 2103 1 2)" = not_authorized ] || fail "leak: $who recorded a shootout"
  redo 2103
done
# Group A: three Teams each beat one other 1-0. One Match open: no group yet, A1 unresolved and nothing provisional.
fin 1 1 0; fin 2 1 0
[ "$(st)" = '1.1=X1:3 1.2=X2:3 1.3=X3:0 2.1=X4:0 2.2=X5:0 2.3=X6:0' ] || fail "standings: partial $(st)"
[ "$(sides)" = 'A1vB2 B1vA2 Winner SF1vWinner SF2' ] || fail "standings: an unfinished group resolved $(sides)"
fin 3 1 0; fin 4 1 0; fin 5 1 0; fin 6 1 0
# Level on points, head-to-head points and goal difference, no shootout: provisional, and the knockout slots already resolve.
[ "$(st)" = '1.1=X1:3? 1.2=X2:3? 1.3=X3:3? 2.1=X4:6 2.2=X5:3 2.3=X6:0' ] || fail "standings: provisional $(st)"
[ "$(sides)" = 'X1vX5 X4vX2 Winner SF1vWinner SF2' ] || fail "standings: slots $(sides)"
[ "$(as $A "select s.shootout_with = '$(xt 2)' from app.standings('$S11') s where s.team_id = '$(xt 1)'")" = t ] || fail "standings: shootout_with"
# Knockout Matches never count in a table.
q "update app.match set status = 'finished', hg = 5, ag = 0 where id = '$(xm 20)'" >/dev/null
[ "$(st)" = '1.1=X1:3? 1.2=X2:3? 1.3=X3:3? 2.1=X4:6 2.2=X5:3 2.3=X6:0' ] || fail "standings: a knockout Match counted $(st)"
q "update app.match set status = 'scheduled', hg = null, ag = null, home_team_id = null, away_team_id = null where id = '$(xm 20)'" >/dev/null
# Record the shootout: not needed for Teams that are not level, other Season or other Teams; the order flips; goals and points stay.
[ "$(shoot $A 2110 4 5)|$(shoot $A 2111 1 6)|$(shoot $A 2112 1 99)" = 'shootout_not_needed|shootout_not_needed|shootout_not_needed' ] || fail "shootout: not needed"
[ "$(shoot $A 2113 1 3)" = shootout_not_needed ] || fail "shootout: Teams that are not next to each other in the tie"
[ "$(as $A "select count(*) from app.tiebreak_shootout")" = 0 ] || fail "shootout: a refusal wrote"
r=$(as $A "select app.record_tiebreak_shootout('$(cmd 2114)', '$S11', '$(sid 2114)', '$(xt 2)', '$(xt 1)')")
[ "$(q "select r->>'ok' from (select '$r'::jsonb r) x")" = true ] || fail "shootout: $r"
[ "$(as $A "select app.record_tiebreak_shootout('$(cmd 2114)', '$S11', '$(sid 2114)', '$(xt 2)', '$(xt 1)')")" = "$r" ] \
  && [ "$(as $A "select count(*) from app.tiebreak_shootout")" = 1 ] || fail "shootout: replay"
[ "$(q "select count(*)||':'||bool_and(actor = '$A') from app.activity_log where command_id='$(cmd 2114)' and table_name = 'tiebreak_shootout' and op = 'insert'")" = '1:true' ] \
  || fail "shootout: log row"
[ "$(st)" = '1.1=X2:3 1.2=X1:3? 1.3=X3:3? 2.1=X4:6 2.2=X5:3 2.3=X6:0' ] || fail "shootout: order did not flip $(st)"
[ "$(as $A "select string_agg(s.gf||'-'||s.ga, ',' order by s.pos) from app.standings('$S11') s where s.grp = 1")" = '1-1,1-1,1-1' ] || fail "shootout: goals changed"
[ "$(sides)" = 'X2vX5 X4vX1 Winner SF1vWinner SF2' ] || fail "shootout: slots did not follow $(sides)"
# A knockout Match level after play is decided by its shootout; level with none stays unresolved.
q "update app.match set status = 'finished', hg = 2, ag = 2, home_pens = 4, away_pens = 3 where id = '$(xm 20)'" >/dev/null
q "update app.match set status = 'finished', hg = 1, ag = 1 where id = '$(xm 21)'" >/dev/null
[ "$(sides)" = 'X2vX5 X4vX1 X2vWinner SF2' ] || fail "knockout: pens winner $(sides)"
out=$(q "update app.match set home_pens = 2, away_pens = 2 where id = '$(xm 21)'" 2>&1 || true)
[[ $out == *violates* ]] || fail "knockout: level shootout accepted: $out"
q "update app.match set home_pens = 3, away_pens = 2 where id = '$(xm 21)'" >/dev/null
[ "$(sides)" = 'X2vX5 X4vX1 X2vX4' ] || fail "knockout: Final sides $(sides)"
# Freeze: the Final goes live with X2 v X4 written into it; then a result or a shootout that changes them is refused.
q "update app.match set status = 'live' where id = '$(xm 22)'" >/dev/null
[ "$(q "select h.code||'v'||a.code from app.match m join app.team h on h.id = m.home_team_id join app.team a on a.id = m.away_team_id where m.id = '$(xm 22)'")" = X2vX4 ] \
  || fail "freeze: sides not written"
out=$(q "update app.match set hg = 1, ag = 3, home_pens = null, away_pens = null where id = '$(xm 20)'" 2>&1 || true)
[[ $out == *downstream_started* ]] || fail "freeze: result change allowed: $out"
[ "$(q "select hg||'-'||ag from app.match where id = '$(xm 20)'")" = 2-2 ] || fail "freeze: the refused change wrote"
[ "$(shoot $A 2120 1 3)" = downstream_started ] && [ "$(as $A "select count(*) from app.tiebreak_shootout")" = 1 ] || fail "freeze: shootout allowed"
# A change that leaves every frozen side as it is still saves.
q "update app.match set hg = 3, ag = 3, home_pens = 5, away_pens = 4 where id = '$(xm 20)'" >/dev/null
[ "$(sides)" = 'X2vX5 X4vX1 X2vX4' ] || fail "freeze: harmless change moved the sides $(sides)"
# Frozen sides are kept when the Match is read back, whatever the label would say now.
[ "$(as $A "select count(*) from app.match_sides('$S11') r where r.match_id = '$(xm 22)' and r.home_team_id = r.home_resolved and r.away_team_id = r.away_resolved")" = 1 ] \
  || fail "freeze: resolved differs from frozen"

# League: one table, every approved Team, league Matches only.
q "delete from app.match where season_id = '$S11'; delete from app.draw_slot where season_id = '$S11'; delete from app.tiebreak_shootout where season_id = '$S11';
   update app.season set structure = 'league' where id = '$S11'" >/dev/null
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status, hg, ag) values
  ('$(xm 1)', '$T7', '$S11', 'league', 'League', 1, '$(xt 1)', '$(xt 2)', 'finished', 3, 1),
  ('$(xm 2)', '$T7', '$S11', 'group', 'Group', 2, '$(xt 3)', '$(xt 2)', 'finished', 9, 0)" >/dev/null
[ "$(as $A "select string_agg(s.grp||'.'||s.pos||'='||t.code||':'||s.pts, ' ' order by s.pos) from app.standings('$S11') s join app.team t on t.id = s.team_id")" = '0.1=X1:3 0.2=X3:0 0.3=X4:0 0.4=X5:0 0.5=X6:0 0.6=X2:0' ] \
  || fail "standings: League $(as $A "select string_agg(s.pos||t.code||s.pts, ' ' order by s.pos) from app.standings('$S11') s join app.team t on t.id = s.team_id")"

# Parity with matchday/league.js: Season 1 and the league.test.js cases, in a throwaway Season, must give the same order.
T8=11111111-0000-4000-8000-0000000000d8 S12=21111111-0000-4000-8000-0000000000d8
[ "$(create $A 2200 $T8 $S12 'Parity Cup')" != "" ] || fail "parity: fixture"
command -v node >/dev/null || fail "parity: node is needed"
PG_CONTAINER=$name PARITY_TOURNAMENT=$T8 PARITY_SEASON=$S12 node "$dir/standings.parity.mjs" || fail "parity: standings differ from matchday/league.js"

# --- Start the tournament (Story 3.5). A organises T9 (S13: 2 groups of 2, teams Y1..Y4 approved); B and G1 do not.
T9=11111111-0000-4000-8000-0000000000d9 S13=21111111-0000-4000-8000-0000000000d9
yt() { printf '76111111-0000-4000-8000-%012d' "$1"; }
ss() { tc "$1" "start_season('$(cmd "$2")', '$S13')"; }
sc() { as "$1" "select app.start_check('$S13')->>'$2'"; }
yslot() { q "insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T9', '$S13', $(( ($1 - 1) / 2 + 1 )), $(( ($1 - 1) % 2 + 1 )), '$(yt $1)')" >/dev/null; }
[ "$(create $A 2300 $T9 $S13 'Start Cup')" != "" ] || fail "start: fixture"
q "update app.season set structure = 'groups_knockout', group_count = 2, teams_per_group = 2, qualifiers_per_group = 1 where id='$S13'" >/dev/null
for i in 1 2 3 4; do
  q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(yt $i)', '$T9', '$S13', 'Start team $i', 'Y$i', 'approved')" >/dev/null
done
# Not in setup (or later): refused with the Season's own code.
[ "$(ss $A 2301)" = season_setup ] || fail "start: allowed in setup"
q "update app.season set status = 'registration' where id='$S13'" >/dev/null
# Fences: another Tournament's Organiser and an anonymous Team manager can't start or read; anon can't call.
for who in $B $G1; do
  [ "$(ss $who 2302)" = not_authorized ] || fail "leak: $who started the Season"
  redo 2302
done
[ "$(as $B "select app.start_check('$S13') is null")|$(as $A "select app.start_check('$S13') is null")" = 't|f' ] || fail "leak: another Tournament reads start_check"
for f in "start_season('$(cmd 2303)', '$S13')" "start_check('$S13')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
st9() { q "select status from app.season where id='$S13'"; }
blocked() { # $1 command number, $2 expected reason: start_blocked with the same text as start_check, nothing changed
  local r; r=$(as $A "select app.start_season('$(cmd "$1")', '$S13')")
  [ "$(q "select (r->>'code')||'|'||(r->>'message') from (select \$j\$$r\$j\$::jsonb r) x")" = "start_blocked|$2" ] || fail "start: $2 / $r"
  [ "$(sc $A reason)|$(sc $A ready)|$(st9)" = "$2|false|registration" ] || fail "start_check: $2 / $(sc $A reason)"
}
# No Teams approved (under two).
q "update app.team set status = 'withdrawn' where season_id='$S13'" >/dev/null
blocked 2304 "Can't start yet: no Teams approved."
# One approved Team and one pending: the approval reason comes first.
q "update app.team set status = 'approved' where code = 'Y1' and season_id='$S13'; update app.team set status = 'submitted' where code = 'Y2' and season_id='$S13'" >/dev/null
blocked 2340 "Can't start yet: 1 Team still needs approval (Y2)"
# Needs approval: one Team (singular), two (plural, in code order); a withdrawn Team is ignored.
q "update app.team set status = 'approved' where season_id='$S13' and code <> 'Y2'; update app.team set status = 'withdrawn' where code = 'Y4' and season_id='$S13'" >/dev/null
q "update app.team set status = 'approved' where code = 'Y4' and season_id='$S13'" >/dev/null
q "update app.team set status = 'submitted' where code = 'Y2' and season_id='$S13'" >/dev/null
blocked 2305 "Can't start yet: 1 Team still needs approval (Y2)"
[ "$(as $A "select app.start_check('$S13')->'teams'->0->>'id'")" = "$(yt 2)" ] || fail "start_check: teams list"
q "update app.team set status = 'returned' where code = 'Y1' and season_id='$S13'" >/dev/null
blocked 2306 "Can't start yet: 2 Teams still need approval (Y1, Y2)"
q "update app.team set status = 'approved' where season_id='$S13'" >/dev/null
# Draw incomplete: nobody placed, then two placed.
blocked 2307 "Can't start yet: 4 Teams aren't in the Draw (Y1, Y2, Y3, Y4)"
yslot 1; yslot 2
blocked 2308 "Can't start yet: 2 Teams aren't in the Draw (Y3, Y4)"
yslot 3
blocked 2309 "Can't start yet: 1 Team isn't in the Draw (Y4)"
yslot 4
# Unpublished.
blocked 2310 "Can't start yet: publish the Fixtures first."
q "update app.season set fixtures_published_at = now() where id='$S13'" >/dev/null
# Ready; a withdrawn Team is ignored, whether placed or not.
q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(yt 9)', '$T9', '$S13', 'Gone', 'YW', 'withdrawn')" >/dev/null
[ "$(sc $A reason)|$(sc $A ready)" = 'Ready to start: 4 Teams approved, Draw recorded.|true' ] || fail "start_check: ready $(sc $A reason)"
# Exactly one approved Team and nothing else in the way.
q "update app.team set status = 'withdrawn' where season_id='$S13' and code <> 'Y1'" >/dev/null
blocked 2341 "Can't start yet: only 1 Team approved."
q "update app.team set status = 'approved' where season_id='$S13' and code <> 'YW'" >/dev/null
# Another Tournament's Organiser still can't; the refused ids wrote nothing; the Season is still in registration.
[ "$(st9)" = registration ] || fail "start: a refusal moved the Season"
# Start: one answer, logged once, repeat answers alike, a second command says season_started, locks hold.
r1=$(as $A "select app.start_season('$(cmd 2311)', '$S13')")
[ "$(q "select (r->>'ok')||(r->>'code' is null)::text from (select '$r1'::jsonb r) x")" = truetrue ] && [ "$(st9)" = started ] || fail "start: $r1"
[ "$(as $A "select app.start_season('$(cmd 2311)', '$S13')")" = "$r1" ] || fail "start: repeat answered differently"
[ "$(q "select count(*)||':'||bool_and(actor = '$A')||':'||bool_and(after->>'status' = 'started' and before->>'status' = 'registration') from app.activity_log where command_id='$(cmd 2311)' and table_name = 'season' and op = 'update'")" = '1:true:true' ] \
  || fail "start: log row"
[ "$(ss $A 2312)" = season_started ] || fail "start: twice"
[ "$(tc $A "place_team_in_draw('$(cmd 2313)', '$S13', '$(sid 2313)', '$(yt 1)', 1, 1)")|$(tc $A "unplace_team_from_draw('$(cmd 2314)', '$S13', '$(yt 1)')")|$(tc $A "publish_fixtures('$(cmd 2315)', '$S13')")" \
  = 'season_started|season_started|confirmation_required' ] || fail "start: Draw or Fixtures still editable"
[ "$(tc $A "set_lineup_rules('$(cmd 2316)', '$S13', 1, 5, 5)")" = season_started ] || fail "start: setup still editable"
# Nothing moves a started Season back.
out=$(q "update app.season set status = 'registration' where id='$S13'" 2>&1 || true)
[[ $out == *"cannot change from started to registration"* ]] || fail "start: moved back: $out"
# A League needs no Draw.
T10=11111111-0000-4000-8000-0000000000da S14=21111111-0000-4000-8000-0000000000da
[ "$(create $A 2320 $T10 $S14 'League Start')" != "" ] || fail "start: league fixture"
q "update app.season set structure = 'league', status = 'registration', fixtures_published_at = now() where id='$S14';
   insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(yt 21)', '$T10', '$S14', 'L1', 'L1', 'approved'), ('$(yt 22)', '$T10', '$S14', 'L2', 'L2', 'approved')" >/dev/null
[ "$(as $A "select app.start_check('$S14')->>'reason'")" = 'Ready to start: 2 Teams approved.' ] || fail "start_check: League text"
[ "$(tc $A "start_season('$(cmd 2321)', '$S14')")" = ok ] || fail "start: League"

# --- Finish the season (Story 3.8). S13 (T9) is started; A organises it, B and G1 do not.
fm() { printf '77111111-0000-4000-8000-%012d' "$1"; }
fs() { tc "$1" "finish_season('$(cmd "$2")', '$S13')"; }
fc() { as "$1" "select app.finish_check('$S13')->>'$2'"; }
fblocked() { # $1 command number, $2 expected reason
  local r; r=$(as $A "select app.finish_season('$(cmd "$1")', '$S13')")
  [ "$(q "select (r->>'code')||'|'||(r->>'message') from (select \$j\$$r\$j\$::jsonb r) x")" = "finish_blocked|$2" ] || fail "finish: $2 / $r"
  [ "$(fc $A reason)|$(fc $A ready)|$(st9)" = "$2|false|started" ] || fail "finish_check: $2 / $(fc $A reason)"
}
for who in $B $G1; do
  [ "$(fs $who 2600)" = not_authorized ] || fail "leak: $who finished the Season"
  redo 2600
done
[ "$(as $B "select app.finish_check('$S13') is null")|$(as $A "select app.finish_check('$S13') is null")" = 't|f' ] || fail "leak: another Tournament reads finish_check"
for f in "finish_season('$(cmd 2601)', '$S13')" "finish_check('$S13')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
# Wrong status: registration is refused with the Season's own code.
[ "$(fs $A 2602)" = finish_blocked ] || fail "finish: no Matches"
fblocked 2603 "Can't finish yet: there are no Matches."
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status, hg, ag) values
  ('$(fm 1)', '$T9', '$S13', 'group', 'Group', 1, '$(yt 1)', '$(yt 2)', 'finished', 1, 0),
  ('$(fm 2)', '$T9', '$S13', 'group', 'Group', 2, '$(yt 3)', '$(yt 4)', 'scheduled', null, null),
  ('$(fm 3)', '$T9', '$S13', 'group', 'Group', 3, '$(yt 1)', '$(yt 3)', 'scheduled', null, null),
  ('$(fm 4)', '$T9', '$S13', 'group', 'Group', 4, '$(yt 2)', '$(yt 4)', 'scheduled', null, null)" >/dev/null
fblocked 2604 "Can't finish yet: 3 Matches aren't finished."
q "update app.match set status = 'finished', hg = 2, ag = 2 where id in ('$(fm 2)', '$(fm 3)')" >/dev/null
fblocked 2605 "Can't finish yet: 1 Match isn't finished."
q "update app.match set status = 'finished', hg = 0, ag = 3 where id = '$(fm 4)'" >/dev/null
[ "$(fc $A reason)|$(fc $A ready)" = "Ready to finish: every Match is finished.|true" ] || fail "finish_check: ready $(fc $A reason)"
# An unverified scan of the Season (a finished Season's scans go).
q "insert into storage.objects (bucket_id, name) values ('eligibility-scans', '$T9/fin.webp');
   insert into app.eligibility_record (id, tournament_id, player_id, season_id, document_type, document_number, scan_path, scan_name)
     values ('b1111111-0000-4000-8000-0000000000f1', '$T9', '$Q2', '$S13', 'emis', '5', '$T9/fin.webp', 'fin.jpg')" >/dev/null
[ "$(svc "select count(*) from app.scans_to_delete() n where n = '$T9/fin.webp'")" = 0 ] || fail "finish: scan listed while started"
[ "$(st9)" = started ] || fail "finish: a refusal moved the Season"
r1=$(as $A "select app.finish_season('$(cmd 2606)', '$S13')")
[ "$(q "select (r->>'ok')||(r->>'code' is null)::text from (select '$r1'::jsonb r) x")" = truetrue ] && [ "$(st9)" = finished ] || fail "finish: $r1"
[ "$(as $A "select app.finish_season('$(cmd 2606)', '$S13')")" = "$r1" ] || fail "finish: repeat answered differently"
[ "$(q "select count(*)||':'||bool_and(actor = '$A')||':'||bool_and(after->>'status' = 'finished' and before->>'status' = 'started') from app.activity_log where command_id='$(cmd 2606)' and table_name = 'season' and op = 'update'")" = '1:true:true' ] \
  || fail "finish: log row"
[ "$(fs $A 2607)" = season_finished ] || fail "finish: twice"
[ "$(svc "select count(*) from app.scans_to_delete() n where n = '$T9/fin.webp'")" = 1 ] || fail "finish: the scan is not listed for deletion"
# Locked for good, confirmed or not.
[ "$(tc $A "set_kick_off('$(cmd 2608)', '$S13', '$(fm 1)', 1, now(), true)")|$(tc $A "set_kick_off('$(cmd 2609)', '$S13', '$(fm 1)', 1, now())")" = 'season_finished|season_finished' ] || fail "finish: kick-off still editable"
[ "$(tc $A "edit_player('$(cmd 2610)', '$(yt 1)', '$(sid 2610)', 1, 'x', null, null, null, null, true)")|$(tc $A "add_player('$(cmd 2611)', '$(yt 1)', '$(sid 2611)', 'x', 1, '$grown', true, null, true)")" = 'season_finished|season_finished' ] || fail "finish: Squad still editable"
[ "$(tc $A "record_tiebreak_shootout('$(cmd 2612)', '$S13', '$(sid 2612)', '$(yt 1)', '$(yt 2)')")|$(tc $A "set_lineup_rules('$(cmd 2613)', '$S13', 1, 5, 5)")" = 'season_finished|season_finished' ] || fail "finish: shootout or setup still editable"
out=$(q "update app.season set status = 'started' where id='$S13'" 2>&1 || true)
[[ $out == *"cannot change from finished to started"* ]] || fail "finish: unfinished: $out"
# Wrong status: a Season in setup.
S15=21111111-0000-4000-8000-0000000000db T11=11111111-0000-4000-8000-0000000000db
[ "$(create $A 2616 $T11 $S15 'Setup Finish')" != "" ] && [ "$(tc $A "finish_season('$(cmd 2614)', '$S15')")" = season_setup ] || fail "finish: allowed outside started"

# --- Confirm before changes after start (Story 3.6, FR-16). A organises T5 (S6 started, Team Z) and T1 (S9 started) and S10's
# Fixtures M1, M2 (started above). Every Squad and Fixture command needs confirmed => true once the Season has started; a
# Registration link never passes (season_started); other Tournaments' Organisers are refused; rules text stays locked.
ZP=91111111-0000-4000-8000-0000000000a8 ZS=a1111111-0000-4000-8000-0000000000a8 ZR=b2111111-0000-4000-8000-0000000000a8
ZV=c2111111-0000-4000-8000-0000000000a8
zn() { q "select count(*) from app.squad_entry where team_id='$Z'"; }
zsh() { q "select shirt_number from app.squad_entry where player_id='$ZP'"; }
n0=$(zn)
addp() { tc $A "add_player('$(cmd "$1")', '$Z', '$ZP', 'Ram Thapa', 7, '$grown', false$2)"; }
[ "$(addp 2401 '')|$(zn)" = "confirmation_required|$n0" ] || fail "confirm: Player added unconfirmed: $(addp 2401 '')"
[ "$(addp 2401 ', confirmed => false')|$(zn)" = "confirmation_required|$n0" ] || fail "confirm: Player added with confirmed false"
[ "$(addp 2402 ', confirmed => true')|$(zn)" = "ok|$((n0 + 1))" ] || fail "confirm: Player not added once confirmed"
[ "$(addp 2402 ', confirmed => true')|$(zn)" = "ok|$((n0 + 1))" ] || fail "confirm: confirmed replay added again"
[ "$(q "select count(*)||':'||bool_and(actor = '$A') from app.activity_log where command_id='$(cmd 2402)' and table_name = 'squad_entry' and op = 'insert'")" = '1:true' ] \
  || fail "confirm: add not logged with the actor"
ep2() { tc $A "edit_player('$(cmd "$1")', '$Z', '$ZP', $(pv $ZP), shirt_number => $2$3)"; }
[ "$(ep2 2403 9 '')|$(zsh)" = "confirmation_required|7" ] || fail "confirm: shirt changed unconfirmed"
[ "$(ep2 2404 9 ', confirmed => true')|$(zsh)" = "ok|9" ] || fail "confirm: shirt not changed once confirmed"
[ "$(q "select (before->>'shirt_number')||'>'||(after->>'shirt_number')||':'||(actor = '$A')::text from app.activity_log where command_id='$(cmd 2404)' and table_name = 'squad_entry' and op = 'update'")" = '7>9:true' ] \
  || fail "confirm: shirt change log row"
zst() { tc $A "$1('$(cmd "$2")', '$Z', $3$4)"; }
sc() { q "select count(*) from app.staff where team_id='$Z'"; }
s0=$(sc)
[ "$(zst add_staff 2405 "'$ZS', 'Hari Rana', 'coach'" '')|$(sc)" = "confirmation_required|$s0" ] || fail "confirm: Staff added unconfirmed"
[ "$(zst add_staff 2406 "'$ZS', 'Hari Rana', 'coach'" ', confirmed => true')|$(sc)" = "ok|$((s0 + 1))" ] || fail "confirm: Staff not added once confirmed"
sv() { q "select version from app.staff where id='$ZS'"; }
[ "$(zst edit_staff 2407 "'$ZS', $(sv), name => 'Hari R'" '')|$(zst edit_staff 2408 "'$ZS', $(sv), name => 'Hari R'" ', confirmed => true')|$(q "select name from app.staff where id='$ZS'")" \
  = 'confirmation_required|ok|Hari R' ] || fail "confirm: edit_staff"
[ "$(zst add_eligibility 2409 "'$ZP', '$ZR', 'passport', 'N1234567'" '')|$(zst add_eligibility 2410 "'$ZP', '$ZR', 'passport', 'N1234567'" ', confirmed => true')" = 'confirmation_required|ok' ] \
  || fail "confirm: add_eligibility"
[ "$(zst edit_eligibility 2411 "'$ZP', 1, document_number => 'N7654321'" '')|$(zst edit_eligibility 2412 "'$ZP', 1, document_number => 'N7654321'" ', confirmed => true')" = 'confirmation_required|ok' ] \
  || fail "confirm: edit_eligibility"
ph="'$T5/$Z/$ZP/$ZV.webp', true"
[ "$(zst set_photo 2413 "'$ZP', $(pv $ZP), $ph" '')|$(zst set_photo 2414 "'$ZP', $(pv $ZP), $ph" ', confirmed => true')" = 'confirmation_required|ok' ] || fail "confirm: set_photo"
[ "$(zst remove_staff 2415 "'$ZS', $(sv)" '')|$(sc)" = "confirmation_required|$((s0 + 1))" ] || fail "confirm: Staff removed unconfirmed"
[ "$(zst remove_staff 2416 "'$ZS', $(sv)" ', confirmed => true')|$(sc)" = "ok|$s0" ] || fail "confirm: Staff not removed once confirmed"
[ "$(zst remove_player 2417 "'$ZP', $(pv $ZP)" '')|$(zn)" = "confirmation_required|$((n0 + 1))" ] || fail "confirm: Player removed unconfirmed"
[ "$(zst remove_player 2418 "'$ZP', $(pv $ZP)" ', confirmed => true')|$(zn)" = "ok|$n0" ] || fail "confirm: Player not removed once confirmed"
# Another Tournament's Organiser, a Registration link and anon never pass, confirmed or not; a link says season_started.
addp2() { tc $1 "add_player('$(cmd "$2")', '$Z', '$ZP', 'Ram Thapa', 7, '$grown', false, confirmed => $3)"; }
for c in true false; do
  [ "$(addp2 $B 2420 $c)" = not_authorized ] || fail "leak: another Tournament's Organiser added a Player (confirmed $c)"
  [ "$(addp2 $G3 2421 $c)" = season_started ] || fail "confirm: Registration link changed a started Season (confirmed $c)"
  redo 2420; redo 2421
done
for f in "add_player('$(cmd 2422)', '$Z', '$ZP', 'x', 7, '$grown', false, confirmed => true)" "set_kick_off('$(cmd 2422)', '$S10', '$M1', 1, now(), confirmed => true)"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
[ "$(zn)|$(q "select count(*) from app.player where id='$ZP'")" = "$n0|0" ] || fail "confirm: a refused command wrote"
# Before start nothing changes: a command carrying confirmed behaves as without it (S5 is in registration).
[ "$(tc $A "add_player('$(cmd 2423)', '$X', '$ZP', 'Pre Start', 31, '$grown', false)")|$(tc $A "edit_player('$(cmd 2424)', '$X', '$ZP', $(pv $ZP), shirt_number => 32, confirmed => true)")" = 'ok|ok' ] \
  || fail "confirm: registration needs no confirmation"
# Fixtures: M1 and M2 in S10 (started).
mv() { q "select version from app.match where id='$1'"; }
kick() { q "select kick_off from app.match where id='$M1'"; }
k0=$(kick)
[ "$(ko $A 2430 $M1 $(mv $M1) '2026-11-13 09:30+05:45')|$(kick)" = "confirmation_required|$k0" ] || fail "confirm: kick-off moved unconfirmed"
kc() { tc $A "set_kick_off('$(cmd "$1")', '$S10', '$M1', $(mv $M1), '2026-11-13 09:30+05:45'::timestamptz, confirmed => true)"; }
[ "$(kc 2431)|$(kick)" = "ok|2026-11-13 03:45:00+00" ] || fail "confirm: kick-off not moved once confirmed: $(kick)"
[ "$(q "select count(*)||':'||bool_and(actor = '$A' and (before->>'kick_off') is distinct from (after->>'kick_off')) from app.activity_log where command_id='$(cmd 2431)' and table_name = 'match' and op = 'update'")" = '1:true' ] \
  || fail "confirm: kick-off log row"
o1=$(q "select ord from app.match where id='$M1'")
[ "$(sw $A 2432 $M1 $(mv $M1) $M2 $(mv $M2))|$(q "select ord from app.match where id='$M1'")" = "confirmation_required|$o1" ] || fail "confirm: swapped unconfirmed"
[ "$(tc $A "swap_fixtures('$(cmd 2433)', '$S10', '$M1', $(mv $M1), '$M2', $(mv $M2), confirmed => true)")|$(q "select ord from app.match where id='$M1'")" != "ok|$o1" ] \
  || fail "confirm: swap not applied once confirmed"
for who in $B $G1; do
  [ "$(tc $who "set_kick_off('$(cmd 2434)', '$S10', '$M1', $(mv $M1), now(), confirmed => true)")" = not_authorized ] || fail "leak: $who moved a kick-off after start"
  redo 2434
done
# The description alone can change after start (S10, started); rules and the photo-consent statement stay locked.
[ "$(rules $A 2440 $S10 $(q "select version from app.season where id='$S10'") "description => 'Open for all'")|$(q "select description from app.season where id='$S10'")" = 'ok|Open for all' ] \
  || fail "description: refused after start"
[ "$(rules $A 2441 $S10 $(q "select version from app.season where id='$S10'") "rules => 'x'")|$(rules $A 2442 $S10 $(q "select version from app.season where id='$S10'") "description => 'y', photo_consent => 'z'")" \
  = 'season_started|season_started' ] || fail "description: rules or consent changed after start"
[ "$(rules $B 2443 $S10 $(q "select version from app.season where id='$S10'") "description => 'Stolen'")" = not_authorized ] || fail "leak: description changed by another Tournament's Organiser"

# --- Activity view (Story 3.7): who, Team, Match and Season of each log row; read-only; members only.
av() { as $A "select $1 from app.activity_view where $2"; }
[ "$(av "who||'|'||match_id||'|'||(season_id = '$S10')||'|'||coalesce(team_id::text, '-')" "command_id = '$(cmd 2431)' and table_name = 'match'")" = "a@x.test|$M1|true|-" ] \
  || fail "activity view: kick-off row"
[ "$(av "team_id||'|'||(after->>'date_of_birth')" "command_id = '$(cmd 2402)' and table_name = 'player'")" = "$Z|date_of_birth" ] \
  || fail "activity view: Player row's Team, or its date of birth shown by value: $(av "table_name||':'||coalesce(team_id::text,'-')||':'||coalesce(after->>'date_of_birth','-')" "command_id = '$(cmd 2402)'")"
[ "$(av "team_id" "command_id = '$(cmd 2418)' and table_name = 'player' and op = 'delete'")" = "$Z" ] || fail "activity view: removed Player's Team"
[ "$(av "team_id||'|'||(season_id = (select season_id from app.team where id = '$Z'))" "command_id = '$(cmd 2402)' and table_name = 'squad_entry'")" = "$Z|true" ] \
  || fail "activity view: Squad entry row"
[ "$(av "team_ids::text" "command_id = '$(cmd 2431)' and table_name = 'match'")" = "$(q "select array_remove(array[home_team_id, away_team_id], null)::text from app.match where id='$M1'")" ] \
  || fail "activity view: Match row's team_ids"
# Personal fields: a shirt-number edit leaves the date of birth plain; a date-of-birth edit logs it as changed.
q "set app.command_id = '$(cmd 2490)'; update app.player set name = name || '' where id = (select p.id from app.player p where p.date_of_birth is not null limit 1); update app.player set date_of_birth = date_of_birth + 1 where id = (select p.id from app.player p where p.date_of_birth is not null limit 1); reset app.command_id" >/dev/null
[ "$(q "select string_agg(coalesce(after->>'date_of_birth', '-'), ',' order by id) from app.activity_log where command_id = '$(cmd 2490)' and table_name = 'player'")" = 'date_of_birth,date_of_birth:changed' ] \
  || fail "personal field: unchanged not plain, or edit not marked changed"
q "update app.match set kick_off = kick_off where id='$M1'" >/dev/null
[ "$(av "count(*)" "who = 'System' and match_id = '$M1'")" = 1 ] || fail "activity view: a change with no actor is not System"
[ "$(av "who" "actor = '$G1' limit 1")" = "$(q "select 'Team manager (' || t.code || ')' from app.registration_grant g join app.team t on t.id = g.team_id where g.id = '$G1'")" ] \
  || fail "activity view: a Registration link is not named as its Team manager"
[ "$(av "count(*)" "season_id is null and table_name = 'tournament'")" -ge 1 ] || fail "activity view: Tournament-wide rows have a Season"
[ "$(as $A "select count(*) from app.activity_view")" = "$(as $A "select count(*) from app.activity_log")" ] || fail "activity view: rows differ from the log"
for who in $B $G1; do
  [ "$(as $who "select count(*) from app.activity_view where tournament_id = (select tournament_id from app.team where id = '$Z')")" = 0 ] || fail "leak: $who reads the Activity view"
done
for f in "select count(*) from app.activity_view" "select app.actor_name('$T5', '$A')"; do
  out=$(as anon "$f" 2>&1 || true)
  [[ $out == *"permission denied"* ]] || fail "anon: reads the Activity view: $out"
done
[ "$(as $B "select app.actor_name('$T5', '$A')")" = "" ] || fail "leak: another Tournament's Organiser looks up an email"
for f in "insert into app.activity_view (id) values (1)" "update app.activity_view set who = 'x'" "delete from app.activity_view"; do
  out=$(as $A "$f" 2>&1 || true)
  [[ $out == *"permission denied"* || $out == *"cannot "* ]] || fail "Organiser writes the Activity view: $f: $out"
done

# --- Scorer link and number-matching approval (Story 4.1). A organises T14 (S17 in setup, S18 started); B organises T2. D1 to D4 are
# anonymous phones. The server stores only the token's hash; the number of a request comes back to its phone, and the right number
# approves it. A device reads nothing; the Organiser reads the devices of their Tournament.
T14=11111111-0000-4000-8000-0000000000e1 S17=21111111-0000-4000-8000-0000000000e1 S18=21111111-0000-4000-8000-0000000000e2
D1=f2111111-0000-4000-8000-000000000001 D2=f2111111-0000-4000-8000-000000000002 D3=f2111111-0000-4000-8000-000000000003
D4=f2111111-0000-4000-8000-000000000004
STK=ScorerTokenAbCdEfGhIjKlMnOpQrStUvWxYz012345 STK2=ScorerTokenZyXwVuTsRqPoNmLkJiHgFeDcBa9876543
q "insert into auth.users (id, is_anonymous) values ('$D1', true), ('$D2', true), ('$D3', true), ('$D4', true)" >/dev/null
[ "$(create $A 2700 $T14 $S17 'Scorer Cup' | grep -c '"ok": true')" = 1 ] || fail "scorer: fixture tournament"
q "insert into app.season (id, tournament_id, number, status) values ('$S18', '$T14', 2, 'started')" >/dev/null
sl() { tc "$1" "create_scorer_link('$(cmd "$2")', '$3', '$(hash "$4")')"; }
rq() { local l=${4//\'/\'\'}; as "$1" "select app.request_scorer_approval('$(cmd "$2")', '$3', '$l')"; }
rqc() { local l=${4//\'/\'\'}; as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.request_scorer_approval('$(cmd "$2")', '$3', '$l') r"; }
dv() { q "select status from app.scorer_device where id='$1'"; }
num() { q "select '$1'::jsonb->>'number'"; }
did() { q "select '$1'::jsonb->>'device_id'"; }
st() { as "$1" "select coalesce((select status||'|'||label from app.scorer_status() limit 1), 'none')"; }
approve() { tc "$1" "approve_scorer_device('$(cmd "$2")', '$S17', '$3', $4)"; }
# Fences: another Tournament's Organiser, a phone and anon can't make or end a link; nothing changes.
[ "$(sl $B 2701 $S17 $STK)|$(sl $D1 2702 $S17 $STK)" = 'not_authorized|not_authorized' ] || fail "leak: link made by another Tournament or a phone"
[ "$(tc $B "revoke_scorer_link('$(cmd 2703)', '$S17')")" = not_authorized ] || fail "leak: link revoked by another Tournament"
for f in "create_scorer_link('$(cmd 2704)', '$S17', '$(hash $STK)')" "request_scorer_approval('$(cmd 2704)', '$STK', 'x')" "scorer_status()"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
[ "$(q "select count(*) from app.season where scorer_token_hash is not null")" = 0 ] || fail "scorer: a refused command made a link"
# No link yet: a request is link_dead and writes no device; so is a bad token.
[ "$(rqc $D1 2705 $STK "Bikash's phone")" = link_dead ] || fail "scorer: request without a link"
# Create: only the hash is stored; a bad hash is refused; the S17 link works in a Season in setup.
[ "$(tc $A "create_scorer_link('$(cmd 2706)', '$S17', 'nothex')")" = token_invalid ] || fail "scorer: bad hash accepted"
[ "$(sl $A 2707 $S17 $STK)" = ok ] || fail "scorer: link not made"
[ "$(q "select scorer_token_hash from app.season where id='$S17'")" = "$(hash $STK)" ] || fail "scorer: hash not stored"
[ "$(q "select count(*) from app.season where scorer_token_hash = '$STK'")" = 0 ] || fail "scorer: token stored in the clear"
[ "$(q "select count(*)||':'||bool_and(actor = '$A') from app.activity_log where command_id='$(cmd 2707)' and table_name = 'season' and op = 'update'")" = '1:true' ] \
  || fail "scorer: link not logged"
# Request: a number 10 to 99, pending for 10 minutes; a repeat answers alike; the phone reads only its own status.
r1=$(rq $D1 2708 $STK "  Bikash's phone ")
[ "$(q "select (r->>'ok')||(r->>'status')||((r->>'number')::int between 10 and 99)::text from (select '$r1'::jsonb r) x")" = truependingtrue ] || fail "scorer: request answer $r1"
[ "$(rq $D1 2708 $STK "  Bikash's phone ")" = "$r1" ] || fail "scorer: repeat answered differently"
DV1=$(did "$r1")
[ "$(q "select count(*) from app.scorer_device where user_id='$D1'")|$(dv $DV1)|$(q "select label from app.scorer_device where id='$DV1'")" = "1|pending|Bikash's phone" ] || fail "scorer: device row"
[ "$(q "select round(extract(epoch from expires_at - created_at))::int from app.scorer_device where id='$DV1'")" = 600 ] || fail "scorer: not 10 minutes"
[ "$(q "select (number_hash = encode(sha256(convert_to(id::text || ':' || '$(num "$r1")', 'UTF8')), 'hex'))::text from app.scorer_device where id='$DV1'")" = true ] \
  || fail "scorer: number hash"
[ "$(st $D1)" = "pending|Bikash's phone" ] || fail "scorer: status of a pending phone: $(st $D1)"
[ "$(st $D2)|$(st $A)" = 'none|none' ] || fail "scorer: status of another user"
# A pending phone reads nothing: not its device row, not the Season, and the number is not in any table it can read.
[ "$(as $D1 "select (select count(*) from app.scorer_device)||'/'||(select count(*) from app.season)||'/'||(select count(*) from app.activity_log)")" = 0/0/0 ] \
  || fail "leak: a pending phone reads rows"
[ "$(as $B "select count(*) from app.scorer_device")" = 0 ] || fail "leak: another Tournament reads devices"
[ "$(as $A "select count(*) from app.scorer_device where status = 'pending'")" = 1 ] || fail "scorer: the Organiser does not read the device"
# Label rules and bad links.
[ "$(rqc $D2 2709 $STK '')|$(rqc $D2 2710 $STK "$(printf 'x%.0s' $(seq 41))")|$(rqc $D2 2711 $STK 'a'$'\t''b')" = 'label_invalid|label_invalid|label_invalid' ] || fail "scorer: bad labels accepted"
[ "$(rqc $D2 2712 ${STK/S/T} 'Phone')|$(rqc $D2 2713 '' 'Phone')" = 'link_dead|link_dead' ] || fail "scorer: wrong token accepted"
[ "$(rqc $A 2714 $STK 'Organiser phone')" = not_authorized ] || fail "scorer: an Organiser asked for approval"
[ "$(q "select count(*) from app.scorer_device")" = 1 ] || fail "scorer: a refused request wrote a device"
# Approve: fences, then a wrong number rejects (the phone must ask again), the right one approves.
NUM1=$(num "$r1"); WRONG=$((NUM1 == 99 ? 98 : NUM1 + 1))
[ "$(approve $B 2715 $DV1 $NUM1)|$(approve $D1 2716 $DV1 $NUM1)|$(dv $DV1)" = 'not_authorized|not_authorized|pending' ] || fail "leak: approval by another Tournament or the phone itself"
[ "$(tc $B "revoke_scorer_device('$(cmd 2717)', '$S17', '$DV1')")" = not_authorized ] || fail "leak: device revoked by another Tournament"
[ "$(approve $A 2718 $DV1 $WRONG)|$(dv $DV1)|$(st $D1)" = "number_mismatch|rejected|rejected|Bikash's phone" ] || fail "scorer: wrong number: $(approve $A 2719 $DV1 $WRONG) $(st $D1)"
[ "$(approve $A 2719 $DV1 $NUM1)" = request_closed ] || fail "scorer: a rejected request was approved"
# Ask again: a new row and a new request; the older pending one of the phone is rejected.
r2=$(rq $D1 2720 $STK "Bikash's phone"); DV2=$(did "$r2")
[ "$(q "select count(*) from app.scorer_device where user_id='$D1'")|$(dv $DV2)" = '2|pending' ] || fail "scorer: ask again"
r3=$(rq $D1 2721 $STK "Bikash's phone"); DV3=$(did "$r3")
[ "$(dv $DV2)|$(dv $DV3)" = 'rejected|pending' ] || fail "scorer: an older pending request stayed pending"
NUM3=$(num "$r3")
[ "$(approve $A 2722 $DV3 $NUM3)|$(dv $DV3)|$(st $D1)" = "ok|approved|approved|Bikash's phone" ] || fail "scorer: right number: $(st $D1)"
[ "$(approve $A 2722 $DV3 $NUM3)" = ok ] || fail "scorer: approve repeat answered differently"
# An approved phone still reads no table; scorer_allows is true for its Season only.
[ "$(as $D1 "select (select count(*) from app.scorer_device)||'/'||(select count(*) from app.season)||'/'||(select count(*) from app.tournament)")" = 0/0/0 ] \
  || fail "leak: an approved phone reads rows"
[ "$(q "select app.scorer_allows('$D1', '$S17', now())::text||app.scorer_allows('$D1', '$S18', now())::text||app.scorer_allows('$D2', '$S17', now())::text||app.scorer_allows('$A', '$S17', now())::text")" = truefalsefalsefalse ] \
  || fail "scorer_allows: approved device"
# Asking again while approved changes nothing.
[ "$(rq $D1 2723 $STK 'Other name' | grep -c approved)|$(q "select count(*) from app.scorer_device where user_id='$D1'")" = '1|3' ] || fail "scorer: an approved phone made a new request"
# Expiry: approving a request past its 10 minutes is request_expired and changes nothing; the phone reads expired.
r4=$(rq $D3 2724 $STK "Sita's phone"); DV4=$(did "$r4")
q "update app.scorer_device set expires_at = now() - interval '1 second' where id='$DV4'" >/dev/null
[ "$(approve $A 2725 $DV4 $(num "$r4"))|$(dv $DV4)|$(st $D3)" = "request_expired|pending|expired|Sita's phone" ] || fail "scorer: expired request: $(st $D3)"
r5=$(rq $D3 2726 $STK "Sita's phone"); DV5=$(did "$r5")
[ "$(dv $DV4)|$(dv $DV5)|$(st $D3)" = 'rejected|pending|pending|Sita'"'"'s phone' ] || fail "scorer: ask again after expiry"
# Unknown or another Season's device; a device and a Season that don't belong together.
[ "$(approve $A 2727 $(cmd 9) 10)" = device_missing ] || fail "scorer: unknown device approved"
[ "$(tc $A "approve_scorer_device('$(cmd 2728)', '$S18', '$DV5', $(num "$r5"))")|$(dv $DV5)" = 'device_missing|pending' ] || fail "scorer: a device approved through another Season"
# The Activity log names the phone by its label; personal fields are none; Organisers read it, B and the phone don't.
[ "$(as $A "select who from app.activity_view where command_id = '$(cmd 2722)' and table_name = 'scorer_device' limit 1")" = 'a@x.test' ] || fail "scorer: the approval is not the Organiser's"
[ "$(as $A "select who from app.activity_view where command_id = '$(cmd 2721)' and table_name = 'scorer_device' and op = 'insert'")" = "Bikash's phone" ] \
  || fail "scorer: the request is not named by its label: $(as $A "select who from app.activity_view where command_id = '$(cmd 2721)' and table_name = 'scorer_device'")"
[ "$(as $B "select count(*) from app.activity_view where table_name = 'scorer_device'")|$(as $D1 "select count(*) from app.activity_view")" = '0|0' ] || fail "leak: the Activity log shows devices"
[ "$(as $B "select app.actor_name('$T14', '$D1')")" = "" ] || fail "leak: another Tournament's Organiser looks up a phone's name"
# Revoke: the phone's next status says revoked; the grace window keeps changes entered before the revoke; a pending phone is rejected.
[ "$(tc $A "revoke_scorer_device('$(cmd 2729)', '$S17', '$DV3')")|$(dv $DV3)|$(st $D1)" = "ok|revoked|revoked|Bikash's phone" ] || fail "scorer: revoke"
[ "$(tc $A "revoke_scorer_device('$(cmd 2730)', '$S17', '$DV3')")|$(tc $A "revoke_scorer_device('$(cmd 2731)', '$S17', '$DV5')")|$(dv $DV5)" = 'ok|ok|rejected' ] || fail "scorer: revoke again or revoke a pending request"
[ "$(q "select app.scorer_allows('$D1', '$S17', revoked_at - interval '1 minute')::text||app.scorer_allows('$D1', '$S17', revoked_at + app.grace_window() - interval '1 second')::text||app.scorer_allows('$D1', '$S17', revoked_at + app.grace_window())::text||app.scorer_allows('$D1', '$S17', revoked_at + interval '2 hours')::text from app.scorer_device where id='$DV3'")" = truetruefalsefalse ] \
  || fail "scorer_allows: the grace window"
[ "$(q "select app.scorer_allows('$D3', '$S17', now())::text||app.scorer_allows('$D3', '$S17', now() - interval '1 minute')::text")" = falsefalse ] || fail "scorer_allows: a pending or rejected phone"
# A new link replaces the old: the old token no longer asks; phones already approved stay approved.
[ "$(sl $A 2732 $S17 $STK2)|$(rqc $D4 2733 $STK 'Old link')|$(rqc $D4 2734 $STK2 'New link')" = 'ok|link_dead|ok' ] || fail "scorer: a new link did not replace the old one"
# Revoke the link: nobody asks through it; revoking none is ok; a new link works again.
[ "$(tc $A "revoke_scorer_link('$(cmd 2735)', '$S17')")|$(tc $A "revoke_scorer_link('$(cmd 2736)', '$S17')")|$(rqc $D4 2737 $STK2 'x')" = 'ok|ok|link_dead' ] || fail "scorer: revoke the link"
[ "$(q "select count(*) from app.season where id='$S17' and scorer_token_hash is null")" = 1 ] || fail "scorer: the revoked link remains"
# Any status but finished: a started Season (S18) works; a finished one is season_finished and its link answers link_dead.
[ "$(sl $A 2738 $S18 $STK)|$(rqc $D2 2739 $STK 'Started phone')" = 'ok|ok' ] || fail "scorer: a started Season"
q "update app.season set status = 'finished' where id='$S18'" >/dev/null
[ "$(sl $A 2740 $S18 $STK2)|$(tc $A "revoke_scorer_link('$(cmd 2741)', '$S18')")|$(rqc $D4 2742 $STK 'Late phone')" = 'season_finished|season_finished|link_dead' ] || fail "scorer: a finished Season"
# Isolation: a device of S18 is not allowed in S17, and an approved phone of one Tournament reads nothing of another.
[ "$(q "select app.scorer_allows('$D2', '$S17', now())::text")" = false ] || fail "scorer_allows: another Season"
[ "$(as $D1 "select count(*) from app.team")|$(as $D2 "select count(*) from app.activity_log")|$(as $D1 "select count(*) from app.tournament where id = '$T2'")" = '0|0|0' ] || fail "leak: a phone reads another Tournament"
# The Registration link grant and the phone: a grant holder reads no device and can't use the scorer commands.
[ "$(as $G1 "select count(*) from app.scorer_device")|$(tc $G1 "create_scorer_link('$(cmd 2743)', '$S17', '$(hash $STK)')")|$(approve $G1 2744 $DV3 10)" = '0|not_authorized|not_authorized' ] || fail "leak: a Registration link grant reaches devices"


# --- Pre-match: line-ups, kit colours and On-air Match (Story 4.2). A organises T15 (S19 started, 2 starters and 2 on the bench);
# B organises T2. X1, X2, X3 are approved Teams with Players; M1 and M2 are scheduled (X1 v X2, X1 v X3), M3 is live (X2 v X3), M4 has
# no Teams yet, M5 is finished. D5 and D8 are approved phones of S19, D6 is pending, D7 is approved in S17 (another Season).
T15=11111111-0000-4000-8000-0000000000f1 S19=21111111-0000-4000-8000-0000000000f1
X1=41111111-0000-4000-8000-000000000001 X2=41111111-0000-4000-8000-000000000002 X3=41111111-0000-4000-8000-000000000003
M1=51111111-0000-4000-8000-000000000001 M2=51111111-0000-4000-8000-000000000002 M3=51111111-0000-4000-8000-000000000003
M4=51111111-0000-4000-8000-000000000004 M5=51111111-0000-4000-8000-000000000005
D5=f2111111-0000-4000-8000-000000000005 D6=f2111111-0000-4000-8000-000000000006 D7=f2111111-0000-4000-8000-000000000007
D8=f2111111-0000-4000-8000-000000000008
pl() { printf '61111111-0000-4000-8000-%08d%04d' "$1" "$2"; }   # pl <team 1-3> <shirt>: the Player's id
q "insert into auth.users (id, is_anonymous) values ('$D5', true), ('$D6', true), ('$D7', true), ('$D8', true)" >/dev/null
[ "$(create $A 2800 $T15 21111111-0000-4000-8000-0000000000f0 'Prematch Cup' | grep -c '"ok": true')" = 1 ] || fail "prematch: fixture tournament"
q "insert into app.season (id, tournament_id, number, status, starters, max_bench) values ('$S19', '$T15', 2, 'started', 2, 2)" >/dev/null
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$X1', '$T15', '$S19', 'Red Tigers', 'RTM', '#ff0000', 'approved'), ('$X2', '$T15', '$S19', 'Eight Eagles', 'RE8', '#0000ff', 'approved'),
  ('$X3', '$T15', '$S19', 'Third Team', 'TTT', null, 'approved')" >/dev/null
for t in 1 2 3; do for n in 1 2 3 4 5; do
  q "insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl $t $n)', '$T15', 'Player $t-$n', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$(eval echo \$X$t)', '$(pl $t $n)', $n)" >/dev/null
done; done
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values
  ('$M1', '$T15', '$S19', 'group', 'Group A', 1, '$X1', '$X2', 'scheduled'), ('$M2', '$T15', '$S19', 'group', 'Group A', 2, '$X1', '$X3', 'scheduled'),
  ('$M3', '$T15', '$S19', 'group', 'Group A', 3, '$X2', '$X3', 'live'), ('$M5', '$T15', '$S19', 'group', 'Group A', 5, '$X1', '$X3', 'finished');
  insert into app.match (id, tournament_id, season_id, stage, round, ord, home_src, away_src, status) values
  ('$M4', '$T15', '$S19', 'knockout', 'Final', 4, 'Winner SF1', 'Winner SF2', 'scheduled')" >/dev/null
q "insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values
  ('$T15', '$S19', '$D5', 'Pitch phone', 'approved', repeat('0', 64), now() + interval '1 hour'),
  ('$T15', '$S19', '$D8', 'Bench phone', 'approved', repeat('0', 64), now() + interval '1 hour'),
  ('$T15', '$S19', '$D6', 'Waiting phone', 'pending', repeat('0', 64), now() + interval '1 hour'),
  ('$T14', '$S17', '$D7', 'Other season phone', 'approved', repeat('0', 64), now() + interval '1 hour')" >/dev/null
ts() { tc "$1" "take_scoring('$(cmd "$2")', '$S19', '$3')"; }
tm() { as "$1" "select r->>'message' from app.take_scoring('$(cmd "$2")', '$S19', '$3') r"; }
cm() { as "$1" "select coalesce(app.console_match('$2')::text, 'none')"; }
sc() { q "select coalesce(scoring_device::text, 'none') from app.match where id='$1'"; }
# lu <team> <starter shirts> <bench shirts> <kit>: one side's JSON; shirts are space-separated.
lu() { local t=$1 st= bn= n; for n in $2; do st+="\"$(pl $t "$n")\","; done; for n in ${3:-}; do bn+="\"$(pl $t "$n")\","; done
  printf '{"team_id":"%s","starters":[%s],"bench":[%s],"kit_colour":"%s"}' "$(eval echo \$X$t)" "${st%,}" "${bn%,}" "$4"; }
cl() { tc "$1" "confirm_lineups('$(cmd "$2")', '$S19', '$3', '$4'::jsonb, '$5'::jsonb)"; }
clm() { as "$1" "select r->>'message' from app.confirm_lineups('$(cmd "$2")', '$S19', '$3', '$4'::jsonb, '$5'::jsonb) r"; }
sos() { tc "$1" "show_on_stream('$(cmd "$2")', '$S19', '$3')"; }
air() { q "select coalesce(on_air_match_id::text, 'none') from app.live_state where tournament_id='$T15'"; }
# Isolation first: a pending phone, another Season's phone, a Registration link and another Tournament's Organiser read and change nothing.
for who in $D6 $D7 $G1 $B; do
  [ "$(cm $who $M1)|$(as $who "select count(*) from app.scorer_matches('$S19')")" = 'none|0' ] || fail "leak: $who reads the console"
  [ "$(ts $who 2801 $M1)|$(cl $who 2802 $M1 '{}' '{}')|$(sos $who 2803 $M1)" = 'not_authorized|not_authorized|not_authorized' ] || fail "leak: $who ran a scoring command"
  redo 2801; redo 2802; redo 2803
done
[ "$(sc $M1)|$(q "select count(*) from app.match_lineup")|$(q "select count(*) from app.live_state")" = 'none|0|0' ] || fail "prematch: a refused command wrote"
[ "$(tc $D7 "take_scoring('$(cmd 2804)', '$S17', '$M1')")" = season_setup ] || fail "leak: another Season's phone took scoring through its own Season"
for f in "console_match('$M1')" "scorer_matches('$S19')" "take_scoring('$(cmd 2805)', '$S19', '$M1')" "confirm_lineups('$(cmd 2805)', '$S19', '$M1', '{}', '{}')" "show_on_stream('$(cmd 2805)', '$S19', '$M1')" "release_scoring('$(cmd 2805)', '$S19', '$M1')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
# The Organiser and an approved phone read the console: both Teams home first, Squads without date of birth, the Line-up rules.
[ "$(as $A "select (j->'rules'->>'starters')||'|'||(j->'rules'->>'max_bench')||'|'||jsonb_array_length(j->'teams')||'|'||(j->'teams'->0->>'code')||'|'||(j->'teams'->0->>'side')||'|'||jsonb_array_length(j->'teams'->0->'squad')||'|'||(j->>'holder')||'|'||(j->>'held')||'|'||(j->>'on_air') from (select app.console_match('$M1') j) x")" \
  = '2|2|2|RTM|home|5|false|false|false' ] || fail "console_match: Organiser read"
[ "$(cm $D5 $M1 | grep -c 'date_of_birth\|2000-01-01')" = 0 ] || fail "console_match: personal fields in the Squad"
[ "$(cm $D5 $M1)" != none ] || fail "console_match: an approved phone reads nothing"
# take_scoring: the phone becomes the holder, again is ok, another caller reads read-only; a Match with no Teams or a finished one can't be taken.
[ "$(ts $D5 2810 $M1)|$(sc $M1)|$(ts $D5 2811 $M1)|$(ts $D5 2810 $M1)" = "ok|$D5|ok|ok" ] || fail "take_scoring: holder"
[ "$(ts $A 2812 $M1)|$(tm $D8 2813 $M1)|$(sc $M1)" = "scoring_elsewhere|Another phone is scoring this match.|$D5" ] || fail "take_scoring: a second phone took over"
[ "$(as $A "select (j->>'holder')||(j->>'held') from (select app.console_match('$M1') j) x")|$(as $D5 "select (j->>'holder')||(j->>'held') from (select app.console_match('$M1') j) x")" = 'falsetrue|truetrue' ] \
  || fail "console_match: holder flags"
[ "$(ts $D5 2814 $M4)|$(ts $D5 2815 $M5)|$(ts $D5 2816 $(cmd 7))|$(sc $M4)" = 'sides_unknown|match_finished|match_missing|none' ] || fail "take_scoring: unknown sides, finished or missing Match"
[ "$(q "select count(*)||':'||bool_and(actor = '$D5') from app.activity_log where command_id='$(cmd 2810)' and table_name = 'match' and op = 'update'")" = '1:true' ] || fail "take_scoring: not logged"
# confirm_lineups: only the holder; counts in words; Players from the Team's Squad; Teams of the Match; a kit colour.
RED='#ff0000' BLUE='#0000ff'
H=$(lu 1 '1 2' '3' $RED) AW=$(lu 2 '1 2' '' $BLUE)
[ "$(cl $A 2820 $M1 "$H" "$AW")|$(cl $D8 2821 $M1 "$H" "$AW")" = 'not_scoring_device|not_scoring_device' ] || fail "confirm_lineups: a non-holder confirmed"
[ "$(clm $D5 2822 $M1 "$(lu 1 '1' '' $RED)" "$AW")" = "Line-up needs 2 starters. You've picked 1." ] || fail "confirm_lineups: too few starters"
[ "$(clm $D5 2823 $M1 "$H" "$(lu 2 '1 2' '3 4 5' $BLUE)")" = "Bench can hold up to 2. You've picked 3." ] || fail "confirm_lineups: bench too long"
[ "$(cl $D5 2824 $M1 "$(lu 1 '1 2' '' $RED)" "$(lu 2 '1 1' '' $BLUE)")|$(cl $D5 2825 $M1 "$H" "$(lu 3 '1 2' '' $BLUE)")|$(cl $D5 2826 $M1 "$H" "$(lu 1 '1 2' '' $BLUE)")" \
  = 'lineup_invalid|lineup_invalid|lineup_invalid' ] || fail "confirm_lineups: duplicate Player, a Team outside the Match, the same Team twice"
[ "$(cl $D5 2827 $M1 "$H" "$(lu 2 '1 2' '' '#FF0000')")|$(cl $D5 2828 $M1 "$H" "$(lu 2 '1 2' '' red)")|$(cl $D5 2829 $M1 "$H" "$(printf '{"team_id":"%s","starters":["x"]}' $X2)")" \
  = 'lineup_invalid|lineup_invalid|lineup_invalid' ] || fail "confirm_lineups: bad kit colour or bad JSON"
[ "$(cl $D5 2830 $M1 "$(lu 1 '1 2' '' $RED)" "$(printf '{"team_id":"%s","starters":["%s","%s"],"bench":[],"kit_colour":"#0000ff"}' $X2 "$(pl 1 3)" "$(pl 1 4)")")" = lineup_invalid ] \
  || fail "confirm_lineups: another Team's Players"
[ "$(cl $D5 2836 $M1 "$H" "$(printf '{"team_id":"%s","starters":["%s","%s"],"bench":[]}' $X2 "$(pl 2 1)" "$(pl 2 2)")")" = lineup_invalid ] || fail "confirm_lineups: a missing kit colour"
[ "$(cl $D5 87100 $M1 "${H%\}},\"formation\":\"2\"}" "$AW")|$(cl $D5 87101 $M1 "${H%\}},\"formation\":\"x\"}" "$AW")" = 'lineup_invalid|lineup_invalid' ] || fail "0087: a formation that does not fit was accepted"
[ "$(sos $A 2837 $M4)" = sides_unknown ] || fail "show_on_stream: a Match with no Teams"
[ "$(q "select count(*) from app.match_lineup")" = 0 ] || fail "confirm_lineups: a refused command wrote"
# Confirm: both sides saved; the repeat answers alike; the console shows them.
[ "$(cl $D5 2831 $M1 "$H" "$AW")|$(cl $D5 2831 $M1 "$H" "$AW")" = 'ok|ok' ] || fail "confirm_lineups: not saved"
[ "$(q "select string_agg(l.side||':'||t.code||':'||l.version||':'||cardinality(l.starters)||':'||cardinality(l.bench)||':'||l.kit_colour, ' ' order by l.side) from app.match_lineup l join app.team t on t.id = l.team_id where l.match_id='$M1'")" \
  = 'away:RE8:1:2:0:#0000ff home:RTM:1:2:1:#ff0000' ] || fail "confirm_lineups: rows"
[ "$(cm $D5 $M1 | grep -c '"version": 1')" -ge 1 ] || fail "console_match: lineups not shown"
[ "$(q "select count(*)||':'||bool_and(actor = '$D5') from app.activity_log where command_id='$(cmd 2831)' and table_name = 'match_lineup' and op = 'insert'")" = '2:true' ] || fail "confirm_lineups: not logged with the phone"
[ "$(as $A "select who from app.activity_view where command_id = '$(cmd 2831)' and table_name = 'match_lineup' limit 1")" = 'Pitch phone' ] || fail "confirm_lineups: the log does not name the phone"
# Swap and re-confirm before kick-off: the sides exchange, versions rise by one, the kit colour of the day can change.
[ "$(cl $D5 2832 $M1 "${AW%\}},\"formation\":\"1\"}" "$(lu 1 '1 2' '3 4' '#fafafa')")" = ok ] || fail "confirm_lineups: swap"
[ "$(as $D5 "select concat_ws('|', j->'teams'->0->'lineup'->>'formation', coalesce(j->'teams'->1->'lineup'->>'formation', 'none')) from (select app.console_match('$M1') j) x")" = '1|none' ] || fail "0087: formation not in console_match"
[ "$(q "select string_agg(l.side||':'||t.code||':'||l.version||':'||l.kit_colour, ' ' order by l.side) from app.match_lineup l join app.team t on t.id = l.team_id where l.match_id='$M1'")" \
  = 'away:RTM:2:#fafafa home:RE8:2:#0000ff' ] || fail "confirm_lineups: swapped rows"
[ "$(as $D5 "select (j->'teams'->0->>'code')||(j->'teams'->1->>'code') from (select app.console_match('$M1') j) x")" = RE8RTM ] || fail "console_match: swapped order"
# A line-up of a Match that is live can't change; one nobody holds says so.
[ "$(ts $A 2833 $M3)|$(cl $A 2834 $M3 "$(lu 2 '1 2' '' $BLUE)" "$(lu 3 '1 2' '' $RED)")" = 'ok|match_started' ] || fail "confirm_lineups: a live Match"
[ "$(cl $D8 2835 $M2 "$H" "$AW")" = not_scoring_device ] || fail "confirm_lineups: an unheld Match"
# show_on_stream: the holder or an Organiser; the new Match replaces the old; a phone that doesn't hold the Match can't.
[ "$(sos $D5 2840 $M1)|$(air)|$(sos $D8 2841 $M2)|$(air)" = "ok|$M1|not_scoring_device|$M1" ] || fail "show_on_stream: holder or not"
[ "$(sos $A 2842 $M3)|$(air)|$(q "select count(*)||':'||max(version) from app.live_state where tournament_id='$T15'")" = "ok|$M3|1:2" ] || fail "show_on_stream: the Organiser replaced the On-air Match"
[ "$(sos $A 2843 $M3)|$(q "select version from app.live_state where tournament_id='$T15'")|$(sos $A 2844 $M5)|$(sos $A 2845 $(cmd 7))" = 'ok|2|match_finished|match_missing' ] || fail "show_on_stream: again, finished, missing"
[ "$(as $D5 "select (j->>'on_air') from (select app.console_match('$M1') j) x")|$(as $A "select (j->>'on_air') from (select app.console_match('$M3') j) x")" = 'false|true' ] || fail "console_match: on-air flag"
[ "$(as $A "select count(*) from app.live_state")|$(as $B "select count(*) from app.live_state")|$(as $D5 "select count(*) from app.live_state")|$(as $A "select count(*) from app.match_lineup")|$(as $D5 "select count(*) from app.match_lineup")|$(as $B "select count(*) from app.match_lineup")" = '1|0|0|2|0|0' ] \
  || fail "leak: live_state or match_lineup read"
# release_scoring (FT-3): only the holder lets go, only of a Match that has not started; a non-holder changes nothing; the version stays.
rs() { tc "$1" "release_scoring('$(cmd "$2")', '$S19', '$3')"; }
RV=$(q "select version from app.match where id='$M1'")
M3H=$(sc $M3)
[ "$(rs $D8 2850 $M1)|$(rs $A 2851 $M1)|$(sc $M1)|$(rs $D7 2852 $M1)|$(rs $G1 2853 $M1)" = "ok|ok|$D5|not_authorized|not_authorized" ] || fail "release_scoring: a non-holder changed scoring or a stranger was heard"
[ "$(rs $D5 2854 $M1)|$(sc $M1)|$(rs $D5 2854 $M1)|$(rs $D5 2855 $M1)|$(q "select version from app.match where id='$M1'")|$(q "select coalesce(scoring_prev_device::text, 'none') from app.match where id='$M1'")" = "ok|none|ok|ok|$RV|none" ] || fail "release_scoring: the holder"
[ "$(ts $D8 2856 $M1)|$(sc $M1)|$(rs $D8 2857 $M1)|$(ts $D5 2858 $M1)|$(sc $M1)" = "ok|$D8|ok|ok|$D5" ] || fail "release_scoring: another phone could not take it after the release"
[ "$(rs $D5 2859 $M4)|$(rs $D5 2860 $M5)|$(rs $D5 2861 $(cmd 7))" = 'ok|ok|match_missing' ] || fail "release_scoring: unheld, finished or missing Match"
[ "$(rs $M3H 2862 $M3)|$(sc $M3)" = "ok|$M3H" ] || fail "release_scoring: a live Match was released"
[ "$(q "select count(*)||':'||bool_and(actor = '$D5') from app.activity_log where command_id='$(cmd 2854)' and table_name = 'match' and op = 'update'")" = '1:true' ] || fail "release_scoring: not logged"
# Matches for a Scorer phone: the next scheduled and the live ones, with who holds them.
[ "$(as $D5 "select string_agg(match_id||':'||status||':'||home_code||':'||away_code||':'||held||':'||mine, ' ' order by ord) from app.scorer_matches('$S19')")" \
  = "$M1:scheduled:RTM:RE8:true:true $M3:live:RE8:TTT:true:false" ] || fail "scorer_matches: $(as $D5 "select string_agg(match_id||':'||status||':'||held||':'||mine, ' ' order by ord) from app.scorer_matches('$S19')")"
[ "$(as $D8 "select count(*) filter (where mine) from app.scorer_matches('$S19')")" = 0 ] || fail "scorer_matches: another phone's Match is mine"
# Nothing writes a score or a status, and a phone writes no table directly.
[ "$(q "select string_agg(status||coalesce(hg::text,'-'), ',' order by ord) from app.match where season_id='$S19'")" = 'scheduled-,scheduled-,live-,scheduled-,finished-' ] || fail "prematch: a Match changed"
for stmt in "update app.match set scoring_device = null" "update app.match_lineup set side = 'home'" "insert into app.live_state (tournament_id) values ('$T15')" "delete from app.match_lineup"; do
  out=$(as $D5 "$stmt" 2>&1 || true)
  [[ $out == *"permission denied"* ]] || fail "a phone wrote directly: $stmt: $out"
done
# Revoked: the next read and command are refused (changes entered before the revoke still count within the grace window).
q "update app.scorer_device set status = 'revoked', revoked_at = now() - interval '2 hours' where user_id = '$D5'" >/dev/null
[ "$(cm $D5 $M1)|$(ts $D5 2850 $M2)|$(sos $D5 2851 $M1)" = 'none|not_authorized|not_authorized' ] || fail "prematch: a revoked phone still works"
# A Season that is not started refuses every scoring command, whoever asks.
q "update app.season set status = 'finished' where id='$S19'" >/dev/null
[ "$(ts $A 2852 $M2)|$(sos $A 2853 $M2)|$(cl $A 2854 $M2 "$H" "$AW")" = 'season_finished|season_finished|season_finished' ] || fail "prematch: a finished Season"


# --- Match clock and periods (Story 4.3). S20 of T15 is started with 2 periods and extra time (2 periods, knockout Matches only).
# X4, X5 play N1 (group, no extra time) and N2 (knockout, extra time); X4 v X6 is N3 (no line-ups). D9 is an approved phone of S20,
# D10 is pending in S20; D7 (S17) and G1 stay outside.
S20=21111111-0000-4000-8000-0000000000f2
X4=41111111-0000-4000-8000-000000000004 X5=41111111-0000-4000-8000-000000000005 X6=41111111-0000-4000-8000-000000000006
N1=51111111-0000-4000-8000-0000000000a1 N2=51111111-0000-4000-8000-0000000000a2 N3=51111111-0000-4000-8000-0000000000a3
D9=f2111111-0000-4000-8000-000000000009 D10=f2111111-0000-4000-8000-00000000000a
q "insert into auth.users (id, is_anonymous) values ('$D9', true), ('$D10', true)" >/dev/null
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, extra_time, extra_time_periods)
   values ('$S20', '$T15', 3, 'started', 2, 2, 2, true, 2)" >/dev/null
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$X4', '$T15', '$S20', 'Four FC', 'FOU', '#ff0000', 'approved'), ('$X5', '$T15', '$S20', 'Five FC', 'FIV', '#0000ff', 'approved'),
  ('$X6', '$T15', '$S20', 'Six FC', 'SIX', null, 'approved')" >/dev/null
for t in 4 5; do for n in 1 2; do
  q "insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl $t $n)', '$T15', 'Player $t-$n', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$(eval echo \$X$t)', '$(pl $t $n)', $n)" >/dev/null
done; done
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values
  ('$N1', '$T15', '$S20', 'group', 'Group A', 1, '$X4', '$X5', 'scheduled'), ('$N2', '$T15', '$S20', 'knockout', 'Final', 2, '$X4', '$X5', 'scheduled'),
  ('$N3', '$T15', '$S20', 'group', 'Group A', 3, '$X4', '$X6', 'scheduled')" >/dev/null
q "insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values
  ('$T15', '$S20', '$D9', 'Clock phone', 'approved', repeat('0', 64), now() + interval '1 hour'),
  ('$T15', '$S20', '$D10', 'Waiting phone', 'pending', repeat('0', 64), now() + interval '1 hour')" >/dev/null
mver() { q "select version from app.match where id='$1'"; }
# ck <user> <command> <n> <match> [extra args]: a clock command at the Match's current version.
ck() { tc "$1" "$2('$(cmd "$3")', '$S20', '$4', $(mver "$4")${5:+, $5})"; }
st() { q "select status||':'||coalesce(clock->>'period', '-')||':'||coalesce(clock->>'running', '-')||':'||coalesce(clock->>'interval', '-') from app.match where id='$1'"; }
evs() { q "select coalesce(string_agg(kind||period, ',' order by created_at, entered_at), 'none') from app.match_event where match_id='$1'"; }
ts20() { tc "$1" "take_scoring('$(cmd "$2")', '$S20', '$3')"; }
# Isolation: a pending phone, another Season's phone, a Registration link and another Tournament's Organiser run and read nothing.
for who in $D10 $D7 $G1 $B; do
  [ "$(ck $who start_clock 2900 $N1)|$(ck $who pause_clock 2901 $N1)|$(ck $who next_period 2902 $N1)|$(ck $who set_clock 2903 $N1 1000)|$(ck $who end_match 2904 $N1)" \
    = 'not_authorized|not_authorized|not_authorized|not_authorized|not_authorized' ] || fail "leak: $who ran a clock command"
  [ "$(cm $who $N1)" = none ] || fail "leak: $who reads the clock"
  for n in 2900 2901 2902 2903 2904; do redo $n; done
done
[ "$(st $N1)|$(evs $N1)" = 'scheduled:-:-:-|none' ] || fail "clock: a refused command wrote"
for f in "start_clock('$(cmd 2905)', '$S20', '$N1', 1)" "pause_clock('$(cmd 2905)', '$S20', '$N1', 1)" "next_period('$(cmd 2905)', '$S20', '$N1', 1)" \
  "set_clock('$(cmd 2905)', '$S20', '$N1', 1, 1000)" "end_match('$(cmd 2905)', '$S20', '$N1', 1)" "match_score('$N1')" "clock_step('$D9', 'start', '$(cmd 2905)', '$S20', '$N1', 1, now(), null)"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
# The helpers are not callable by an approved phone either.
for f in "match_score('$N1')" "clock_step('$D9', 'start', '$(cmd 2905)', '$S20', '$N1', 1, now(), null)"; do
  out=$(as $D9 "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "phone: can execute $f: $out"
done
# Not the holder; no line-ups yet.
[ "$(ck $D9 start_clock 2906 $N1)" = not_scoring_device ] || fail "clock: a phone that holds nothing started the clock"
[ "$(ts20 $D9 2907 $N1)|$(ts20 $D9 2908 $N3)|$(ck $D9 start_clock 2909 $N3)|$(ck $A start_clock 2910 $N1)" = 'ok|ok|lineups_missing|not_scoring_device' ] || fail "clock: line-ups or holder"
[ "$(st $N3)|$(st $N1)" = 'scheduled:-:-:-|scheduled:-:-:-' ] || fail "clock: lineups_missing changed the Match"
LA=$(lu 4 '1 2' '' '#ff0000') LB=$(lu 5 '1 2' '' '#0000ff')
[ "$(tc $D9 "confirm_lineups('$(cmd 2911)', '$S20', '$N1', '$LA'::jsonb, '$LB'::jsonb)")" = ok ] || fail "clock: confirm line-ups"
# Start: a stale version is a conflict that writes nothing; the first start puts the Match live in period 1 with a divider.
[ "$(tc $D9 "start_clock('$(cmd 2912)', '$S20', '$N1', 99)")" = version_conflict ] || fail "start_clock: a stale version"
[ "$(st $N1)" = 'scheduled:-:-:-' ] || fail "start_clock: a stale version wrote"
[ "$(tc $D9 "start_clock('$(cmd 2960)', '$S20', '$N1', $(mver $N1), now() - interval '1 day')")|$(q "select (clock->>'anchor_at')::timestamptz >= now() - app.grace_window() - interval '1 minute' from app.match where id='$N1'")" = 'ok|t' ] || fail "start_clock: a stale at started the clock hours in"
q "update app.match set clock = null, status = 'scheduled', version = version + 1 where id='$N1'; delete from app.match_event where match_id='$N1'" >/dev/null
[ "$(ck $D9 start_clock 2913 $N1)|$(st $N1)|$(evs $N1)" = 'ok|live:1:true:false|period_start1' ] || fail "start_clock: first start"
[ "$(q "select hg is null and ag is null from app.match where id='$N1'")" = t ] || fail "start_clock: a score was written"
[ "$(tc $D9 "start_clock('$(cmd 2913)', '$S20', '$N1', 1)")|$(evs $N1)" = 'ok|period_start1' ] || fail "start_clock: the same command twice"
[ "$(ck $D9 start_clock 2914 $N1)|$(ck $D9 set_clock 2915 $N1 -5)|$(ck $D9 set_clock 2916 $N1 30000000)" = 'clock_invalid|clock_invalid|clock_invalid' ] || fail "clock: start while running, or a clock out of range"
# The clock reads elapsed_ms plus the time since anchor_at: pause 125 s later keeps about 125 s; the time of the change is clamped.
q "update app.match set clock = jsonb_set(clock, '{anchor_at}', to_jsonb(now() - interval '125 seconds')) where id='$N1'" >/dev/null
[ "$(ck $D9 pause_clock 2917 $N1)|$(q "select ((clock->>'elapsed_ms')::int between 125000 and 130000)||':'||(clock->>'running') from app.match where id='$N1'")" = 'ok|true:false' ] || fail "pause_clock: elapsed"
[ "$(ck $D9 pause_clock 2918 $N1)" = clock_invalid ] || fail "pause_clock: already paused"
E1=$(q "select clock->>'elapsed_ms' from app.match where id='$N1'")
# at before the last change counts as the last change (no time passes); at in the future counts as now.
[ "$(tc $D9 "start_clock('$(cmd 2919)', '$S20', '$N1', $(mver $N1), now() - interval '1 day')")|$(tc $D9 "pause_clock('$(cmd 2920)', '$S20', '$N1', $(mver $N1), now() - interval '2 days')")|$(q "select clock->>'elapsed_ms' from app.match where id='$N1'")" = "ok|ok|$E1" ] \
  || fail "clock: an at before the last change moved the clock"
[ "$(tc $D9 "start_clock('$(cmd 2921)', '$S20', '$N1', $(mver $N1), now() + interval '1 hour')")|$(q "select (clock->>'anchor_at')::timestamptz <= now() from app.match where id='$N1'")" = 'ok|t' ] || fail "clock: an at in the future"
# Correct the clock: 14:00 now; the Match, the event and the Activity log say so; the clock keeps running.
[ "$(ck $D9 set_clock 2922 $N1 840000)|$(q "select (clock->>'elapsed_ms')||':'||(clock->>'running') from app.match where id='$N1'")" = 'ok|840000:true' ] || fail "set_clock"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 2922)' and table_name = 'match' and op = 'update'")|$(q "select count(*) from app.match_event where id='$(cmd 2922)' and kind='clock_set' and minute=14")" = '1|1' ] || fail "set_clock: not logged"
# Periods: 2 periods, a group Match has no extra time. Interval, 2nd period, then only End the match.
[ "$(ck $D9 next_period 2923 $N1)|$(st $N1)" = 'ok|live:1:false:true' ] || fail "next_period: into the interval"
[ "$(ck $D9 start_clock 2924 $N1)|$(ck $D9 pause_clock 2925 $N1)" = 'clock_invalid|clock_invalid' ] || fail "clock: running an interval"
[ "$(ck $D9 next_period 2926 $N1)|$(st $N1)|$(q "select clock->>'elapsed_ms' from app.match where id='$N1'")" = 'ok|live:2:true:false|0' ] || fail "next_period: 2nd half"
[ "$(ck $D9 next_period 2927 $N1)|$(evs $N1)" = 'clock_invalid|period_start1,clock_set1,period_end1,period_start2' ] || fail "next_period: a group Match has no extra time: $(evs $N1)"
[ "$(q "select string_agg(score_home||'-'||score_away, ',') from app.match_event where match_id='$N1' and kind like 'period%'")" = '0-0,0-0,0-0' ] || fail "next_period: dividers carry the score"
# End the match: finished, the score from match_score, nothing typed; then every clock command is match_finished.
[ "$(ck $D9 end_match 2928 $N1)|$(st $N1)|$(q "select hg||'-'||ag from app.match where id='$N1'")|$(evs $N1 | grep -o 'match_end2')" = 'ok|finished:2:false:false|0-0|match_end2' ] || fail "end_match"
[ "$(ck $D9 start_clock 2929 $N1)|$(ck $D9 next_period 2930 $N1)|$(ck $D9 end_match 2931 $N1)|$(ck $D9 set_clock 2932 $N1 1000)" = 'match_finished|match_finished|match_finished|match_finished' ] || fail "clock: a finished Match"
# Extra time: a knockout Match from the last regular period; extra-time periods follow the same pattern; no step after the last one.
[ "$(ts20 $D9 2940 $N2)|$(tc $D9 "confirm_lineups('$(cmd 2941)', '$S20', '$N2', '$LA'::jsonb, '$LB'::jsonb)")|$(ck $D9 start_clock 2942 $N2)" = 'ok|ok|ok' ] || fail "extra time: start"
seq=
for n in 2943 2944 2945 2946 2947 2948; do seq+="$(ck $D9 next_period $n $N2)|$(st $N2); "; done
[ "$seq" = 'ok|live:1:false:true; ok|live:2:true:false; ok|live:3:true:false; ok|live:3:false:true; ok|live:4:true:false; clock_invalid|live:4:true:false; ' ] || fail "extra time: $seq"
[ "$(ck $D9 end_match 2949 $N2 'now(), 4, 3, null, null')|$(st $N2)|$(evs $N2)" = 'ok|finished:4:false:false|period_start1,period_end1,period_start2,period_start3,period_end3,period_start4,match_end4' ] \
  || fail "extra time: end $(evs $N2) $(st $N2)"
# The console: clock, score, rules and the events newest first, the same for the phone and the Organiser; no personal fields.
[ "$(as $D9 "select (j->'rules'->>'periods')||'|'||(j->'rules'->>'extra_time_periods')||'|'||(j->'clock'->>'period')||'|'||(j->'score'->>'home')||'|'||jsonb_array_length(j->'events')||'|'||(j->'events'->0->>'kind')||'|'||(j->'events'->-1->>'kind') from (select app.console_match('$N2') j) x")" \
  = '2|2|4|0|7|match_end|period_start' ] || fail "console_match: N2"
[ "$(as $A "select (j->'rules'->>'extra_time_periods')||'|'||(j->'match'->>'version')||'|'||(j->'clock'->>'elapsed_ms') from (select app.console_match('$N1') j) x")" = "0|$(mver $N1)|$(q "select clock->>'elapsed_ms' from app.match where id='$N1'")" ] || fail "console_match: N1 group Match"
[ "$(as $A "select app.console_match('$N3')->'clock'->>'period'")|$(as $A "select jsonb_array_length(app.console_match('$N3')->'events')")" = '0|0' ] || fail "console_match: an unstarted Match"
# Reads and writes: Organisers read the events of their Tournament only; a phone and another Tournament's Organiser read none; nobody writes.
[ "$(as $A "select count(*) from app.match_event")|$(as $B "select count(*) from app.match_event")|$(as $D9 "select count(*) from app.match_event")|$(as $G1 "select count(*) from app.match_event")" = '12|0|0|0' ] || fail "leak: match_event read"
for stmt in "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at) values (gen_random_uuid(), '$T15', '$S20', '$N3', 'period_start', 1, 0, now())" \
  "update app.match_event set minute = 0" "delete from app.match_event" "update app.match set clock = null" "update app.match set hg = 9, ag = 9"; do
  out=$(as $D9 "$stmt" 2>&1 || true)
  [[ $out == *"permission denied"* ]] || fail "a phone wrote directly: $stmt: $out"
  out=$(as $A "$stmt" 2>&1 || true)
  [[ $out == *"permission denied"* ]] || fail "an Organiser wrote directly: $stmt: $out"
done
# Only the Match's own commands wrote hg and ag; the other Match has no score.
[ "$(q "select string_agg(coalesce(hg::text, '-'), ',' order by ord) from app.match where season_id='$S20'")" = '0,0,-' ] || fail "clock: scores"
# A revoked phone and a finished Season: refused.
q "update app.scorer_device set status = 'revoked', revoked_at = now() - interval '2 hours' where user_id = '$D9'" >/dev/null
[ "$(ck $D9 start_clock 2950 $N3)|$(cm $D9 $N3)" = 'not_authorized|none' ] || fail "clock: a revoked phone still works"
q "update app.season set status = 'finished' where id='$S20'" >/dev/null
[ "$(ck $A start_clock 2951 $N3)|$(ck $A end_match 2952 $N3)" = 'season_finished|season_finished' ] || fail "clock: a finished Season"

# --- Goals (Story 4.4). S21 of T15: X7 v X8 in W1 (live, line-ups as listed), W2 (live, line-ups swapped), W3 (scheduled). D11 is an approved phone of
# S21, D12 is pending; D7 (S17), D9 (S20, revoked), G1 and Organiser B stay outside. A is an Organiser of T15 who does not hold scoring.
S21=21111111-0000-4000-8000-0000000000f3
X7=42111111-0000-4000-8000-000000000007 X8=42111111-0000-4000-8000-000000000008
W1=52111111-0000-4000-8000-0000000000b1 W2=52111111-0000-4000-8000-0000000000b2 W3=52111111-0000-4000-8000-0000000000b3
D11=f3111111-0000-4000-8000-00000000000b D12=f3111111-0000-4000-8000-00000000000c
q "insert into auth.users (id, is_anonymous) values ('$D11', true), ('$D12', true)" >/dev/null
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods) values ('$S21', '$T15', 4, 'started', 2, 2, 2)" >/dev/null
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$X7', '$T15', '$S21', 'Seven FC', 'SEV', '#ff0000', 'approved'), ('$X8', '$T15', '$S21', 'Eight FC', 'EIG', '#0000ff', 'approved')" >/dev/null
for t in 7 8; do for n in 1 2 3; do
  q "insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl $t $n)', '$T15', 'Player $t-$n', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$(eval echo \$X$t)', '$(pl $t $n)', $n)" >/dev/null
done; done
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values
  ('$W1', '$T15', '$S21', 'group', 'Group A', 1, '$X7', '$X8', 'scheduled'), ('$W2', '$T15', '$S21', 'group', 'Group A', 2, '$X7', '$X8', 'scheduled'),
  ('$W3', '$T15', '$S21', 'group', 'Group A', 3, '$X7', '$X8', 'scheduled')" >/dev/null
q "insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values
  ('$T15', '$S21', '$D11', 'Goal phone', 'approved', repeat('0', 64), now() + interval '1 hour'),
  ('$T15', '$S21', '$D12', 'Waiting phone', 'pending', repeat('0', 64), now() + interval '1 hour')" >/dev/null
# gl <user> <n> <match> <team> <player|null> [own] [minute]: record_goal in period 1. gx <user> <command> <n> <goal n> [args]: a goal command at the goal's version.
gl() { local p=$5; [ "$p" = null ] || p="'$p'"; tc "$1" "record_goal('$(cmd "$2")', '$S21', '$3', '$4', $p, ${6:-false}, 1, ${7:-3})"; }
gver() { q "select version from app.match_event where id='$(cmd "$1")'"; }
gx() { tc "$1" "$2('$(cmd "$3")', '$S21', '$(cmd "$4")', $(gver "$4")${5:+, $5})"; }
gscore() { q "select coalesce(hg::text, '-')||'-'||coalesce(ag::text, '-') from app.match where id='$1'"; }
gcount() { q "select count(*) from app.match_event where match_id='$1' and kind='goal'"; }
gck() { tc "$1" "$2('$(cmd "$3")', '$S21', '$4', $(mver "$4"))"; }
for who in $D12 $D7 $D9 $G1 $B; do
  [ "$(gl $who 3100 $W1 $X7 $(pl 7 1))|$(tc $who "add_assist('$(cmd 3101)', '$S21', '$(cmd 3100)', 1, '$(pl 7 2)')")|$(tc $who "edit_event('$(cmd 3102)', '$S21', '$(cmd 3100)', 1, null, false, 5)")|$(tc $who "delete_event('$(cmd 3103)', '$S21', '$(cmd 3100)', 1)")" \
    = 'not_authorized|not_authorized|not_authorized|not_authorized' ] || fail "leak: $who ran a goal command"
  [ "$(cm $who $W1)" = none ] || fail "leak: $who reads the goals"
  for n in 3100 3101 3102 3103; do redo $n; done
done
[ "$(gcount $W1)|$(gscore $W1)" = '0|---' ] || fail "goals: a refused command wrote: $(gcount $W1)|$(gscore $W1)"
for f in "record_goal('$(cmd 3104)', '$S21', '$W1', '$X7', null, false, 1, 3)" "add_assist('$(cmd 3104)', '$S21', '$(cmd 3100)', 1, null)" \
  "edit_event('$(cmd 3104)', '$S21', '$(cmd 3100)', 1, null, false, 5)" "delete_event('$(cmd 3104)', '$S21', '$(cmd 3100)', 1)" "match_score('$W1')" "match_goal_score()" \
  "goal_step('$D11', 'record', '$(cmd 3104)', '$S21', '$W1', null, null, '$X7', null, false, 1, 3, now())"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
# The helpers are not callable by an approved phone either.
for f in "match_score('$W1')" "match_goal_score()" "goal_step('$D11', 'record', '$(cmd 3104)', '$S21', '$W1', null, null, '$X7', null, false, 1, 3, now())"; do
  out=$(as $D11 "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "phone: can execute $f: $out"
done
# Not live, not the holder.
[ "$(gl $D11 3105 $W1 $X7 $(pl 7 1))|$(gl $A 3106 $W1 $X7 $(pl 7 1))" = 'not_scoring_device|not_scoring_device' ] || fail "goals: a phone that holds nothing scored"
[ "$(tc $D11 "take_scoring('$(cmd 3107)', '$S21', '$W1')")|$(tc $D11 "take_scoring('$(cmd 3108)', '$S21', '$W2')")|$(tc $D11 "take_scoring('$(cmd 3109)', '$S21', '$W3')")" = 'ok|ok|ok' ] || fail "goals: take scoring"
[ "$(gl $D11 3110 $W3 $X7 $(pl 7 1))|$(gl $A 3111 $W3 $X7 $(pl 7 1))" = 'match_not_live|not_scoring_device' ] || fail "goals: a Match that is not live"
LA=$(lu 7 '1 2' '' '#ff0000') LB=$(lu 8 '1 2' '' '#0000ff')
[ "$(tc $D11 "confirm_lineups('$(cmd 3112)', '$S21', '$W1', '$LA'::jsonb, '$LB'::jsonb)")|$(tc $D11 "confirm_lineups('$(cmd 3113)', '$S21', '$W2', '$LB'::jsonb, '$LA'::jsonb)")|$(gck $D11 start_clock $((3114)) $W1)|$(gck $D11 start_clock 3115 $W2)" = 'ok|ok|ok|ok' ] \
  || fail "goals: put the Matches live"
M0=$(mver $W1)
# Goal: the score follows from the goal rows, the Match version stays, and the goal is logged.
[ "$(gl $D11 3120 $W1 $X7 $(pl 7 1) false 3)|$(gscore $W1)|$(mver $W1)" = "ok|1-0|$M0" ] || fail "record_goal: score or version"
[ "$(q "select kind||period||':'||minute||':'||own_goal||':'||version||':'||coalesce(deleted_at::text, 'live') from app.match_event where id='$(cmd 3120)'")" = 'goal1:3:false:1:live' ] || fail "record_goal: row"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 3120)' and table_name = 'match_event' and op = 'insert'")|$(q "select count(*) from app.activity_log where command_id='$(cmd 3120)' and table_name = 'match' and op = 'update'")" = '1|1' ] || fail "record_goal: not logged"
[ "$(tc $D11 "record_goal('$(cmd 3120)', '$S21', '$W1', '$X7', '$(pl 7 1)', false, 1, 3)")|$(gcount $W1)|$(gscore $W1)" = 'ok|1|1-0' ] || fail "record_goal: the same command twice"
# Own goal for X8 and an unknown scorer for X7.
[ "$(gl $D11 3121 $W1 $X8 null true 7)|$(gscore $W1)|$(gl $D11 3122 $W1 $X7 null false 9)|$(gscore $W1)" = 'ok|1-1|ok|2-1' ] || fail "record_goal: own goal or unknown scorer"
[ "$(q "select own_goal||':'||coalesce(player_id::text, 'none') from app.match_event where id='$(cmd 3121)'")" = 'true:none' ] || fail "record_goal: own goal row: $(q "select own_goal||':'||coalesce(player_id::text, 'none') from app.match_event where id='$(cmd 3121)'")"
# Refused goals write nothing.
[ "$(gl $D11 3123 $W1 $X4 null)|$(gl $D11 3124 $W1 $X7 $(pl 8 1))|$(gl $D11 3125 $W1 $X7 $(pl 7 1) true)|$(tc $D11 "record_goal('$(cmd 3126)', '$S21', '$W1', '$X7', null, false, 0, 3)")|$(tc $D11 "record_goal('$(cmd 3127)', '$S21', '$W1', '$X7', null, false, 1, -1)")" \
  = 'team_invalid|player_invalid|player_invalid|goal_invalid|goal_invalid' ] || fail "record_goal: invalid goals"
[ "$(gcount $W1)|$(gscore $W1)" = '3|2-1' ] || fail "record_goal: a refused goal wrote"
# The holder's next clock command still matches the Match version after goals.
[ "$(gck $D11 pause_clock 3128 $W1)" = ok ] || fail "goals: a goal broke the next clock command"
# Assist: a stale version is a conflict with the goal's current fields; the scorer and an own goal take none.
[ "$(tc $D11 "add_assist('$(cmd 3130)', '$S21', '$(cmd 3120)', 9, '$(pl 7 2)')")|$(gver 3120)" = 'version_conflict|1' ] || fail "add_assist: a stale version"
[ "$(as $D11 "select (r->'conflict'->>'current_version')||':'||(r->'conflict'->'current'->>'minute') from app.add_assist('$(cmd 3131)', '$S21', '$(cmd 3120)', 9, '$(pl 7 2)') r")" = '1:3' ] || fail "add_assist: conflict payload"
[ "$(gx $D11 add_assist 3132 3120 "'$(pl 7 1)'")|$(gx $D11 add_assist 3133 3121 "'$(pl 8 1)'")|$(gx $D11 add_assist 3134 3120 "'$(pl 8 2)'")" = 'player_invalid|player_invalid|player_invalid' ] || fail "add_assist: invalid assist"
[ "$(gx $D11 add_assist 3135 3120 "'$(pl 7 2)'")|$(gver 3120)|$(q "select assist_id from app.match_event where id='$(cmd 3120)'")" = "ok|2|$(pl 7 2)" ] || fail "add_assist"
# How it was scored (0092): set, refused when unknown or on an own goal, a stale version, then cleared; the assist stays and each change raises the version once.
gt() { q "select coalesce(goal_type, 'none')||':'||version||':'||coalesce(assist_id::text, 'none') from app.match_event where id='$(cmd 3120)'"; }
gt0=$(gver 3120)
[ "$(gx $D11 set_goal_type 9201 3120 "'penalty'")|$(gt)" = "ok|penalty:$((gt0 + 1)):$(pl 7 2)" ] || fail "set_goal_type: $(gt)"
[ "$(gx $D11 set_goal_type 9202 3120 "'header'")|$(gx $D11 set_goal_type 9203 3121 "'corner'")|$(tc $D11 "set_goal_type('$(cmd 9204)', '$S21', '$(cmd 3120)', 1, 'corner')")" = 'goal_invalid|goal_invalid|version_conflict' ] || fail "set_goal_type: refusals"
[ "$(as $D11 "select e->>'goal_type' from jsonb_array_elements(app.console_match('$W1')->'events') e where e->>'id' = '$(cmd 3120)'")" = penalty ] || fail "console_match: goal_type"
[ "$(gx $D11 set_goal_type 9205 3120 null)|$(gt)" = "ok|none:$((gt0 + 2)):$(pl 7 2)" ] || fail "set_goal_type: clear"
q "update app.match_event set version = $gt0 where id='$(cmd 3120)'" >/dev/null
# Edit: the scorer and the minute; the version goes up; an assist equal to the new scorer is cleared.
[ "$(gx $D11 edit_event 3136 3120 "'$(pl 7 3)', false, 26")|$(gver 3120)|$(q "select minute||':'||player_id from app.match_event where id='$(cmd 3120)'")|$(q "select assist_id from app.match_event where id='$(cmd 3120)'")" = "ok|3|26:$(pl 7 3)|$(pl 7 2)" ] || fail "edit_event"
[ "$(gx $D11 edit_event 3137 3120 "'$(pl 7 2)', false")|$(q "select coalesce(assist_id::text, 'none')||':'||minute from app.match_event where id='$(cmd 3120)'")|$(gx $D11 edit_event 3138 3120 "'$(pl 8 1)', false")" = 'ok|none:26|player_invalid' ] || fail "edit_event: assist or Squad"
[ "$(tc $D11 "edit_event('$(cmd 3139)', '$S21', '$(cmd 3120)', 1, null, false, 5)")|$(gscore $W1)" = 'version_conflict|2-1' ] || fail "edit_event: a stale version"
# Editing a goal into an own goal clears its assist.
[ "$(gx $D11 add_assist 3144 3120 "'$(pl 7 1)'")|$(gx $D11 edit_event 3145 3120 "null, true")|$(q "select own_goal||':'||coalesce(assist_id::text, 'none') from app.match_event where id='$(cmd 3120)'")" = 'ok|ok|true:none' ] || fail "edit_event: an own goal kept its assist"
# Delete: a soft delete; the score follows; the row stays; a second delete finds nothing.
[ "$(gx $D11 delete_event 3140 3122)|$(gscore $W1)|$(gcount $W1)|$(q "select count(*) from app.match_event where id='$(cmd 3122)' and deleted_at is not null")" = 'ok|1-1|3|1' ] || fail "delete_event"
[ "$(gx $D11 delete_event 3141 3122)|$(gx $D11 edit_event 3142 3122 "null, false, 4")|$(gx $D11 add_assist 3143 3122 null)" = 'event_missing|event_missing|event_missing' ] || fail "delete_event: a deleted goal"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 3140)' and table_name = 'match_event' and op = 'update'")" = 1 ] || fail "delete_event: not logged"
# The console: goals newest first without the deleted one, the Match version, minutes in the rules.
[ "$(as $D11 "select jsonb_array_length(j->'events')||'|'||(j->'score'->>'home')||'-'||(j->'score'->>'away')||'|'||(j->'rules'->>'period_minutes') from (select app.console_match('$W1') j) x")" = '3|1-1|20' ] || fail "console_match: goals"
[ "$(as $D11 "select (j->'events'->0->>'kind')||'|'||(j->'events'->0->>'team_id') from (select app.console_match('$W1') j) x")" = "goal|$X8" ] || fail "console_match: goal fields"
# The score trigger on its own: a goal row written directly moves hg and ag but not the version.
q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id) values ('$(cmd 3150)', '$T15', '$S21', '$W1', 'goal', 1, 1, now(), '$X8')" >/dev/null
[ "$(gscore $W1)|$(mver $W1)" = "1-2|$(mver $W1)" ] || fail "score trigger: insert"
q "update app.match_event set deleted_at = now() where id='$(cmd 3150)'" >/dev/null
[ "$(gscore $W1)" = 1-1 ] || fail "score trigger: delete"
[ "$(q "select (select count(*) from app.match_score('$W1'))::text || (select hg::text||ag::text from app.match_score('$W1'))")" = '111' ] || fail "match_score"
# Swapped sides: the line-up has X8 at home, the Match's own sides stay (home_team_id X7); the console shows the score in line-up order.
[ "$(gl $D11 3160 $W2 $X8 $(pl 8 1))|$(gscore $W2)" = 'ok|0-1' ] || fail "swapped sides: hg and ag follow the Match's own sides"
[ "$(as $D11 "select (j->'score'->>'home')||'-'||(j->'score'->>'away')||'|'||(j->'teams'->0->>'team_id') from (select app.console_match('$W2') j) x")" = "1-0|$X8" ] || fail "swapped sides: console order"
# End the match after 1-0 on its own sides: finished with hg and ag from the goals; then every goal command is match_not_live.
[ "$(gck $D11 end_match 3161 $W2)|$(q "select status||':'||hg||'-'||ag from app.match where id='$W2'")" = 'ok|finished:0-1' ] || fail "end_match: derived score"
[ "$(gl $D11 3162 $W2 $X7 null)|$(gx $D11 delete_event 3163 3160)|$(gx $D11 edit_event 3164 3160 "null, false, 4")|$(gx $D11 add_assist 3165 3160 null)" = 'match_not_live|match_not_live|match_not_live|match_not_live' ] \
  || fail "goals: a finished Match"
# Reads and writes: Organisers read the events of their Tournament only; nobody writes directly.
[ "$(as $A "select count(*) from app.match_event where match_id in ('$W1', '$W2')")|$(as $B "select count(*) from app.match_event")|$(as $D11 "select count(*) from app.match_event")|$(as $G1 "select count(*) from app.match_event")" = '8|0|0|0' ] || fail "leak: goal rows read"
for stmt in "update app.match_event set deleted_at = now()" "update app.match_event set team_id = null" "delete from app.match_event" "update app.match set hg = 9, ag = 9"; do
  for who in $D11 $A; do
    out=$(as $who "$stmt" 2>&1 || true)
    [[ $out == *"permission denied"* ]] || fail "$who wrote directly: $stmt: $out"
  done
done
[ "$(gscore $W1)|$(gscore $W2)" = '1-1|0-1' ] || fail "goals: scores"
# A finished Season: refused.
q "update app.scorer_device set status = 'revoked', revoked_at = now() - interval '2 hours' where user_id = '$D11'" >/dev/null
[ "$(gl $D11 3170 $W1 $X7 null)|$(cm $D11 $W1)" = 'not_authorized|none' ] || fail "goals: a revoked phone still works"
# A goal entered on the phone before the revoke, replayed inside the grace window, is accepted.
ts=$(q "select (now() - interval '3 hours')::text")
[ "$(as $D11 "set local request.headers to '{\"x-entered-at\":\"$ts\"}'; select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.record_goal('$(cmd 3172)', '$S21', '$W1', '$X7', null, false, 1, 5, '$ts'::timestamptz) r")|$(gcount $W1)" = 'ok|5' ] || fail "goals: a goal entered before the revoke"
q "update app.season set status = 'finished' where id='$S21'" >/dev/null
[ "$(gl $A 3171 $W1 $X7 null)" = season_finished ] || fail "goals: a finished Season"

# --- Cards, fouls, subs, timeouts and missed penalties (Story 4.5). S22 of T15 (futsal settings: foul_warning 5, one timeout, rolling subs, 2-minute power
# play): X9 v X10 in EM1 (live, line-ups: starters 1 2, bench 3 4) and EM3 (scheduled). S23 (limited: 2 substitutions, no fouls or timeouts): X11 v X12 in EM2.
# D13 is an approved phone of S22, D14 is pending, D15 is an approved phone of S23; D7 (S17), D9 (S20, revoked), G1 and Organiser B stay outside.
S22=21111111-0000-4000-8000-0000000000f4 S23=21111111-0000-4000-8000-0000000000f5
X9=43111111-0000-4000-8000-000000000009 X10=43111111-0000-4000-8000-000000000010 X11=44111111-0000-4000-8000-000000000011 X12=44111111-0000-4000-8000-000000000012
EM1=53111111-0000-4000-8000-0000000000c1 EM2=53111111-0000-4000-8000-0000000000c2 EM3=53111111-0000-4000-8000-0000000000c3
D13=f4111111-0000-4000-8000-00000000000d D14=f4111111-0000-4000-8000-00000000000e D15=f5111111-0000-4000-8000-00000000000f
q "insert into auth.users (id, is_anonymous) values ('$D13', true), ('$D14', true), ('$D15', true)" >/dev/null
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, substitutions, foul_warning, timeouts_per_period, power_play_minutes)
   values ('$S22', '$T15', 5, 'started', 2, 2, 2, 20, 'rolling', 5, 1, 2)" >/dev/null
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, substitutions, max_substitutions)
   values ('$S23', '$T15', 6, 'started', 2, 2, 2, 45, 'limited', 2)" >/dev/null
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$X9', '$T15', '$S22', 'Nine FC', 'NIN', '#ff0000', 'approved'), ('$X10', '$T15', '$S22', 'Ten FC', 'TEN', '#0000ff', 'approved'),
  ('$X11', '$T15', '$S23', 'Eleven FC', 'ELE', '#ff0000', 'approved'), ('$X12', '$T15', '$S23', 'Twelve FC', 'TWE', '#0000ff', 'approved')" >/dev/null
for t in 9 10 11 12; do for n in 1 2 3 4; do
  q "insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl $t $n)', '$T15', 'Player $t-$n', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$(eval echo \$X$t)', '$(pl $t $n)', $n)" >/dev/null
done; done
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values
  ('$EM1', '$T15', '$S22', 'group', 'Group A', 1, '$X9', '$X10', 'scheduled'), ('$EM3', '$T15', '$S22', 'group', 'Group A', 2, '$X9', '$X10', 'scheduled'),
  ('$EM2', '$T15', '$S23', 'group', 'Group A', 1, '$X11', '$X12', 'scheduled')" >/dev/null
q "insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values
  ('$T15', '$S22', '$D13', 'Event phone', 'approved', repeat('0', 64), now() + interval '1 hour'),
  ('$T15', '$S22', '$D14', 'Waiting phone', 'pending', repeat('0', 64), now() + interval '1 hour'),
  ('$T15', '$S23', '$D15', 'Limited phone', 'approved', repeat('0', 64), now() + interval '1 hour')" >/dev/null
nq() { [ "$1" = null ] && echo null || echo "'$1'"; }
# ev <user> <n> <season> <match> <kind> <team> <player|null> <on|null> <card|null> [period] [minute] [clock_ms]: record_event, period 1 minute 3 by default.
ev() { tc "$1" "record_event('$(cmd "$2")', '$3', '$4', '$5', '$6', $(nq $7), $(nq $8), $(nq $9), ${10:-1}, ${11:-3}, ${12:-180000})"; }
evm() { as "$1" "select r->>'message' from app.record_event('$(cmd "$2")', '$3', '$4', '$5', '$6', $(nq $7), $(nq $8), $(nq $9), ${10:-1}, ${11:-3}, ${12:-180000}) r"; }
# ex <user> <command> <n> <event n> <season> [args]: edit_event, delete_event or add_assist on an event at its current version.
ex() { tc "$1" "$2('$(cmd "$3")', '$5', '$(cmd "$4")', $(gver "$4")${6:+, $6})"; }
ecount() { q "select count(*) from app.match_event where match_id='$1' and kind='$2' and deleted_at is null"; }
pitch() { q "select (select count(*) from unnest(app.on_pitch('$1', '$2')) p where p = any ('{$3}'::uuid[]))||'/'||cardinality(app.on_pitch('$1', '$2'))"; }
# Isolation: a pending phone, another Season's phone, a Registration link and another Tournament's Organiser run and read nothing.
for who in $D14 $D7 $D9 $G1 $B; do
  [ "$(ev $who 3200 $S22 $EM1 foul $X9 null null null)|$(ev $who 3201 $S22 $EM1 card $X9 $(pl 9 1) null red)" = 'not_authorized|not_authorized' ] || fail "leak: $who ran record_event"
  [ "$(cm $who $EM1)" = none ] || fail "leak: $who reads the events"
  for n in 3200 3201; do redo $n; done
done
# A phone of another Season (D15 of S23) cannot name S22's Match through its own Season either: the Match must belong to the Season.
[ "$(ev $D15 3202 $S23 $EM1 foul $X9 null null null)" = 'not_scoring_device' ] || [ "$(ev $D15 3202 $S23 $EM1 foul $X9 null null null)" = 'match_missing' ] || fail "leak: a phone of another Season recorded in this Match"
[ "$(ecount $EM1 foul)" = 0 ] || fail "events: a refused command wrote"
for f in "record_event('$(cmd 3203)', '$S22', '$EM1', 'foul', '$X9', null, null, null, 1, 3, 1000)" "on_pitch('$EM1', '$X9')" \
  "event_step('$D13', '$(cmd 3203)', '$S22', '$EM1', 'foul', '$X9', null, null, null, 1, 3, 1000, now())"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
for f in "on_pitch('$EM1', '$X9')" "event_step('$D13', '$(cmd 3203)', '$S22', '$EM1', 'foul', '$X9', null, null, null, 1, 3, 1000, now())"; do
  out=$(as $D13 "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "phone: can execute $f: $out"
done
# Not holder, not live.
[ "$(ev $D13 3204 $S22 $EM1 foul $X9 null null null)|$(ev $A 3205 $S22 $EM1 foul $X9 null null null)" = 'not_scoring_device|not_scoring_device' ] || fail "events: a phone that holds nothing recorded"
[ "$(tc $D13 "take_scoring('$(cmd 3206)', '$S22', '$EM1')")|$(tc $D13 "take_scoring('$(cmd 3207)', '$S22', '$EM3')")|$(tc $D15 "take_scoring('$(cmd 3208)', '$S23', '$EM2')")" = 'ok|ok|ok' ] || fail "events: take scoring"
[ "$(ev $D13 3209 $S22 $EM3 foul $X9 null null null)" = match_not_live ] || fail "events: a Match that is not live"
LA=$(lu 9 '1 2' '3 4' '#ff0000') LB=$(lu 10 '1 2' '3 4' '#0000ff') LC=$(lu 11 '1 2' '3 4' '#ff0000') LD=$(lu 12 '1 2' '3 4' '#0000ff')
[ "$(tc $D13 "confirm_lineups('$(cmd 3210)', '$S22', '$EM1', '$LA'::jsonb, '$LB'::jsonb)")|$(tc $D15 "confirm_lineups('$(cmd 3211)', '$S23', '$EM2', '$LC'::jsonb, '$LD'::jsonb)")" = 'ok|ok' ] \
  || fail "events: confirm line-ups"
[ "$(tc $D13 "start_clock('$(cmd 3212)', '$S22', '$EM1', $(mver $EM1))")|$(tc $D15 "start_clock('$(cmd 3213)', '$S23', '$EM2', $(mver $EM2))")" = 'ok|ok' ] || fail "events: put the Matches live"
M0=$(mver $EM1)
# A goal first: the score is 1-0 and no event of these kinds moves it or the Match version.
[ "$(tc $D13 "record_goal('$(cmd 3214)', '$S22', '$EM1', '$X9', '$(pl 9 1)', false, 1, 2)")|$(gscore $EM1)" = 'ok|1-0' ] || fail "events: the first goal"
# Card.
[ "$(ev $D13 3220 $S22 $EM1 card $X9 $(pl 9 1) null yellow 1 4 240000)|$(ev $D13 3221 $S22 $EM1 card $X10 $(pl 10 3) null red 1 5 300000)|$(gscore $EM1)|$(mver $EM1)" = "ok|ok|1-0|$M0" ] || fail "record_event: card, score or version"
[ "$(q "select kind||':'||card||':'||clock_ms||':'||minute||':'||period||':'||version||':'||coalesce(player_on_id::text, '-') from app.match_event where id='$(cmd 3221)'")" = 'card:red:300000:5:1:1:-' ] || fail "record_event: card row"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 3220)' and table_name = 'match_event' and op = 'insert'")" = 1 ] || fail "record_event: not logged"
[ "$(ev $D13 3220 $S22 $EM1 card $X9 $(pl 9 1) null yellow 1 4 240000)|$(ecount $EM1 card)" = 'ok|2' ] || fail "record_event: the same command twice"
[ "$(ev $D13 3222 $S22 $EM1 card $X9 $(pl 9 1) null blue)|$(ev $D13 3223 $S22 $EM1 card $X9 null null red)|$(ev $D13 3224 $S22 $EM1 card $X9 $(pl 10 1) null red)|$(ev $D13 3225 $S22 $EM1 card $X11 $(pl 9 1) null red)" \
  = 'event_invalid|player_invalid|player_invalid|team_invalid' ] || fail "record_event: invalid cards"
[ "$(ev $D13 3226 $S22 $EM1 card $X9 $(pl 9 1) null red 0)|$(ev $D13 3227 $S22 $EM1 card $X9 $(pl 9 1) null red 1 -1)|$(ev $D13 3228 $S22 $EM1 card $X9 $(pl 9 1) null red 1 3 -5)|$(ev $D13 3229 $S22 $EM1 bogus $X9 null null null)" \
  = 'event_invalid|event_invalid|event_invalid|event_invalid' ] || fail "record_event: invalid time or kind"
[ "$(ev $D13 3230 $S22 $EM1 card $X9 $(pl 9 1) $(pl 9 2) red)" = player_invalid ] || fail "record_event: a card with a player coming on"
# Foul: needs the Season's foul_warning; a limited Season without it refuses.
[ "$(ev $D13 3231 $S22 $EM1 foul $X9 null null null)|$(ev $D15 3232 $S23 $EM2 foul $X11 null null null)|$(ev $D15 3233 $S23 $EM2 timeout $X11 null null null)" = 'ok|event_not_allowed|event_not_allowed' ] \
  || fail "record_event: foul and timeout need the Season's settings"
[ "$(q "select kind||':'||coalesce(player_id::text, '-')||':'||coalesce(card, '-') from app.match_event where id='$(cmd 3231)'")" = 'foul:-:-' ] || fail "record_event: foul row"
# A period after the Match clock's own is refused; the clock is then moved on so the later periods can be tested.
[ "$(ev $D13 3299 $S22 $EM1 foul $X9 null null null 2)" = event_invalid ] || fail "record_event: a period the clock has not reached"
q "update app.match set clock = jsonb_set(clock, '{period}', '3') where id='$EM1'" >/dev/null
# Timeout: one per Team per regular period, none in extra time; the second is refused with the reason.
[ "$(ev $D13 3235 $S22 $EM1 timeout $X9 null null null)|$(evm $D13 3236 $S22 $EM1 timeout $X9 null null null)|$(ev $D13 3237 $S22 $EM1 timeout $X10 null null null)" = 'ok|NIN has used its timeout this half.|ok' ] \
  || fail "record_event: timeouts"
[ "$(ev $D13 3238 $S22 $EM1 timeout $X9 null null null)|$(ev $D13 3239 $S22 $EM1 timeout $X9 null null null 2 25 60000)|$(evm $D13 3240 $S22 $EM1 timeout $X9 null null null 3 45 60000)|$(ev $D13 3241 $S22 $EM1 timeout $X9 null null null 3 45 60000)" \
  = 'timeout_used|ok|No timeouts in extra time.|timeout_used' ] || fail "record_event: timeouts per period or in extra time"
[ "$(ex $D13 delete_event 3242 3235 $S22)|$(ev $D13 3243 $S22 $EM1 timeout $X9 null null null)" = 'ok|ok' ] || fail "record_event: a deleted timeout is free again"
# Sub: Player 9-1 off, 9-3 on; on the pitch is derived.
[ "$(pitch $EM1 $X9 "$(pl 9 1),$(pl 9 2)")" = '2/2' ] || fail "on_pitch: starters"
[ "$(ev $D13 3250 $S22 $EM1 sub $X9 $(pl 9 1) $(pl 9 3) null)|$(pitch $EM1 $X9 "$(pl 9 2),$(pl 9 3)")|$(pitch $EM1 $X9 "$(pl 9 1)")" = 'ok|2/2|0/2' ] || fail "record_event: sub or on_pitch"
[ "$(q "select player_id||':'||player_on_id from app.match_event where id='$(cmd 3250)'")" = "$(pl 9 1):$(pl 9 3)" ] || fail "record_event: sub row"
[ "$(ev $D13 3251 $S22 $EM1 sub $X9 $(pl 9 1) $(pl 9 4) null)|$(ev $D13 3252 $S22 $EM1 sub $X9 $(pl 9 2) $(pl 9 3) null)|$(ev $D13 3253 $S22 $EM1 sub $X9 $(pl 9 2) $(pl 10 4) null)|$(ev $D13 3254 $S22 $EM1 sub $X9 $(pl 9 2) null null)|$(ev $D13 3255 $S22 $EM1 sub $X9 $(pl 9 2) $(pl 9 2) null)" \
  = 'not_on_pitch|not_on_bench|player_invalid|player_invalid|not_on_bench' ] || fail "record_event: invalid subs"
# Rolling: a subbed-off Player may come back.
[ "$(ev $D13 3256 $S22 $EM1 sub $X9 $(pl 9 2) $(pl 9 1) null)|$(pitch $EM1 $X9 "$(pl 9 1),$(pl 9 3)")" = 'ok|2/2' ] || fail "record_event: a subbed-off Player coming back"
# Deleting the last sub puts 9-2 back on the pitch.
[ "$(ex $D13 delete_event 3257 3256 $S22)|$(pitch $EM1 $X9 "$(pl 9 2),$(pl 9 3)")" = 'ok|2/2' ] || fail "delete_event: a sub is re-derived"
[ "$(ecount $EM1 sub)" = 1 ] || fail "events: sub count"
# A sub a later sub depends on can't be deleted or edited to a Player who is already off; a red-carded Player can't come on.
[ "$(ev $D13 3258 $S22 $EM1 sub $X9 $(pl 9 3) $(pl 9 4) null)|$(ex $D13 delete_event 3300 3250 $S22)|$(ex $D13 edit_event 3301 3258 $S22 "'$(pl 9 1)', false")" = 'ok|not_on_pitch|not_on_pitch' ] || fail "delete_event or edit_event: a sub a later sub depends on"
[ "$(ex $D13 delete_event 3302 3258 $S22)|$(pitch $EM1 $X9 "$(pl 9 2),$(pl 9 3)")|$(ecount $EM1 sub)" = 'ok|2/2|1' ] || fail "delete_event: the last sub"
# Limited (2 substitutions, no coming back).
[ "$(ev $D15 3260 $S23 $EM2 sub $X11 $(pl 11 1) $(pl 11 3) null)|$(ev $D15 3261 $S23 $EM2 sub $X11 $(pl 11 2) $(pl 11 1) null)|$(ev $D15 3262 $S23 $EM2 sub $X11 $(pl 11 2) $(pl 11 4) null)" = 'ok|not_on_bench|ok' ] \
  || fail "record_event: limited subs"
[ "$(evm $D15 3263 $S23 $EM2 sub $X11 $(pl 11 3) $(pl 11 1) null)|$(ev $D15 3264 $S23 $EM2 sub $X12 $(pl 12 1) $(pl 12 3) null)" = 'ELE has used all 2 substitutions.|ok' ] || fail "record_event: subs_used"
[ "$(ev $D15 3265 $S23 $EM2 sub $X11 $(pl 11 3) $(pl 11 1) null)" = subs_used ] || fail "record_event: subs_used code"
# Missed penalty: logged, no score change.
[ "$(ev $D13 3270 $S22 $EM1 missed_penalty $X10 $(pl 10 1) null null 1 8 480000)|$(ev $D13 3271 $S22 $EM1 missed_penalty $X10 null null null)|$(gscore $EM1)" = 'ok|player_invalid|1-0' ] || fail "record_event: missed penalty"
[ "$(ev $D13 3303 $S22 $EM1 sub $X10 $(pl 10 1) $(pl 10 3) null)|$(ev $D13 3304 $S22 $EM1 card $X10 $(pl 10 2) null red)|$(pitch $EM1 $X10 "$(pl 10 1)")" = 'not_on_bench|ok|1/1' ] || fail "record_event: a red-carded Player"
[ "$(ex $D13 delete_event 3305 3304 $S22)|$(pitch $EM1 $X10 "$(pl 10 1),$(pl 10 2)")" = 'ok|2/2' ] || fail "delete_event: a red card is re-derived"
# Edit: another Player (a Squad member), a stale version, the minute only for a foul, no assist.
[ "$(ex $D13 edit_event 3280 3221 $S22 "'$(pl 10 4)', false, 6")|$(gver 3221)|$(q "select player_id||':'||minute||':'||card from app.match_event where id='$(cmd 3221)'")" = "ok|2|$(pl 10 4):6:red" ] || fail "edit_event: a card"
[ "$(ex $D13 edit_event 3281 3221 $S22 "'$(pl 9 1)', false")|$(ex $D13 edit_event 3282 3221 $S22 "null, false")|$(tc $D13 "edit_event('$(cmd 3283)', '$S22', '$(cmd 3221)', 1, '$(pl 10 1)', false, 6)")" = 'player_invalid|player_invalid|version_conflict' ] \
  || fail "edit_event: invalid or stale"
[ "$(ex $D13 edit_event 3284 3231 $S22 "'$(pl 9 1)', false, 9")|$(q "select coalesce(player_id::text, '-')||':'||minute from app.match_event where id='$(cmd 3231)'")" = 'ok|-:9' ] || fail "edit_event: a foul takes the minute only"
[ "$(ex $D13 edit_event 3285 3250 $S22 "'$(pl 9 3)', false, 7")|$(ex $D13 add_assist 3286 3220 $S22 "'$(pl 9 2)'")|$(ex $D13 edit_event 3287 3250 $S22 "'$(pl 9 2)', false, 7")" = 'player_invalid|event_not_allowed|ok' ] || fail "edit_event: a sub, an assist on a card"
[ "$(ex $D13 delete_event 3288 3220 $S22)|$(ecount $EM1 card)|$(ex $D13 delete_event 3289 3220 $S22)|$(ex $D13 edit_event 3290 3220 $S22 "'$(pl 9 1)', false")" = 'ok|1|event_missing|event_missing' ] || fail "delete_event: a card"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 3288)' and table_name = 'match_event' and op = 'update'")|$(gscore $EM1)" = '1|1-0' ] || fail "delete_event: not logged or score moved"
# Isolation again, now that events exist: the same phones cannot edit or delete them.
for who in $D14 $D7 $D9 $G1 $B; do
  [ "$(tc $who "edit_event('$(cmd 3291)', '$S22', '$(cmd 3221)', $(gver 3221), null, false, 9)")|$(tc $who "delete_event('$(cmd 3292)', '$S22', '$(cmd 3221)', $(gver 3221))")" = 'not_authorized|not_authorized' ] || fail "leak: $who changed an event"
  redo 3291; redo 3292
done
[ "$(q "select version||':'||coalesce(deleted_at::text, 'live') from app.match_event where id='$(cmd 3221)'")" = '2:live' ] || fail "leak: an event changed"
# The console: the Season's settings and the event fields; deleted events are skipped.
[ "$(as $D13 "select (j->'rules'->>'foul_warning')||'|'||(j->'rules'->>'timeouts_per_period')||'|'||(j->'rules'->>'substitutions')||'|'||(j->'rules'->>'power_play_minutes') from (select app.console_match('$EM1') j) x")" = '5|1|rolling|2' ] || fail "console_match: settings"
[ "$(as $D15 "select (j->'rules'->>'substitutions')||'|'||(j->'rules'->>'max_substitutions')||'|'||coalesce(j->'rules'->>'foul_warning', '-') from (select app.console_match('$EM2') j) x")" = 'limited|2|-' ] || fail "console_match: limited settings"
[ "$(as $D13 "select (e->>'card')||'|'||(e->>'clock_ms')||'|'||(e->>'player_id') from (select jsonb_array_elements(app.console_match('$EM1')->'events') e) x where e->>'id' = '$(cmd 3221)'")" = "red|300000|$(pl 10 4)" ] || fail "console_match: card fields"
[ "$(as $D13 "select (e->>'player_on_id') from (select jsonb_array_elements(app.console_match('$EM1')->'events') e) x where e->>'id' = '$(cmd 3250)'")" = "$(pl 9 3)" ] || fail "console_match: sub fields"
[ "$(as $D13 "select count(*) from (select jsonb_array_elements(app.console_match('$EM1')->'events') e) x where e->>'id' = '$(cmd 3220)'")" = 0 ] || fail "console_match: a deleted event"
# Reads and writes: nobody writes directly.
for stmt in "update app.match_event set card = 'red'" "update app.match_event set deleted_at = now()" "delete from app.match_event" "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at) select gen_random_uuid(), tournament_id, season_id, id, 'foul', 1, 1, now() from app.match"; do
  for who in $D13 $A; do
    out=$(as $who "$stmt" 2>&1 || true)
    [[ $out == *"permission denied"* ]] || fail "$who wrote directly: $stmt: $out"
  done
done
# A finished Match refuses every event command; a revoked phone is refused; a finished Season too.
[ "$(tc $D13 "end_match('$(cmd 3293)', '$S22', '$EM1', $(mver $EM1))")|$(q "select status||':'||hg||'-'||ag from app.match where id='$EM1'")" = 'ok|finished:1-0' ] || fail "events: end the Match"
[ "$(ev $D13 3294 $S22 $EM1 foul $X9 null null null)|$(ex $D13 delete_event 3295 3221 $S22)|$(ex $D13 edit_event 3296 3221 $S22 "'$(pl 10 1)', false")" = 'match_not_live|match_not_live|match_not_live' ] || fail "events: a finished Match"
q "update app.scorer_device set status = 'revoked', revoked_at = now() - interval '2 hours' where user_id = '$D15'" >/dev/null
[ "$(ev $D15 3297 $S23 $EM2 foul $X11 null null null)|$(cm $D15 $EM2)" = 'not_authorized|none' ] || fail "events: a revoked phone still works"
q "update app.season set status = 'finished' where id='$S22'" >/dev/null
[ "$(ev $A 3298 $S22 $EM1 foul $X9 null null null)" = season_finished ] || fail "events: a finished Season"

# --- End the match, typed results and corrections (Story 4.6). S24 of T15 (groups and knockout, 2 starters, 2 on the bench): X13 v X14 (GM group, SF1
# knockout), X15 v X16 (SF2), the Final (Winner SF1 v Winner SF2), TY (group X13 v X15, typed), KO3 (knockout X13 v X16, typed) and FX (sides unknown).
# D16 is an approved phone of S24, D17 is pending; D7 (S17), G1 and Organiser B stay outside; A organises T15.
S24=21111111-0000-4000-8000-0000000000f6
X13=45111111-0000-4000-8000-000000000013 X14=45111111-0000-4000-8000-000000000014 X15=46111111-0000-4000-8000-000000000015 X16=46111111-0000-4000-8000-000000000016
RGM=54111111-0000-4000-8000-0000000000c1 RS1=54111111-0000-4000-8000-0000000000c2 RS2=54111111-0000-4000-8000-0000000000c3 RFN=54111111-0000-4000-8000-0000000000c4
RTY=54111111-0000-4000-8000-0000000000c5 RK3=54111111-0000-4000-8000-0000000000c6 RFX=54111111-0000-4000-8000-0000000000c7
D16=f6111111-0000-4000-8000-000000000016 D17=f6111111-0000-4000-8000-000000000017
q "insert into auth.users (id, is_anonymous) values ('$D16', true), ('$D17', true)" >/dev/null
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time) values ('$S24', '$T15', 7, 'started', 2, 2, 2, 20, false)" >/dev/null
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$X13', '$T15', '$S24', 'Thirteen FC', 'TRT', '#ff0000', 'approved'), ('$X14', '$T15', '$S24', 'Fourteen FC', 'FRT', '#0000ff', 'approved'),
  ('$X15', '$T15', '$S24', 'Fifteen FC', 'FFT', '#00ff00', 'approved'), ('$X16', '$T15', '$S24', 'Sixteen FC', 'SXT', '#ffff00', 'approved')" >/dev/null
for t in 13 14 15 16; do for n in 1 2 3 4; do
  q "insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl $t $n)', '$T15', 'Player $t-$n', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$(eval echo \$X$t)', '$(pl $t $n)', $n)" >/dev/null
done; done
q "insert into app.match (id, tournament_id, season_id, stage, round, label, ord, home_team_id, away_team_id, status) values
  ('$RGM', '$T15', '$S24', 'group', 'Group A', null, 1, '$X13', '$X14', 'scheduled'), ('$RS1', '$T15', '$S24', 'knockout', 'SF', 'SF1', 2, '$X13', '$X14', 'scheduled'),
  ('$RS2', '$T15', '$S24', 'knockout', 'SF', 'SF2', 3, '$X15', '$X16', 'scheduled'), ('$RTY', '$T15', '$S24', 'group', 'Group A', null, 5, '$X13', '$X15', 'scheduled'),
  ('$RK3', '$T15', '$S24', 'knockout', 'QF', 'KO3', 6, '$X13', '$X16', 'scheduled');
  insert into app.match (id, tournament_id, season_id, stage, round, label, ord, home_src, away_src, status) values
  ('$RFN', '$T15', '$S24', 'knockout', 'Final', 'Final', 4, 'Winner SF1', 'Winner SF2', 'scheduled'),
  ('$RFX', '$T15', '$S24', 'knockout', 'Final', 'FX', 7, 'Winner ZZ', 'Winner YY', 'scheduled')" >/dev/null
q "insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values
  ('$T15', '$S24', '$D16', 'Result phone', 'approved', repeat('0', 64), now() + interval '1 hour'),
  ('$T15', '$S24', '$D17', 'Waiting phone', 'pending', repeat('0', 64), now() + interval '1 hour')" >/dev/null
# g24 <user> <n> <match> <team> <player|null> [minute]: record_goal in period 1. e24 <user> <n> <match> [pens and Awards args]: end_match at the Match's version.
g24() { tc "$1" "record_goal('$(cmd "$2")', '$S24', '$3', '$4', $(nq $5), false, 1, ${6:-3})"; }
e24() { tc "$1" "end_match('$(cmd "$2")', '$S24', '$3', $(mver "$3"), now(), ${4:-null, null, null, null})"; }
r24() { tc "$1" "type_result('$(cmd "$2")', '$S24', '$3', $(mver "$3"), $4)"; }
a24() { tc "$1" "set_awards('$(cmd "$2")', '$S24', '$3', $(mver "$3"), $4)"; }
rs() { q "select status||':'||coalesce(hg::text, '-')||'-'||coalesce(ag::text, '-')||':'||coalesce(home_pens::text||'-'||away_pens::text, '-')||':'||coalesce(mom_player_id::text, '-')||':'||coalesce(fair_player_id::text, '-') from app.match where id='$1'"; }
tg() { q "select count(*) from app.match_event where match_id='$1' and team_id='$2' and kind='goal' and deleted_at is null"; }
fn() { as $A "select coalesce(h.code, r.home_src, '-')||'v'||coalesce(a.code, r.away_src, '-') from app.match_sides('$S24') r left join app.team h on h.id = r.home_team_id
  left join app.team a on a.id = r.away_team_id where r.match_id = '$RFN'"; }
# Isolation: a pending phone, an approved phone, another Season's phone, a Registration link and another Tournament's Organiser change no result.
for who in $D17 $D16 $D7 $G1 $B; do
  [ "$(r24 $who 3300 $RTY '3, 1')|$(a24 $who 3301 $RGM 'null, null')" = 'not_authorized|not_authorized' ] || fail "leak: $who ran type_result or set_awards"
  redo 3300; redo 3301
done
[ "$(rs $RTY)|$(tg $RTY $X13)" = 'scheduled:---:-:-:-|0' ] || fail "result: a refused command wrote"
for f in "type_result('$(cmd 3302)', '$S24', '$RTY', 1, 3, 1)" "set_awards('$(cmd 3302)', '$S24', '$RGM', 1, null, null)" "end_match('$(cmd 3302)', '$S24', '$RGM', 1, now(), null, null, null, null)" \
  "result_check('knockout', 1, 1, null, null)" "goal_step('$D16', 'record', '$(cmd 3302)', '$S24', '$RGM', null, null, '$X13', null, false, 1, 3, now())"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "anon: can execute $f: $out"
done
out=$(as $D16 "select app.result_check('knockout', 1, 1, null, null)" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "phone: can execute result_check: $out"
# Put GM, SF1 and SF2 live with goals: GM 2-1, SF1 1-1, SF2 2-1.
[ "$(tc $D16 "take_scoring('$(cmd 3303)', '$S24', '$RGM')")|$(tc $D16 "take_scoring('$(cmd 3304)', '$S24', '$RS1')")|$(tc $D16 "take_scoring('$(cmd 3305)', '$S24', '$RS2')")" = 'ok|ok|ok' ] || fail "result: take scoring"
LA=$(lu 13 '1 2' '3 4' '#ff0000') LB=$(lu 14 '1 2' '3 4' '#0000ff') LC=$(lu 15 '1 2' '3 4' '#00ff00') LD=$(lu 16 '1 2' '3 4' '#ffff00')
[ "$(tc $D16 "confirm_lineups('$(cmd 3306)', '$S24', '$RGM', '$LA'::jsonb, '$LB'::jsonb)")|$(tc $D16 "confirm_lineups('$(cmd 3307)', '$S24', '$RS1', '$LA'::jsonb, '$LB'::jsonb)")|$(tc $D16 "confirm_lineups('$(cmd 3308)', '$S24', '$RS2', '$LC'::jsonb, '$LD'::jsonb)")" = 'ok|ok|ok' ] || fail "result: line-ups"
[ "$(tc $D16 "start_clock('$(cmd 3309)', '$S24', '$RGM', $(mver $RGM))")|$(tc $D16 "start_clock('$(cmd 3310)', '$S24', '$RS1', $(mver $RS1))")|$(tc $D16 "start_clock('$(cmd 3311)', '$S24', '$RS2', $(mver $RS2))")" = 'ok|ok|ok' ] || fail "result: start"
[ "$(g24 $D16 3320 $RGM $X13 $(pl 13 1))|$(g24 $D16 3321 $RGM $X13 $(pl 13 2))|$(g24 $D16 3322 $RGM $X14 $(pl 14 1))|$(g24 $D16 3323 $RS1 $X13 $(pl 13 1))|$(g24 $D16 3324 $RS1 $X14 null)|$(g24 $D16 3325 $RS2 $X15 null)|$(g24 $D16 3326 $RS2 $X15 null)|$(g24 $D16 3327 $RS2 $X16 null)" \
  = 'ok|ok|ok|ok|ok|ok|ok|ok' ] || fail "result: goals"
# Finish: not the holder; a shootout for a group Match; an Award from outside the line-ups; none of them changes the Match.
[ "$(e24 $A 3330 $RGM)|$(e24 $D16 3331 $RGM '5, 3, null, null')|$(e24 $D16 3332 $RGM "null, null, '$(pl 15 1)', null")|$(e24 $D16 3333 $RGM "null, null, null, '$(pl 99 1)'")" \
  = 'not_scoring_device|event_invalid|player_invalid|player_invalid' ] || fail "end_match: refused rows"
[ "$(q "select status from app.match where id='$RGM'")|$(mver $RGM)" = "live|$(mver $RGM)" ] && [ "$(rs $RGM)" = "live:2-1:-:-:-" ] || fail "end_match: a refused Finish wrote $(rs $RGM)"
# Group Match: finished 2-1 with both Awards (the bench Player counts).
[ "$(e24 $D16 3334 $RGM "null, null, '$(pl 13 1)', '$(pl 14 3)'")|$(rs $RGM)" = "ok|finished:2-1:-:$(pl 13 1):$(pl 14 3)" ] || fail "end_match: group Match: $(rs $RGM)"
[ "$(e24 $D16 3335 $RGM)" = match_finished ] || fail "end_match: finished twice"
# Knockout level 1-1: the shootout is needed, needs a winner, and adds no goals; the winner fills the Final's slot.
[ "$(fn)" = 'Winner SF1vWinner SF2' ] || fail "knockout: the Final before: $(fn)"
[ "$(e24 $D16 3336 $RS1)|$(e24 $D16 3337 $RS1 '4, 4, null, null')|$(e24 $D16 3338 $RS1 '5, null, null, null')|$(rs $RS1)" = 'shootout_needed|shootout_tied|event_invalid|live:1-1:-:-:-' ] || fail "end_match: shootout rows $(rs $RS1)"
[ "$(e24 $D16 3339 $RS1 '5, 3, null, null')|$(rs $RS1)|$(tg $RS1 $X13)|$(tg $RS1 $X14)|$(fn)" = 'ok|finished:1-1:5-3:-:-|1|1|TRTvWinner SF2' ] || fail "end_match: shootout: $(rs $RS1) $(fn)"
# Knockout 2-1: a shootout sent anyway is refused; no Awards is fine; the other slot fills.
[ "$(e24 $D16 3340 $RS2 '3, 1, null, null')|$(e24 $D16 3341 $RS2)|$(rs $RS2)|$(fn)" = 'event_invalid|ok|finished:2-1:-:-:-|TRTvFFT' ] || fail "end_match: knockout without a shootout: $(rs $RS2) $(fn)"
# A level knockout Match with extra time on is not ended before extra time is played; with it off, it can be.
RK4=54111111-0000-4000-8000-0000000000c8 RK5=54111111-0000-4000-8000-0000000000c9
q "update app.season set extra_time = true, extra_time_periods = 2 where id='$S24';
   insert into app.match (id, tournament_id, season_id, stage, round, label, ord, home_team_id, away_team_id, status) values
   ('$RK4', '$T15', '$S24', 'knockout', 'QF', 'KO4', 8, '$X14', '$X16', 'scheduled'), ('$RK5', '$T15', '$S24', 'knockout', 'QF', 'KO5', 9, '$X13', '$X14', 'scheduled')" >/dev/null
[ "$(tc $D16 "take_scoring('$(cmd 3400)', '$S24', '$RK4')")|$(tc $D16 "take_scoring('$(cmd 3401)', '$S24', '$RK5')")|$(tc $D16 "confirm_lineups('$(cmd 3402)', '$S24', '$RK4', '$LB'::jsonb, '$LD'::jsonb)")|$(tc $D16 "confirm_lineups('$(cmd 3403)', '$S24', '$RK5', '$LB'::jsonb, '$LA'::jsonb)")" = 'ok|ok|ok|ok' ] || fail "result: extra time fixtures"
[ "$(tc $D16 "start_clock('$(cmd 3404)', '$S24', '$RK4', $(mver $RK4))")|$(tc $D16 "start_clock('$(cmd 3405)', '$S24', '$RK5', $(mver $RK5))")|$(g24 $D16 3406 $RK4 $X14 null)|$(g24 $D16 3407 $RK4 $X16 null)" = 'ok|ok|ok|ok' ] || fail "result: start the extra time Matches"
[ "$(e24 $D16 3408 $RK4 '5, 3, null, null')|$(rs $RK4)" = 'extra_time_needed|live:1-1:-:-:-' ] || fail "end_match: level knockout before extra time: $(rs $RK4)"
q "update app.season set extra_time = false where id='$S24'" >/dev/null
# Swapped line-up sides: RK5 is X13 v X14 but the line-up has X14 at home; the shootout is sent in the line-up's order and stored in the Match's own sides.
[ "$(g24 $D16 3409 $RK5 $X13 null)|$(g24 $D16 3410 $RK5 $X14 null)|$(r24 $A 3411 $RK5 '1, 1, 5, 3')" = 'ok|ok|match_live' ] || fail "result: type_result on a live Match"
[ "$(e24 $D16 3412 $RK5 '5, 3, null, null')|$(rs $RK5)|$(as $D16 "select (j->'match'->>'home_pens')||'|'||(j->'match'->>'away_pens') from (select app.console_match('$RK5') j) x")" = 'ok|finished:1-1:3-5:-:-|5|3' ] || fail "end_match: swapped sides: $(rs $RK5)"
# The console: the shootout and the Awards, for the phone and the Organiser.
[ "$(as $D16 "select (j->'match'->>'home_pens')||'|'||(j->'match'->>'away_pens') from (select app.console_match('$RS1') j) x")|$(as $A "select (j->'match'->>'mom_player_id')||'|'||(j->'match'->>'fair_player_id') from (select app.console_match('$RGM') j) x")" \
  = "5|3|$(pl 13 1)|$(pl 14 3)" ] || fail "console_match: shootout or Awards"
# Typed results (Organiser only). A shootout on a group Match, a knockout Match level without one, with a tie, and unknown sides.
[ "$(r24 $A 3350 $RTY '2, 1, 3, 1')|$(r24 $A 3351 $RK3 '2, 2')|$(r24 $A 3352 $RK3 '2, 2, 3, 3')|$(r24 $A 3353 $RFX '1, 0')|$(r24 $A 3354 $RTY '-1, 0')|$(r24 $A 3355 $RTY "100, 0")" \
  = 'event_invalid|shootout_needed|shootout_tied|team_invalid|event_invalid|event_invalid' ] || fail "type_result: refused rows"
[ "$(rs $RTY)|$(tg $RTY $X13)|$(rs $RK3)|$(rs $RFX)" = 'scheduled:---:-:-:-|0|scheduled:---:-:-:-|scheduled:---:-:-:-' ] || fail "type_result: a refused row wrote"
[ "$(r24 $A 3360 $RTY '3, 1')|$(rs $RTY)|$(tg $RTY $X13)|$(tg $RTY $X15)" = 'ok|finished:3-1:-:-:-|3|1' ] || fail "type_result: 3-1 $(rs $RTY)"
[ "$(q "select count(*) from app.match_event where match_id='$RTY' and kind='goal' and player_id is null and minute = 0 and deleted_at is null")|$(q "select count(*) from app.activity_log where command_id='$(cmd 3360)' and table_name = 'match_event' and op = 'insert'")" = '4|4' ] || fail "type_result: unknown-scorer goals or not logged"
[ "$(r24 $A 3361 $RK3 '2, 2, 4, 2')|$(rs $RK3)" = 'ok|finished:2-2:4-2:-:-' ] || fail "type_result: knockout shootout $(rs $RK3)"
# Name later: an unknown-scorer goal gets a Player; the score stays.
UG=$(q "select id from app.match_event where match_id='$RTY' and team_id='$X13' and kind='goal' order by created_at limit 1")
[ "$(tc $A "edit_event('$(cmd 3362)', '$S24', '$UG', 1, '$(pl 13 1)', false)")|$(rs $RTY)" = 'ok|finished:3-1:-:-:-' ] || fail "edit_event: name a typed goal later"
# Typed down: the unknown goals go (newest first), the named one stays; fewer than the named goals is refused with the Team named.
[ "$(r24 $A 3363 $RTY '1, 1')|$(rs $RTY)|$(tg $RTY $X13)|$(q "select player_id from app.match_event where match_id='$RTY' and team_id='$X13' and kind='goal' and deleted_at is null")" = "ok|finished:1-1:-:-:-|1|$(pl 13 1)" ] || fail "type_result: typed down $(rs $RTY)"
[ "$(as $A "select r->>'message' from app.type_result('$(cmd 3364)', '$S24', '$RTY', $(mver $RTY), 0, 1) r")|$(rs $RTY)" = 'TRT already has 1 named goal.|finished:1-1:-:-:-' ] || fail "type_result: named goals exceed"
[ "$(tc $A "type_result('$(cmd 3365)', '$S24', '$RTY', 1, 2, 2)")" = version_conflict ] || fail "type_result: a stale version"
# Corrections of a finished Match (GM 2-1, Man of the Match TR1): the Organiser deletes and records goals, a Scorer phone may not.
GD=$(cmd 3322)
[ "$(tc $D16 "delete_event('$(cmd 3370)', '$S24', '$GD', $(gver 3322))")|$(g24 $D16 3371 $RGM $X14 null)|$(tc $D16 "edit_event('$(cmd 3372)', '$S24', '$GD', $(gver 3322), null, false, 9)")|$(rs $RGM)" \
  = "match_not_live|match_not_live|match_not_live|finished:2-1:-:$(pl 13 1):$(pl 14 3)" ] || fail "corrections: a Scorer phone changed a finished Match"
[ "$(tc $A "delete_event('$(cmd 3373)', '$S24', '$GD', $(gver 3322))")|$(rs $RGM)" = "ok|finished:2-0:-:$(pl 13 1):$(pl 14 3)" ] || fail "corrections: delete a goal $(rs $RGM)"
[ "$(g24 $A 3374 $RGM $X14 $(pl 14 2) 30)|$(rs $RGM)" = "ok|finished:2-1:-:$(pl 13 1):$(pl 14 3)" ] || fail "corrections: record a goal $(rs $RGM)"
# Awards edit: logged, a stale version is a conflict, a Player outside the line-ups or an unfinished Match is refused.
V=$(mver $RGM)
[ "$(a24 $A 3380 $RGM "'$(pl 14 1)', null")|$(rs $RGM)|$(mver $RGM)" = "ok|finished:2-1:-:$(pl 14 1):-|$((V + 1))" ] || fail "set_awards: $(rs $RGM)"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 3380)' and table_name = 'match' and op = 'update'")" = 1 ] || fail "set_awards: not logged"
[ "$(tc $A "set_awards('$(cmd 3381)', '$S24', '$RGM', $V, null, null)")|$(a24 $A 3382 $RGM "'$(pl 15 1)', null")|$(a24 $A 3383 $RFX 'null, null')" = 'version_conflict|player_invalid|match_not_finished' ] || fail "set_awards: refused rows"
# The next round is live: a change that would change its frozen slot fails and changes nothing; one that doesn't still saves.
q "update app.match set status = 'live' where id='$RFN'" >/dev/null
SG=$(cmd 3323)
[ "$(tc $A "delete_event('$(cmd 3390)', '$S24', '$SG', $(gver 3323))")|$(tg $RS1 $X13)|$(rs $RS1)|$(fn)" = 'downstream_started|1|finished:1-1:5-3:-:-|TRTvFFT' ] || fail "corrections: downstream_started $(rs $RS1) $(fn)"
[ "$(tc $A "edit_event('$(cmd 3391)', '$S24', '$SG', $(gver 3323), '$(pl 13 2)', false, 7)")|$(rs $RS1)" = 'ok|finished:1-1:5-3:-:-' ] || fail "corrections: a harmless change"
# Retyping a finished Match that decides a live next round: a change that ends in the same winner is accepted (the goals go one at a time, the check
# runs on the end state); one that changes the winner is refused and changes nothing. A pens result becomes plain goals when the score is not level.
[ "$(r24 $A 3420 $RS2 '0, 0, 5, 3')|$(rs $RS2)|$(fn)" = 'ok|finished:0-0:5-3:-:-|TRTvFFT' ] || fail "type_result: same winner on pens: $(rs $RS2) $(fn)"
[ "$(r24 $A 3421 $RS2 '0, 1')|$(rs $RS2)|$(tg $RS2 $X16)" = 'downstream_started|finished:0-0:5-3:-:-|0' ] || fail "type_result: downstream_started: $(rs $RS2)"
[ "$(r24 $A 3422 $RK3 '3, 2')|$(rs $RK3)" = 'ok|finished:3-2:-:-:-' ] || fail "type_result: pens to a plain score: $(rs $RK3)"
# set_awards through the same answer: with the live Final's frozen side made wrong on purpose, any change to a Match is refused and nothing changes.
q "alter table app.match disable trigger match_freeze; update app.match set away_team_id = '$X16' where id='$RFN'; alter table app.match enable trigger match_freeze" >/dev/null
[ "$(a24 $A 3423 $RGM "'$(pl 14 2)', null")|$(rs $RGM)" = "downstream_started|finished:2-1:-:$(pl 14 1):-" ] || fail "set_awards: downstream_started: $(rs $RGM)"
q "alter table app.match disable trigger match_freeze; update app.match set away_team_id = '$X15' where id='$RFN'; alter table app.match enable trigger match_freeze" >/dev/null
# Nobody writes the new columns directly.
for stmt in "update app.match set mom_player_id = null" "update app.match set home_pens = 1, away_pens = 0" "update app.match set status = 'finished'"; do
  for who in $D16 $A; do
    out=$(as $who "$stmt" 2>&1 || true)
    [[ $out == *"permission denied"* ]] || fail "$who wrote directly: $stmt: $out"
  done
done
for who in $D17 $D7 $G1 $B; do [ "$(cm $who $RGM)" = none ] || fail "leak: $who reads the result"; done
# --- Offline replay and the holder grace (Story 4.7). S25 of T15: X17 v X18 (RP1: the whole command set, each sent twice with one command id), RP2 (typed result),
# RP3 (grace rows). D18 holds scoring, D19 held it before, D20 is a phone that gets revoked; all three are approved phones of S25.
S25=21111111-0000-4000-8000-0000000000f7
X17=47111111-0000-4000-8000-000000000017 X18=47111111-0000-4000-8000-000000000018
RP1=57111111-0000-4000-8000-0000000000d1 RP2=57111111-0000-4000-8000-0000000000d2 RP3=57111111-0000-4000-8000-0000000000d3
D18=f7111111-0000-4000-8000-000000000018 D19=f7111111-0000-4000-8000-000000000019 D20=f7111111-0000-4000-8000-000000000020
q "insert into auth.users (id, is_anonymous) values ('$D18', true), ('$D19', true), ('$D20', true)" >/dev/null
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time) values ('$S25', '$T15', 8, 'started', 2, 2, 2, 20, false)" >/dev/null
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$X17', '$T15', '$S25', 'Seventeen FC', 'SVT', '#ff0000', 'approved'), ('$X18', '$T15', '$S25', 'Eighteen FC', 'EGT', '#0000ff', 'approved')" >/dev/null
for t in 17 18; do for n in 1 2 3 4; do
  q "insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl $t $n)', '$T15', 'Player $t-$n', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$(eval echo \$X$t)', '$(pl $t $n)', $n)" >/dev/null
done; done
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values
  ('$RP1', '$T15', '$S25', 'group', 'Group A', 1, '$X17', '$X18', 'scheduled'), ('$RP2', '$T15', '$S25', 'group', 'Group A', 2, '$X17', '$X18', 'scheduled'),
  ('$RP3', '$T15', '$S25', 'group', 'Group A', 3, '$X17', '$X18', 'scheduled')" >/dev/null
q "insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) select '$T15', '$S25', u, 'Phone', 'approved', repeat('0', 64), now() + interval '1 hour'
   from unnest(array['$D18', '$D19', '$D20']::uuid[]) u" >/dev/null
LP=$(lu 17 '1 2' '3 4' '#ff0000') LQ=$(lu 18 '1 2' '3 4' '#0000ff')
for m in $RP1 $RP3; do
  [ "$(tc $D18 "take_scoring('$(cmd $((3500 + ${m: -1})))', '$S25', '$m')")|$(tc $D18 "confirm_lineups('$(cmd $((3510 + ${m: -1})))', '$S25', '$m', '$LP'::jsonb, '$LQ'::jsonb)")" = 'ok|ok' ] || fail "replay: set up $m"
done
# fp <match>: the Match's version, its events with their versions and the Activity log; a replay must leave all of it as it was.
fp() { q "select m.version||':'||(select count(*)||'/'||coalesce(sum(version), 0) from app.match_event where match_id = m.id)||':'||(select count(*) from app.activity_log) from app.match m where m.id = '$1'"; }
# tw <user> <match> <call>: the same call twice with the same command id; both answer ok, the second changes nothing.
tw() { local r1 r2 f; r1=$(tc "$1" "$3"); f=$(fp "$2"); r2=$(tc "$1" "$3"); [ "$r1|$r2|$f" = "ok|ok|$(fp "$2")" ] || fail "twice: $3: $r1|$r2"; }
G1E=$(cmd 3520) CE=$(cmd 3521)
tw $D18 $RP1 "start_clock('$(cmd 3519)', '$S25', '$RP1', $(mver $RP1))"
tw $D18 $RP1 "record_goal('$G1E', '$S25', '$RP1', '$X17', '$(pl 17 1)', false, 1, 3)"
tw $D18 $RP1 "record_event('$CE', '$S25', '$RP1', 'card', '$X17', '$(pl 17 2)', null, 'yellow', 1, 4, 240000)"
tw $D18 $RP1 "add_assist('$(cmd 3522)', '$S25', '$G1E', $(gver 3520), '$(pl 17 3)')"
tw $D18 $RP1 "edit_event('$(cmd 3523)', '$S25', '$G1E', $(gver 3520), '$(pl 17 4)', false, 5)"
tw $D18 $RP1 "set_clock('$(cmd 3524)', '$S25', '$RP1', $(mver $RP1), 600000)"
tw $D18 $RP1 "pause_clock('$(cmd 3525)', '$S25', '$RP1', $(mver $RP1))"
tw $D18 $RP1 "next_period('$(cmd 3526)', '$S25', '$RP1', $(mver $RP1))"
tw $D18 $RP1 "delete_event('$(cmd 3527)', '$S25', '$CE', $(gver 3521))"
[ "$(ecount $RP1 goal)|$(ecount $RP1 card)" = '1|0' ] || fail "twice: one goal, the card deleted"
[ "$(q "select player_id||':'||assist_id||':'||minute from app.match_event where id = '$G1E'")" = "$(pl 17 4):$(pl 17 3):5" ] || fail "twice: the goal's assist and edit"
tw $D18 $RP1 "end_match('$(cmd 3528)', '$S25', '$RP1', $(mver $RP1), now(), null, null, '$(pl 17 4)', '$(pl 18 1)')"
tw $A $RP1 "set_awards('$(cmd 3529)', '$S25', '$RP1', $(mver $RP1), '$(pl 17 1)', null)"
[ "$(rs $RP1 | cut -d: -f1-2)|$(ecount $RP1 goal)" = 'finished:1-0|1' ] || fail "twice: the finished Match $(rs $RP1)"
tw $A $RP2 "type_result('$(cmd 3530)', '$S25', '$RP2', $(mver $RP2), 2, 1)"
[ "$(rs $RP2 | cut -d: -f1-2)" = 'finished:2-1' ] || fail "twice: type_result $(rs $RP2)"
# The holder grace: RP3 is live, D18 holds scoring and D19 held it before; 'moved' is when it changed hands. A goal, a card and each clock command go through
# for D19 when entered before moved + the grace window, whatever the time they arrive; later ones answer not_scoring_device and change nothing. D20 never held it.
tc $D18 "start_clock('$(cmd 3540)', '$S25', '$RP3', $(mver $RP3))" >/dev/null
handed() { q "update app.match set scoring_device = '$D18', scoring_prev_device = '$D19', scoring_moved_at = $1 where id='$RP3'" >/dev/null; }
pg() { tc $D19 "record_goal('$(cmd $1)', '$S25', '$RP3', '$X17', null, false, 1, 3, $2)"; }
pe() { tc $D19 "record_event('$(cmd $1)', '$S25', '$RP3', 'missed_penalty', '$X17', '$(pl 17 1)', null, null, 1, 4, 240000, $2)"; }
pc() { tc $D19 "$2('$(cmd $1)', '$S25', '$RP3', $(mver $RP3), ${3:-now()})"; }
handed 'now()'
[ "$(pg 3541 "now() - interval '1 minute'")|$(pe 3542 'now()')|$(pc 3543 pause_clock)" = 'ok|ok|ok' ] || fail "grace: the previous holder inside the window"
[ "$(tg $RP3 $X17)" = 1 ] || fail "grace: the goal counts"
handed "now() - interval '2 hours'"
[ "$(pg 3544 "now() - interval '2 hours 30 minutes'")|$(pe 3545 "now() - interval '2 hours 10 minutes'")|$(pc 3546 start_clock "now() - interval '2 hours 10 minutes'")" = 'ok|ok|ok' ] || fail "grace: entered before the move, arriving late"
f=$(fp $RP3)
[ "$(pg 3547 'now()')|$(pe 3548 'now()')|$(pc 3549 pause_clock)|$(pc 3550 next_period)|$(pc 3552 end_match)" = 'not_scoring_device|not_scoring_device|not_scoring_device|not_scoring_device|not_scoring_device' ] \
  || fail "grace: after the window"
[ "$f" = "$(fp $RP3)" ] || fail "grace: a refused command wrote"
[ "$(tc $D20 "record_goal('$(cmd 3553)', '$S25', '$RP3', '$X17', null, false, 1, 3, now() - interval '3 hours')")|$(tc $D20 "pause_clock('$(cmd 3554)', '$S25', '$RP3', $(mver $RP3))")" = 'not_scoring_device|not_scoring_device' ] || fail "grace: a phone that never held scoring"
# A refused command is stored under its id: a replay answers the same.
[ "$(pg 3547 'now()')" = not_scoring_device ] || fail "grace: a replay of a refused command"
# A revoked phone that holds scoring keeps 4.1's grace: changes entered before the revoke + the window still go through; later ones are not_authorized.
q "update app.match set scoring_device = '$D20', scoring_prev_device = null, scoring_moved_at = null where id='$RP3'; update app.scorer_device set status = 'revoked', revoked_at = now() - interval '10 minutes' where user_id = '$D20'" >/dev/null
rg() { tc $D20 "record_goal('$(cmd $1)', '$S25', '$RP3', '$X18', null, false, 1, 3, $2)"; }
rc() { tc $D20 "pause_clock('$(cmd $1)', '$S25', '$RP3', $(mver $RP3))"; }
[ "$(rg 3555 "now() - interval '5 minutes'")|$(rc 3556)" = 'ok|ok' ] || fail "grace: a revoked holder inside the window"
q "update app.scorer_device set revoked_at = now() - interval '2 hours' where user_id = '$D20'" >/dev/null
[ "$(rg 3557 'now()')|$(rc 3558)" = 'not_authorized|not_authorized' ] || fail "grace: a revoked holder after the window"
# The time of the change is the outbox's x-entered-at header when there is one (as for 4.1's revoked-phone grace): entered 2.5 h ago it still goes through for
# the previous holder and for the revoked holder, entered a minute ago it does not.
th() { local h; h=$(q "select to_char((now() - interval '$2') at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')"); as "$1" "set local request.headers to '{\"x-entered-at\":\"$h\"}'; select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.$3 r"; }
thg() { th "$1" "$2" "record_goal('$(cmd $3)', '$S25', '$RP3', '$X18', null, false, 1, 3)"; }
[ "$(thg $D20 '2 hours 30 minutes' 3560)|$(thg $D20 '1 minute' 3561)" = 'ok|not_authorized' ] || fail "grace: a revoked holder, the entered-at header"
handed "now() - interval '2 hours'"
[ "$(thg $D19 '2 hours 30 minutes' 3562)|$(thg $D19 '1 minute' 3563)" = 'ok|not_scoring_device' ] || fail "grace: the previous holder, the entered-at header"
# A finished Season refuses everything.
q "update app.season set status = 'finished' where id='$S24'" >/dev/null
[ "$(r24 $A 3395 $RTY '2, 2')|$(a24 $A 3396 $RGM 'null, null')|$(tc $A "delete_event('$(cmd 3397)', '$S24', '$SG', $(gver 3323))")" = 'season_finished|season_finished|season_finished' ] || fail "result: a finished Season"

# --- Hand over and take over scoring (Story 4.8). S26 of T15: X19 v X20; HV1 and HV2 are live, HV3 nobody holds, HV4 is finished. D21 (Bikash's phone) holds HV1 and
# HV2; D22 (Ana's phone) is approved too; D23 is pending; D7 is another Season's phone, G1 a Registration grant, B another Tournament's Organiser.
S26=21111111-0000-4000-8000-0000000000f8
X19=47111111-0000-4000-8000-000000000019 X20=47111111-0000-4000-8000-000000000020
HV1=57111111-0000-4000-8000-0000000000e1 HV2=57111111-0000-4000-8000-0000000000e2 HV3=57111111-0000-4000-8000-0000000000e3 HV4=57111111-0000-4000-8000-0000000000e4
D21=f7111111-0000-4000-8000-000000000021 D22=f7111111-0000-4000-8000-000000000022 D23=f7111111-0000-4000-8000-000000000023 D24=f7111111-0000-4000-8000-000000000024
HV5=57111111-0000-4000-8000-0000000000e5
q "insert into auth.users (id, is_anonymous) values ('$D21', true), ('$D22', true), ('$D23', true), ('$D24', true)" >/dev/null
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time) values ('$S26', '$T15', 9, 'started', 2, 2, 2, 20, false)" >/dev/null
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$X19', '$T15', '$S26', 'Nineteen FC', 'NNT', '#ff0000', 'approved'), ('$X20', '$T15', '$S26', 'Twenty FC', 'TWN', '#0000ff', 'approved')" >/dev/null
for t in 19 20; do for n in 1 2 3 4; do
  q "insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl $t $n)', '$T15', 'Player $t-$n', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$(eval echo \$X$t)', '$(pl $t $n)', $n)" >/dev/null
done; done
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values
  ('$HV1', '$T15', '$S26', 'group', 'Group A', 1, '$X19', '$X20', 'scheduled'), ('$HV2', '$T15', '$S26', 'group', 'Group A', 2, '$X19', '$X20', 'scheduled'),
  ('$HV3', '$T15', '$S26', 'group', 'Group A', 3, '$X19', '$X20', 'scheduled'), ('$HV4', '$T15', '$S26', 'group', 'Group A', 4, '$X19', '$X20', 'finished'), ('$HV5', '$T15', '$S26', 'group', 'Group A', 5, '$X19', '$X20', 'scheduled')" >/dev/null
q "insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values
  ('$T15', '$S26', '$D21', 'Bikash''s phone', 'approved', repeat('0', 64), now() + interval '1 hour'),
  ('$T15', '$S26', '$D22', 'Ana''s phone', 'approved', repeat('0', 64), now() + interval '1 hour'),
  ('$T15', '$S26', '$D23', 'Cara''s phone', 'pending', repeat('0', 64), now() + interval '1 hour'),
  ('$T15', '$S26', '$D24', 'Dev''s phone', 'approved', repeat('0', 64), now() + interval '1 hour')" >/dev/null
LH=$(lu 19 '1 2' '3 4' '#ff0000') LJ=$(lu 20 '1 2' '3 4' '#0000ff')
for m in $HV1 $HV2 $HV5; do
  [ "$(tc $D21 "take_scoring('$(cmd $((3600 + ${m: -1})))', '$S26', '$m')")|$(tc $D21 "confirm_lineups('$(cmd $((3610 + ${m: -1})))', '$S26', '$m', '$LH'::jsonb, '$LJ'::jsonb)")|$(tc $D21 "start_clock('$(cmd $((3620 + ${m: -1})))', '$S26', '$m', $(mver $m))")" = 'ok|ok|ok' ] || fail "handover: set up $m"
done
dev() { q "select id from app.scorer_device where user_id='$1'"; }
ssf() { as "$1" "select coalesce(app.scoring_state('$2')->>'$3', 'none')"; }
who() { q "select coalesce(scoring_device::text, 'none')||':'||coalesce(scoring_prev_device::text, 'none') from app.match where id='$1'"; }
hv() { tc "$1" "hand_over_scoring('$(cmd $2)', '$S26', '$3', '$4', $(mver $3))"; }
ask() { tc "$1" "ask_take_over('$(cmd $2)', '$S26', '$3')"; }
rq() { q "select id from app.takeover_request where match_id='$1' and status='$2' order by created_at desc limit 1"; }
apv() { tc "$1" "approve_take_over('$(cmd $2)', '$S26', '$3')"; }
dcl() { tc "$1" "decline_take_over('$(cmd $2)', '$S26', '$3')"; }
tov() { tc "$1" "take_over_scoring('$(cmd $2)', '$S26', '$3')"; }
fp2() { q "select (select count(*) from app.takeover_request)||':'||(select string_agg(scoring_device||'/'||version, ',' order by id) from app.match where season_id='$S26')"; }
# Isolation: a pending phone, another Season's phone, a Registration link and another Tournament's Organiser read no state or request and run no command.
f=$(fp2)
for u in $D23 $D7 $G1 $B; do
  [ "$(ssf $u $HV1 version)|$(as $u "select app.takeover_requests('$T15')")" = 'none|[]' ] || fail "handover leak: $u reads"
  [ "$(hv $u 3630 $HV1 $(dev $D22))|$(ask $u 3631 $HV1)|$(tov $u 3632 $HV1)" = 'not_authorized|not_authorized|not_authorized' ] || fail "handover leak: $u ran a command"
  redo 3630; redo 3631; redo 3632
done
[ "$(as $D7 "select count(*) from app.takeover_request")|$f" = "0|$(fp2)" ] || fail "handover leak: rows"
# Read-only: Ana sees Bikash holding, her scoring commands fail, an Organiser sees the same; Ana can't approve or take over directly.
[ "$(ssf $D22 $HV1 mine)|$(ssf $D22 $HV1 holder_label)|$(ssf $A $HV1 holder_label)|$(ssf $D21 $HV1 mine)" = "false|Bikash's phone|Bikash's phone|true" ] || fail "handover: scoring_state"
[ "$(tc $D22 "record_goal('$(cmd 3633)', '$S26', '$HV1', '$X19', null, false, 1, 3)")|$(tc $D22 "pause_clock('$(cmd 3634)', '$S26', '$HV1', $(mver $HV1))")" = 'not_scoring_device|not_scoring_device' ] || fail "handover: read-only commands"
[ "$(ssf $D21 $HV1 devices | grep -c Ana)|$(ssf $D22 $HV1 devices)" = '1|[]' ] || fail "handover: devices only for the holder"
[ "$(dev $D23 | wc -l)|$(ssf $D21 $HV1 devices | grep -c Cara)" = '1|0' ] || fail "handover: a pending phone is a target"
[ "$(tov $D22 3635 $HV1)|$(apv $D22 3636 $(cmd 7))" = 'not_authorized|not_authorized' ] || fail "handover: a phone took over as an Organiser"
# Hand over: only the holder; the target must be an approved phone of this Season (not pending, not itself, not another Season's); a stale version conflicts.
OLD=$(mver $HV1)
[ "$(hv $D22 3640 $HV1 $(dev $D21))|$(hv $D21 3641 $HV1 $(dev $D23))|$(hv $D21 3642 $HV1 $(dev $D21))|$(hv $D21 3643 $HV1 $(dev $D7))|$(hv $D21 3644 $HV1 $(cmd 7))" \
  = 'not_scoring_device|device_not_approved|device_not_approved|device_not_approved|device_not_approved' ] || fail "handover: refused targets"
[ "$(tc $D21 "hand_over_scoring('$(cmd 3645)', '$S26', '$HV1', '$(dev $D22)', $((OLD - 1)))")|$(who $HV1)" = "version_conflict|$D21:none" ] || fail "handover: stale version"
q "update app.match set scoring_device = '$D21' where id='$HV4'" >/dev/null
[ "$(tc $D21 "hand_over_scoring('$(cmd 3646)', '$S26', '$HV4', '$(dev $D22)', 1)")|$(tc $A "hand_over_scoring('$(cmd 3647)', '$S26', '$HV3', '$(dev $D22)', 1)")" = 'match_finished|not_scoring_device' ] || fail "handover: finished or free Match"
[ "$(hv $D21 3648 $HV1 $(dev $D22))|$(who $HV1)|$(mver $HV1)" = "ok|$D22:$D21|$OLD" ] || fail "handover: the move"
[ "$(q "select (scoring_moved_at > now() - interval '1 minute')::text from app.match where id='$HV1'")|$(q "select count(*) from app.activity_log where command_id='$(cmd 3648)' and table_name='match'")" = 'true|1' ] || fail "handover: moved_at and the log"
[ "$(ssf $D22 $HV1 mine)|$(ssf $D21 $HV1 mine)|$(ssf $D21 $HV1 holder_label)|$(ssf $D21 $HV1 version)" = "true|false|Ana's phone|$OLD" ] || fail "handover: both consoles read the move"
[ "$(hv $D21 3648 $HV1 $(dev $D22))|$(who $HV1)" = "ok|$D22:$D21" ] || fail "handover: a replay moved again"
# Ask: a phone that isn't the holder; a newer ask replaces the older one; the holder, a pending phone, an Organiser and a free or finished Match are refused.
[ "$(ask $D21 3650 $HV1)|$(ask $D22 3651 $HV1)|$(ask $D23 3652 $HV1)|$(ask $A 3653 $HV1)|$(ask $D21 3654 $HV3)|$(ask $D21 3655 $HV4)|$(ask $D7 3656 $HV1)" \
  = 'ok|already_scoring|not_authorized|not_authorized|scoring_free|match_finished|not_authorized' ] || fail "handover: ask"
[ "$(ask $D21 3657 $HV1)|$(q "select count(*) filter (where status = 'pending') || '/' || count(*) filter (where status = 'expired') from app.takeover_request where match_id='$HV1'")" = 'ok|1/1' ] || fail "handover: a newer ask replaces the older one"
[ "$(ssf $D21 $HV1 request | grep -o pending)|$(as $D21 "select app.scoring_state('$HV1')->'request'->>'status'")|$(ssf $D22 $HV1 request)" = 'pending|pending|none' ] || fail "handover: the asker's own ask"
[ "$(as $A "select jsonb_array_length(app.takeover_requests('$T15'))||(app.takeover_requests('$T15')->0->>'label')||(app.takeover_requests('$T15')->0->>'holder_label')||(app.takeover_requests('$T15')->0->>'home_code')||(app.takeover_requests('$T15')->0->>'away_code')")" \
  = "1Bikash's phoneAna's phoneNNTTWN" ] || fail "handover: the Organisers' list"
[ "$(as $A "select count(*) from app.takeover_request")|$(as $D21 "select count(*) from app.takeover_request")|$(as $D21 "select app.takeover_requests('$T15')")" = '2|0|[]' ] || fail "handover: who reads asks"
# Approve: an Organiser lets Bikash's phone score although Ana's phone is dead (offline: nothing from it); a phone can't; a second approve is refused.
RQ=$(rq $HV1 pending)
[ "$(apv $D21 3660 $RQ)|$(apv $A 3661 $(cmd 7))|$(who $HV1)" = "not_authorized|request_missing|$D22:$D21" ] || fail "handover: approve refused"
[ "$(apv $A 3662 $RQ)|$(who $HV1)|$(rq $HV1 approved)" = "ok|$D21:$D22|$RQ" ] || fail "handover: approve"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 3662)' and table_name in ('match', 'takeover_request')")" = 2 ] || fail "handover: approve is logged"
[ "$(apv $A 3663 $RQ)|$(dcl $A 3664 $RQ)|$(who $HV1)" = "request_answered|request_answered|$D21:$D22" ] || fail "handover: an answered ask answers again"
# Decline: the holder stays, the asker reads the decline, the ask leaves the list; logged.
[ "$(ask $D22 3670 $HV1)" = ok ] || fail "handover: ask again"
RQ=$(rq $HV1 pending)
[ "$(dcl $D22 3671 $RQ)|$(dcl $A 3672 $RQ)|$(who $HV1)|$(rq $HV1 declined)" = "not_authorized|ok|$D21:$D22|$RQ" ] || fail "handover: decline"
[ "$(as $D22 "select app.scoring_state('$HV1')->'request'->>'status'")|$(ssf $D22 $HV1 holder_label)|$(as $A "select app.takeover_requests('$T15')")" = "declined|Bikash's phone|[]" ] || fail "handover: the decline is read"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 3672)' and table_name='takeover_request'")" = 1 ] || fail "handover: decline is logged"
# Expire: after 2 minutes the asker reads expired, the Organiser's list is empty and approve and decline say request_expired; nothing moves.
[ "$(ask $D22 3673 $HV1)" = ok ] || fail "handover: ask a third time"
RQ=$(rq $HV1 pending)
q "update app.takeover_request set expires_at = now() - interval '1 second' where id='$RQ'" >/dev/null
[ "$(as $D22 "select app.scoring_state('$HV1')->'request'->>'status'")|$(as $A "select app.takeover_requests('$T15')")|$(apv $A 3674 $RQ)|$(dcl $A 3675 $RQ)|$(who $HV1)" = "expired|[]|request_expired|request_expired|$D21:$D22" ] || fail "handover: expiry"
[ "$(ask $D22 3676 $HV1)|$(q "select count(*) from app.takeover_request where match_id='$HV1' and status='pending' and expires_at > now() + interval '1 minute'")" = 'ok|1' ] || fail "handover: ask again after expiry (2 minutes)"
# Organiser: takes it directly from a held Match (logged), again is ok and changes nothing, a phone can't, a finished Match can't; Bikash's console turns read-only.
V=$(mver $HV2)
[ "$(tov $D22 3680 $HV2)|$(tov $A 3681 $HV2)|$(who $HV2)|$(mver $HV2)" = "not_authorized|ok|$A:$D21|$V" ] || fail "handover: Organiser take over"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 3681)' and table_name='match'")|$(tov $A 3682 $HV2)|$(mver $HV2)" = "1|ok|$V" ] || fail "handover: Organiser take over logged, again changes nothing"
[ "$(ssf $D21 $HV2 mine)|$(ssf $D21 $HV2 holder_label)|$(ssf $A $HV2 mine)|$(ssf $A $HV2 holder_label)" = "false|none|true|A's phone" ] || fail "handover: the old holder reads an Organiser holding (a Scorer phone gets no name, an Organiser does)"
[ "$(tov $A 3683 $HV4)" = match_finished ] || fail "handover: take over a finished Match"
# A move closes the Match's other pending asks (Ana's ask on HV1 is still pending; handing HV1 to Bikash's phone closes it).
[ "$(hv $D21 3684 $HV1 $(dev $D22))|$(rq $HV1 pending)" = "ok|" ] || fail "handover: a move closes pending asks"
# Comeback (4.7's grace with a real move): Bikash's phone records a goal before the move; after the move (here 2 hours back) a goal entered before it is kept, one entered after is
# not_scoring_device and changes nothing; the old holder now reads another holder.
cg() { tc $D22 "record_goal('$(cmd $1)', '$S26', '$HV1', '$X19', null, false, 1, 3, $2)"; }
[ "$(who $HV1)" = "$D22:$D21" ] || fail "handover: comeback set up $(who $HV1)"
q "update app.match set scoring_moved_at = now() - interval '2 hours', scoring_prev = jsonb_build_array(jsonb_build_object('device', '$D21', 'moved_at', now() - interval '2 hours')) where id='$HV1'" >/dev/null
[ "$(tc $D21 "record_goal('$(cmd 3690)', '$S26', '$HV1', '$X19', null, false, 1, 3, now() - interval '2 hours 30 minutes')")" = ok ] || fail "handover: comeback, the goal entered before the move"
f=$(fp $HV1)
[ "$(tc $D21 "record_goal('$(cmd 3691)', '$S26', '$HV1', '$X19', null, false, 1, 3, now())")|$(tc $D21 "pause_clock('$(cmd 3692)', '$S26', '$HV1', $(mver $HV1))")|$(tg $HV1 $X19)" = 'not_scoring_device|not_scoring_device|1' ] || fail "handover: comeback, entered after the move"
[ "$f" = "$(fp $HV1)" ] || fail "handover: a handed-back change wrote"
[ "$(ssf $D21 $HV1 mine)|$(ssf $D21 $HV1 holder_label)" = "false|Ana's phone" ] || fail "handover: the comeback console is read-only"
# The state's stamp moves with the Match's events, so a read-only phone knows to read the console again (a goal does not change the version).
ST=$(ssf $D22 $HV1 stamp)
tc $D22 "record_goal('$(cmd 3697)', '$S26', '$HV1', '$X20', null, false, 1, 4)" >/dev/null
[ "$(ssf $D22 $HV1 stamp)" != "$ST" ] || fail "handover: the stamp did not move with a goal"
ST=$(ssf $D22 $HV1 stamp)
q "update app.match_lineup set version = version + 1 where match_id='$HV1'" >/dev/null
[ "$(ssf $D22 $HV1 stamp)" != "$ST" ] || fail "handover: the stamp did not move with a line-up"
ST=$(ssf $D22 $HV1 stamp)
q "insert into app.live_state (tournament_id, on_air_match_id) values ('$T15', '$HV1') on conflict (tournament_id) do update set on_air_match_id = excluded.on_air_match_id" >/dev/null
[ "$(ssf $D22 $HV1 stamp)" != "$ST" ] || fail "handover: the stamp did not move with the On-air flag"
# Two quick moves keep every recent previous holder (A to B to C): HV5 goes Bikash's phone, Ana's phone, then the Organiser. Bikash's phone keeps its grace for changes entered
# before its own move, Ana's phone for changes entered before hers; neither keeps it for later ones; a move from a free Match leaves no previous holder.
[ "$(hv $D21 3700 $HV5 $(dev $D22))|$(tov $A 3701 $HV5)|$(who $HV5)|$(q "select jsonb_array_length(scoring_prev) from app.match where id='$HV5'")" = "ok|ok|$A:$D22|2" ] || fail "handover: A to B to C"
g5() { tc $1 "record_goal('$(cmd $2)', '$S26', '$HV5', '$X19', null, false, 1, 3, $3)"; }
# Both moves happened long ago (Bikash's phone 3 hours, Ana's phone 2 hours): each keeps its grace only for changes entered before its own move plus the window.
q "update app.match set scoring_moved_at = now() - interval '2 hours', scoring_prev = jsonb_build_array(jsonb_build_object('device', '$D21', 'moved_at', now() - interval '3 hours'), jsonb_build_object('device', '$D22', 'moved_at', now() - interval '2 hours')) where id='$HV5'" >/dev/null
[ "$(g5 $D21 3702 "now() - interval '2 hours 30 minutes'")|$(g5 $D22 3703 "now() - interval '1 hour 30 minutes'")|$(g5 $D21 3704 "now() - interval '1 hour 30 minutes'")|$(g5 $D22 3705 'now()')" = 'ok|ok|not_scoring_device|not_scoring_device' ] || fail "handover: A to B to C keeps both graces"
[ "$(tc $D24 "take_scoring('$(cmd 3706)', '$S26', '$HV3')")|$(tov $A 3707 $HV3)|$(q "select coalesce(scoring_prev_device::text, 'none')||':'||jsonb_array_length(scoring_prev) from app.match where id='$HV3'")" = "ok|ok|$D24:1" ] || fail "handover: a move from a held Match"
q "update app.match set scoring_device = null, scoring_prev = '[]' where id='$HV3'" >/dev/null
[ "$(tov $A 3708 $HV3)|$(q "select jsonb_array_length(scoring_prev) from app.match where id='$HV3'")" = 'ok|0' ] || fail "handover: a move from a free Match leaves no previous holder"
# Strict checks: an ask whose phone is revoked before the Organiser answers is device_not_approved (no grace), a revoked target is refused, and a revoked holder can't hand over.
q "update app.match set scoring_device = '$D24' where id='$HV3'" >/dev/null
[ "$(ask $D22 3710 $HV3)" = ok ] || fail "handover: ask before the revoke"
q "update app.scorer_device set status = 'revoked', revoked_at = now() where user_id = '$D22'" >/dev/null
[ "$(apv $A 3711 $(rq $HV3 pending))|$(hv $D24 3712 $HV3 $(dev $D22))" = 'device_not_approved|device_not_approved' ] || fail "handover: a phone revoked between the ask and the approve, or before the hand over"
q "update app.scorer_device set status = 'approved', revoked_at = null where user_id = '$D22'; update app.scorer_device set status = 'revoked', revoked_at = now() + interval '1 hour' where user_id = '$D24'" >/dev/null
[ "$(hv $D24 3713 $HV3 $(dev $D22))|$(who $HV3)" = "not_authorized|$D24:none" ] || fail "handover: a revoked holder handed over"
q "update app.scorer_device set status = 'approved', revoked_at = null where user_id = '$D24'" >/dev/null
# A finished Season refuses everything.
q "update app.season set status = 'finished' where id='$S26'" >/dev/null
[ "$(hv $D22 3693 $HV1 $(dev $D21))|$(ask $D21 3694 $HV1)|$(tov $A 3695 $HV1)" = 'season_finished|season_finished|season_finished' ] || fail "handover: a finished Season"
# No client role writes the table, anon runs nothing.
for who in $D21 $A; do
  out=$(as $who "update app.takeover_request set status = 'approved'" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "handover: $who wrote an ask: $out"
  out=$(as $who "update app.match set scoring_device = '$who'" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "handover: $who moved scoring directly: $out"
done
for f in "scoring_state('$HV1')" "takeover_requests('$T15')" "ask_take_over('$(cmd 3699)', '$S26', '$HV1')" "move_scoring('$HV1', '$A')"; do
  out=$(as anon "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "handover anon: can execute $f: $out"
done
out=$(as $A "select app.move_scoring('$HV1', '$A')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "handover: a client ran move_scoring: $out"

q "create table app.t (id int generated always as identity primary key)" >/dev/null
q "create function app.f() returns int language sql as 'select 1'" >/dev/null
for r in anon authenticated; do
  for p in select insert update delete; do
    [ "$(q "select has_table_privilege('$r','app.t','$p')")" = f ] || fail "New table later: $r has $p"
  done
  [ "$(q "select has_sequence_privilege('$r','app.t_id_seq','usage')")" = f ] || fail "New sequence later: $r has usage"
  [ "$(q "select has_function_privilege('$r','app.f()','execute')")" = f ] || fail "New function later: $r can execute"
done

# --- Legacy mirror dropped (Story 7.6, 0051). 0036 is applied then dropped on both passes: no trigger, function or table is left.
[ "$(q "select count(*) from pg_trigger where tgname = 'legacy_mirror' and not tgisinternal")|$(q "select count(*) from pg_proc where proname = 'legacy_mirror_push'")|$(q "select count(*) from pg_class where relname = 'legacy_mirror' and relnamespace = 'app'::regnamespace")" = '0|0|0' ] \
  || fail "mirror: 0051 left a trigger, function or table behind"
# A TSL-shaped Tournament: legacy schema loaded, a Paid Season, an On-air Match. A goal moves app.overlay_state and no public table changes, public.live included.
T51=11111111-0000-4000-8000-000000000051 S27=21111111-0000-4000-8000-0000000000f9
X21=47111111-0000-4000-8000-000000000021 X22=47111111-0000-4000-8000-000000000022 ML1=57111111-0000-4000-8000-0000000000f1 D31=f7111111-0000-4000-8000-000000000031
q "insert into auth.users (id, is_anonymous) values ('$D31', true);
   insert into app.tournament (id, name) values ('$T51', 'Mirror Cup');
   insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time) values ('$S27', '$T51', 1, 'started', 2, 2, 2, 20, false);
   insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
     ('$X21', '$T51', '$S27', 'Twenty-one FC', 'TOO', '#ff0000', 'approved'), ('$X22', '$T51', '$S27', 'Twenty-two FC', 'TTW', '#0000ff', 'approved');
   insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values ('$ML1', '$T51', '$S27', 'group', 'Group A', 1, '$X21', '$X22', 'scheduled');
   insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values ('$T51', '$S27', '$D31', 'Mirror phone', 'approved', repeat('0', 64), now() + interval '1 hour');
   insert into app.entitlement (season_id, kind, source) values ('$S27', 'paid_season', 'complimentary')" >/dev/null
for t in 21 22; do for n in 1 2 3 4; do
  q "insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl $t $n)', '$T51', 'Player $t-$n', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T51', '$(eval echo \$X$t)', '$(pl $t $n)', $n)" >/dev/null
done; done
LA=$(lu 21 '1 2' '3 4' '#ff0000') LB=$(lu 22 '1 2' '3 4' '#0000ff')
q "update public.live set state = '{\"scene\":\"auto\",\"hs\":9}'" >/dev/null
[ "$(tc $D31 "take_scoring('$(cmd 3800)', '$S27', '$ML1')")|$(tc $D31 "confirm_lineups('$(cmd 3801)', '$S27', '$ML1', '$LA'::jsonb, '$LB'::jsonb)")|$(tc $D31 "show_on_stream('$(cmd 3802)', '$S27', '$ML1')")|$(tc $D31 "start_clock('$(cmd 3803)', '$S27', '$ML1', $(mver $ML1))")" = 'ok|ok|ok|ok' ] || fail "mirror: set up"
mirror_sums() { legacy_sums; echo "live $(q "select count(*) || ' ' || md5(string_agg(x::text, '|')) from public.live x")"; }
mirror_before=$(mirror_sums); ov_before=$(q "select state from app.overlay_state where tournament_id = '$T51'")
[ "$(q "select state#>>'{match,home,code}' from app.overlay_state where tournament_id = '$T51'")" = TOO ] || fail "mirror: the Overlay does not show the On-air Match: $ov_before"
[ "$(tc $D31 "record_goal('$(cmd 3804)', '$S27', '$ML1', '$X21', null, false, 1, 3, now())")" = ok ] || fail "mirror: goal"
[ "$(q "select state#>>'{match,score,home}' from app.overlay_state where tournament_id = '$T51'")|$(q "select state <> '$ov_before'::jsonb from app.overlay_state where tournament_id = '$T51'")" = '1|t' ] || fail "mirror: a goal did not move the Overlay"
[ "$(mirror_sums)" = "$mirror_before" ] || fail "mirror: a goal changed a legacy table: $(mirror_sums)"
rm_ent $S27
# No file still installed writes a public table (0036 stays for history; 0051 undoes it).
if grep -rEin "(insert into|update|delete from|truncate)[[:space:]]+(only[[:space:]]+)?public\." "$dir"/*.sql "$dir/../../app/src" 2>/dev/null | grep -v "^$dir/0036_legacy_mirror.sql" | grep -v "^[^:]*:[0-9]*:[[:space:]]*--"; then
  fail "mirror: a file writes a public table"
fi

# --- Season awards and top scorers (Story 5.6). S29 of T15 (started): AWA (X24) v AWB (X25), 4 Players each. Goals: X24 shirt 1 three (and one deleted), X24 shirt 2 two,
# X25 shirt 1 two, plus an own goal, an unknown scorer. A organises T15; B does not.
S29=21111111-0000-4000-8000-0000000000fb X24=47111111-0000-4000-8000-000000000024 X25=47111111-0000-4000-8000-000000000025 AM1=54111111-0000-4000-8000-0000000000d1
q "insert into app.season (id, tournament_id, number, status, starters, max_bench) values ('$S29', '$T15', 20, 'started', 2, 2)" >/dev/null
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$X24', '$T15', '$S29', 'Award A FC', 'AWA', '#ff0000', 'approved'), ('$X25', '$T15', '$S29', 'Award B FC', 'AWB', '#0000ff', 'approved')" >/dev/null
for t in 24 25; do for n in 1 2 3 4; do
  q "insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl $t $n)', '$T15', 'Player $t-$n', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$(eval echo \$X$t)', '$(pl $t $n)', $n)" >/dev/null
done; done
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values ('$AM1', '$T15', '$S29', 'group', 'Group A', 1, '$X24', '$X25', 'scheduled')" >/dev/null
gl() { q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id, own_goal, deleted_at)
  values (gen_random_uuid(), '$T15', '$S29', '$AM1', 'goal', 1, $3, now(), '$1', $2, ${4:-false}, ${5:-null})" >/dev/null; }
gl $X24 "'$(pl 24 1)'" 1; gl $X24 "'$(pl 24 1)'" 2; gl $X24 "'$(pl 24 1)'" 3; gl $X24 "'$(pl 24 1)'" 4 false now\(\)
gl $X24 "'$(pl 24 2)'" 5; gl $X24 "'$(pl 24 2)'" 6; gl $X25 "'$(pl 25 1)'" 7; gl $X25 "'$(pl 25 1)'" 8
gl $X24 "'$(pl 25 3)'" 9 true; gl $X25 null 10
ts() { as "$1" "select coalesce(string_agg(goals::text, ',' order by goals desc, player_id), '-') from app.season_top_scorers('$S29')"; }
[ "$(ts $A)|$(as $A "select string_agg(distinct team_id::text, ',') from app.season_top_scorers('$S29') where player_id = '$(pl 24 1)'")" = "3,2,2|$X24" ] || fail "scorers: $(ts $A)"
[ "$(ts $B)" = - ] || fail "scorers: another Tournament's Organiser reads goals"
out=$(as anon "select * from app.season_top_scorers('$S29')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute season_top_scorers: $out"
[ "$(as $A "select count(*) from app.season_top_scorers('$S29') where player_id = '$(pl 25 3)'")" = 0 ] || fail "scorers: an own goal counted"
sa() { tc "$1" "set_season_award('$(cmd "$2")', '$3', '$4', $(nq $5), $6)"; }
av() { q "select coalesce(string_agg(award||'='||(select name from app.player p where p.id = a.player_id)||'@'||version, ',' order by award), '-') from app.season_awards a where season_id='$S29'"; }
[ "$(sa $A 4000 $S29 player_of_tournament $(pl 24 1) null)|$(av)" = "ok|player_of_tournament=Player 24-1@1" ] || fail "award: not set: $(av)"
[ "$(q "select count(*) from app.activity_log where table_name='season_awards' and op='insert' and command_id='$(cmd 4000)' and actor='$A'")" = 1 ] || fail "award: set not logged"
[ "$(sa $A 4000 $S29 player_of_tournament $(pl 24 1) null)|$(av)" = "ok|player_of_tournament=Player 24-1@1" ] || fail "award: repeat wrote again"
r=$(as $A "select app.set_season_award('$(cmd 4001)', '$S29', 'player_of_tournament', '$(pl 25 1)', null)")
[ "$(q "select r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'player_id' from (select '$r'::jsonb r) x")" = "version_conflict|1|$(pl 24 1)" ] || fail "award: conflict envelope: $r"
[ "$(sa $A 4002 $S29 player_of_tournament $(pl 25 1) 0)" = version_conflict ] || fail "award: stale version changed it"
[ "$(sa $A 4003 $S29 player_of_tournament $(pl 25 1) 1)|$(av)" = "ok|player_of_tournament=Player 25-1@2" ] || fail "award: not changed: $(av)"
[ "$(q "select count(*) from app.activity_log where table_name='season_awards' and op='update' and command_id='$(cmd 4003)' and actor='$A'")" = 1 ] || fail "award: change not logged"
[ "$(sa $A 4004 $S29 best_goalkeeper $(pl 25 4) null)|$(sa $A 4005 $S29 best_goalkeeper $(pl 13 1) null)|$(sa $A 4006 $S29 best_goalkeeper $(pl 24 1) null)|$(sa $A 4007 $S29 bogus $(pl 24 1) null)|$(sa $B 4008 $S29 best_goalkeeper $(pl 24 1) null)" \
  = "ok|player_invalid|version_conflict|award_invalid|not_authorized" ] || fail "award: Squad, conflict, award or Tournament check"
[ "$(sa $A 4009 $S29 best_goalkeeper null null)" = player_invalid ] || fail "award: no Player accepted"
[ "$(sa $A 4010 $S15 best_goalkeeper $(pl 24 1) null)" = season_setup ] || fail "award: allowed in setup"
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values ('47111111-0000-4000-8000-000000000026', '$T15', '$S29', 'Pending FC', 'AWP', '#00ff00', 'submitted');
   insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl 26 1)', '$T15', 'Player 26-1', '2000-01-01');
   insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '47111111-0000-4000-8000-000000000026', '$(pl 26 1)', 1)" >/dev/null
[ "$(sa $A 4013 $S29 best_goalkeeper $(pl 26 1) null)|$(av | grep -c 'Player 26-1')" = "player_invalid|0" ] || fail "award: a Player of a Team that is not approved"
q "update app.season set status = 'finished' where id = '$S29'" >/dev/null
[ "$(sa $A 4011 $S29 best_goalkeeper $(pl 24 4) 1)|$(av)" = "ok|best_goalkeeper=Player 24-4@2,player_of_tournament=Player 25-1@2" ] || fail "award: refused after the Season finished: $(av)"
[ "$(as $B "select count(*) from app.season_awards")|$(as $A "select count(*) from app.season_awards where season_id='$S29'")" = "0|2" ] || fail "award: RLS read"
for w in "insert into app.season_awards (tournament_id, season_id, award, player_id) values ('$T15', '$S29', 'x', '$(pl 24 1)')" "update app.season_awards set version = 9" "delete from app.season_awards"; do
  ! as $A "$w" >/dev/null 2>&1 || fail "award: a client wrote directly: $w"
done
[ "$(q "select string_agg(policyname||':'||cmd||':'||array_to_string(roles, ',')||':'||qual, ';') from pg_policies where schemaname='app' and tablename='season_awards'")" \
  = 'organiser_read:SELECT:authenticated:app.is_member(tournament_id)' ] || fail "award: table policies"
out=$(as anon "select app.set_season_award('$(cmd 4012)', '$S29', 'best_goalkeeper', '$(pl 24 1)', 1)" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute set_season_award: $out"
[ "$(as anon "select count(*) from app.season_awards" 2>&1 | grep -c "permission denied")" = 1 ] || fail "anon: can read season_awards"

# --- Template (Story 5.7): the Tournament's Graphic Template, versioned, three values, logged.
tpl() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.set_template('$(cmd "$2")', '$3', '$5', $4) r"; }
[ "$(q "select template from app.tournament where id='$T15'")" = classic ] || fail "template: default is not classic"
v=$(q "select version from app.tournament where id='$T15'")
[ "$(tpl $A 4100 $T15 $v split)|$(q "select template||version from app.tournament where id='$T15'")" = "ok|split$((v + 1))" ] || fail "template: not set"
[ "$(q "select count(*) from app.activity_log where table_name='tournament' and op='update' and command_id='$(cmd 4100)' and actor='$A'")" = 1 ] || fail "template: not logged"
[ "$(tpl $A 4100 $T15 $v split)|$(q "select version from app.tournament where id='$T15'")" = "ok|$((v + 1))" ] || fail "template: repeat wrote again"
r=$(as $A "select app.set_template('$(cmd 4101)', '$T15', 'minimal', $v)")
[ "$(q "select r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->>'template' from (select '$r'::jsonb r) x")" = "version_conflict|$((v + 1))|split" ] || fail "template: conflict envelope: $r"
v=$((v + 1))
[ "$(tpl $A 4102 $T15 $v neon)|$(tpl $A 4103 $T15 $v '')|$(tpl $B 4104 $T15 $v minimal)" = "template_invalid|template_invalid|not_authorized" ] || fail "template: bad value or non-member"
! q "update app.tournament set template = 'x' where id='$T15'" >/dev/null 2>&1 || fail "template: check constraint missing"
[ "$(tpl $A 4105 $T15 $v minimal)|$(tpl $A 4106 $T15 $((v + 1)) classic)|$(q "select template from app.tournament where id='$T15'")" = "ok|ok|classic" ] || fail "template: switching back"
# Story 5.8: Gradient and Spotlight are saved; a value outside the five is still refused by the command and by the check.
[ "$(tpl $A 4108 $T15 $((v + 2)) gradient)|$(tpl $A 4109 $T15 $((v + 3)) spotlight)|$(q "select template from app.tournament where id='$T15'")" = "ok|ok|spotlight" ] || fail "template: gradient or spotlight not saved"
[ "$(tpl $A 4110 $T15 $((v + 4)) neon)" = template_invalid ] || fail "template: neon accepted"
i=4; for t in floodlight blocks retro frontpage scoreboard dhaka gulmi resunga sunrise ridi postcard salai mandir chhaya; do [ "$(tpl $A $((4110 + i)) $T15 $((v + i)) $t)|$(q "select template from app.tournament where id='$T15'")" = "ok|$t" ] || fail "template: $t not saved (0089)"; i=$((i + 1)); done
for t in gradient spotlight; do q "update app.tournament set template = '$t' where id='$T15'" >/dev/null || fail "template: check refuses $t"; done
! q "update app.tournament set template = 'neon' where id='$T15'" >/dev/null 2>&1 || fail "template: check accepts neon"
out=$(as anon "select app.set_template('$(cmd 4107)', '$T15', 'split', 1)" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute set_template: $out"

# --- New Season (Story 6.1): copy the last finished Season's answers and Sponsors; refuse while it runs.
TN=11111111-0000-4000-8000-0000000001a0 SN1=21111111-0000-4000-8000-0000000001a0 SN2=21111111-0000-4000-8000-0000000001a1 SN3=21111111-0000-4000-8000-0000000001a2
create $A 4200 $TN $SN1 'Copy Cup' >/dev/null
q "update app.season set description='d', rules='r', photo_consent='p', venue='Hall', format_preset=(select key from app.format_preset limit 1), periods=2, period_minutes=15, period_lengths='{10,20}', clock='running',
   half_time_minutes=5, extra_time=true, extra_time_periods=2, extra_time_minutes=5, shootout=true, substitutions='limited', max_substitutions=6, foul_warning=5, timeouts_per_period=1,
   power_play_minutes=2, starters=5, max_bench=7, staff_roles='{manager,physio}', structure='groups_knockout', group_count=2, teams_per_group=4, qualifiers_per_group=2,
   points_win=3, points_draw=1, points_loss=0, tiebreaks='{goal_difference,goals_scored}', setup_step=7, starts_on='2026-01-01', ends_on='2026-02-01', registration_deadline='2026-01-01',
   fixtures_published_at=now(), scorer_token_hash=repeat('a', 64) where id='$SN1';
   insert into app.sponsor (id, tournament_id, season_id, logo_path, ad_paths, caption, sort) values
   ('51111111-0000-4000-8000-0000000001a0', '$TN', '$SN1', '$TN/l1.png', '{$TN/a1.png}', 'One', 0), ('51111111-0000-4000-8000-0000000001a1', '$TN', '$SN1', '$TN/l2.png', '{}', 'Two', 1)" >/dev/null
ns() { as "$1" "select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.new_season('$(cmd "$2")', '$TN', '$3') r"; }
[ "$(ns $A 4201 $SN2)|$(q "select count(*) from app.season where tournament_id='$TN'")" = "season_running|1" ] || fail "new season: allowed while the latest Season is in setup"
msg=$(as $A "select r->>'message' from app.new_season('$(cmd 4201)', '$TN', '$SN2') r")
[ "$msg" = "Season 1 is still running. Finish it before starting Season 2." ] || fail "new season: running message: $msg"
q "update app.season set status='registration' where id='$SN1'; update app.season set status='started' where id='$SN1'; update app.season set status='finished' where id='$SN1'" >/dev/null
sv=$(q "select version from app.season where id='$SN1'"); spv=$(q "select string_agg(version::text, ',') from app.sponsor where season_id='$SN1'")
[ "$(ns $B 4202 $SN2)|$(as anon "select 1 from app.new_season('$(cmd 4202)', '$TN', '$SN2')" 2>&1 | grep -c 'permission denied')|$(q "select count(*) from app.season where tournament_id='$TN'")" = "not_authorized|1|1" ] || fail "new season: non-member or anon"
r=$(as $A "select app.new_season('$(cmd 4203)', '$TN', '$SN2')")
[ "$(q "select (r->>'ok')||(r->>'number')||(r->>'version')||(r->>'season_id') from (select '$r'::jsonb r) x")" = "true21$SN2" ] || fail "new season: result $r"
cols="description, rules, photo_consent, venue, format_preset, periods, period_minutes, period_lengths, clock, half_time_minutes, extra_time, extra_time_periods, extra_time_minutes, shootout, substitutions, max_substitutions, foul_warning, timeouts_per_period, power_play_minutes, starters, max_bench, staff_roles, structure, group_count, teams_per_group, qualifiers_per_group, points_win, points_draw, points_loss, tiebreaks"
[ "$(q "select count(*) from app.season a, app.season b where a.id='$SN1' and b.id='$SN2' and row($(echo "$cols" | sed -E 's/[a-z_]+/a.&/g')) is not distinct from row($(echo "$cols" | sed -E 's/[a-z_]+/b.&/g'))")" = 1 ] || fail "new season: a setup answer was not copied"
[ "$(q "select status||setup_step||version||coalesce(starts_on::text,'-')||coalesce(ends_on::text,'-')||coalesce(registration_deadline::text,'-')||coalesce(fixtures_published_at::text,'-')||coalesce(scorer_token_hash,'-') from app.season where id='$SN2'")" = "setup21-----" ] || fail "new season: state or dates copied"
[ "$(q "select count(*) from app.sponsor a join app.sponsor b on b.season_id='$SN2' and b.caption=a.caption and b.logo_path=a.logo_path and b.ad_paths=a.ad_paths and b.sort=a.sort and b.id<>a.id where a.season_id='$SN1'")|$(q "select count(*) from app.sponsor where season_id='$SN2'")" = "2|2" ] || fail "new season: Sponsors not copied as new rows"
[ "$(q "select version from app.season where id='$SN1'")|$(q "select string_agg(version::text, ',') from app.sponsor where season_id='$SN1'")|$(q "select count(*) from app.team where season_id='$SN2'")" = "$sv|$spv|0" ] || fail "new season: source changed or Teams copied"
[ "$(ns $A 4203 $SN2)|$(q "select count(*) from app.season where tournament_id='$TN'")" = "ok|2" ] || fail "new season: repeat command id wrote again"
[ "$(ns $A 4204 $SN2)|$(ns $A 4205 $SN3)|$(q "select count(*) from app.season where tournament_id='$TN'")" = "already_exists|season_running|2" ] || fail "new season: second Season while the latest runs, or reused id"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 4203)' and actor='$A' and table_name='season' and op='insert'")" = 1 ] || fail "new season: not logged"
out=$(as anon "select app.new_season('$(cmd 4206)', '$TN', '$SN3')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute new_season: $out"

# --- Returning Teams (Story 6.2): copy ticked Teams of the previous Season into the new one, all or nothing. SN1 (finished) has KTM (2 Players, Staff, consent,
# eligibility with a scan), WDR (withdrawn) and CLS; SN2 is the new Season. A organises TN; B does not.
RT1=47111111-0000-4000-8000-0000000002a1 RT2=47111111-0000-4000-8000-0000000002a2 RT3=47111111-0000-4000-8000-0000000002a3
rp() { printf '61111111-0000-4000-8000-%08d%04d' 2900 "$1"; }
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$RT1', '$TN', '$SN1', 'Kathmandu FC', 'KTM', '#aa0000', 'approved'), ('$RT2', '$TN', '$SN1', 'Withdrawn FC', 'WDR', null, 'withdrawn'), ('$RT3', '$TN', '$SN1', 'Close FC', 'CLS', '#0000aa', 'approved');
  insert into app.player (id, tournament_id, name, date_of_birth) values ('$(rp 1)', '$TN', 'Ret One', '2001-01-01'), ('$(rp 2)', '$TN', 'Ret Two', '2002-02-02'), ('$(rp 3)', '$TN', 'Ret Three', '2003-03-03');
  insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$TN', '$RT1', '$(rp 1)', 7), ('$TN', '$RT1', '$(rp 2)', 9), ('$TN', '$RT3', '$(rp 3)', 4);
  insert into app.staff (id, tournament_id, team_id, name, role, photo_path, is_cutout) values ('47111111-0000-4000-8000-0000000002b1', '$TN', '$RT1', 'Coach Ram', 'coach', '$TN/$RT1/x/p.webp', true);
  insert into app.photo_consent (tournament_id, player_id, season_id, consent_given, given_by) values ('$TN', '$(rp 1)', '$SN1', true, 'Ret One'), ('$TN', '$(rp 2)', '$SN1', false, null), ('$TN', '$(rp 3)', '$SN1', true, 'Ret Three');
  insert into app.eligibility_record (id, tournament_id, player_id, season_id, document_type, document_number, scan_path, scan_name, scan_uploaded_at, verified_by, verified_at) values
  ('47111111-0000-4000-8000-0000000002c1', '$TN', '$(rp 1)', '$SN1', 'citizenship', 'C-123', '$TN/$RT1/$(rp 1)/s.webp', 'scan.png', now(), '$A', now());
  insert into app.registration_link (id, tournament_id, team_id, token_hash, created_by) values ('47111111-0000-4000-8000-0000000002d1', '$TN', '$RT1', '$(hash season-1-link)', '$A')" >/dev/null
RN() { printf '47111111-0000-4000-8000-0000000003%02d' "$1"; }; RL() { printf '67111111-0000-4000-8000-0000000003%02d' "$1"; }
rh() { hash "returning-$1"; }
row() { printf '{"from_team_id":"%s","team_id":"%s","link_id":"%s","token_hash":"%s"}' "$1" "$(RN $2)" "$(RL $2)" "$(rh $2)"; }
ar() { tc "$1" "add_returning_teams('$(cmd "$2")', '$3', '[$4]'::jsonb)"; }
srcsnap() { q "select (select string_agg(id||':'||version, ',' order by id) from app.team where season_id='$SN1')||'|'||(select string_agg(id||':'||version, ',' order by id) from app.registration_link where team_id in ('$RT1','$RT2','$RT3'))||'|'||(select count(*) from app.squad_entry where team_id in ('$RT1','$RT2','$RT3'))||'|'||(select count(*) from app.player)||'|'||(select string_agg(id||':'||version||coalesce(scan_path,'-'), ',' order by id) from app.eligibility_record where season_id='$SN1')||'|'||(select count(*) from app.photo_consent where season_id='$SN1')"; }
snap=$(srcsnap)
q "update app.season set status='registration' where id='$SN2'" >/dev/null
q "insert into app.team (id, tournament_id, season_id, name, code) values ('$(RN 90)', '$TN', '$SN2', 'Hand Made', 'CLS')" >/dev/null
[ "$(ar $B 4300 $SN2 "$(row $RT1 1)")|$(as anon "select 1 from app.add_returning_teams('$(cmd 4300)', '$SN2', '[]')" 2>&1 | grep -c 'permission denied')|$(q "select count(*) from app.team where season_id='$SN2'")" = "not_authorized|1|1" ] || fail "returning: non-member or anon"
# All or nothing: KTM is fine but CLS is taken by a hand-made Team; nothing is created.
[ "$(ar $A 4301 $SN2 "$(row $RT1 1),$(row $RT3 3)")|$(q "select count(*) from app.team where season_id='$SN2'")|$(q "select count(*) from app.squad_entry where team_id='$(RN 1)'")" = "team_code_taken|1|0" ] || fail "returning: code clash did not refuse the whole command"
[ "$(ar $A 4302 $SN2 "$(row $RT1 1),$(row 47111111-0000-4000-8000-0000000009ff 2)")|$(ar $A 4303 $SN2 "$(row $RT1 1 | sed 's/"token_hash":"[^"]*"/"token_hash":"x"/')")|$(ar $A 4304 $SN2 "")|$(q "select count(*) from app.team where season_id='$SN2'")" \
  = "returning_team_invalid|token_invalid|returning_team_invalid|1" ] || fail "returning: unknown source Team, bad token or empty list"
[ "$(ar $A 4305 $SN1 "$(row $RT1 1)")" != ok ] || fail "returning: allowed on a finished Season"
r=$(as $A "select app.add_returning_teams('$(cmd 4306)', '$SN2', '[$(row $RT1 1),$(row $RT2 2)]'::jsonb)")
[ "$(q "select (r->>'ok')||coalesce(r->>'version', 'none')||(r->>'message') from (select '$r'::jsonb r) x")" = "truenone2 Teams added." ] || fail "returning: result $r"
[ "$(q "select concat_ws('|', name, code, coalesce(kit_colour, '-'), status, returning_from, version) from app.team where id='$(RN 1)'")" = "Kathmandu FC|KTM|#aa0000|invited|$RT1|1" ] || fail "returning: Team row"
[ "$(q "select concat_ws('|', name, code, coalesce(kit_colour, '-'), status, returning_from) from app.team where id='$(RN 2)'")" = "Withdrawn FC|WDR|-|invited|$RT2" ] || fail "returning: withdrawn Team row"
[ "$(q "select concat_ws('|', team_id, token_hash, created_by, coalesce(revoked_at::text, 'active')) from app.registration_link where id='$(RL 1)'")" = "$(RN 1)|$(rh 1)|$A|active" ] || fail "returning: new link row"
[ "$(q "select count(*) from app.registration_link where team_id='$RT1' and revoked_at is null and version=1")|$(q "select count(*) from app.registration_link where team_id='$(RN 1)' and token_hash<>'$(hash season-1-link)'")" = "1|1" ] || fail "returning: link token reused from Season 1"
[ "$(q "select string_agg(player_id||'@'||shirt_number, ',' order by shirt_number) from app.squad_entry where team_id='$(RN 1)'")" = "$(rp 1)@7,$(rp 2)@9" ] || fail "returning: Squad not copied"
[ "$(q "select count(*) from app.player")" = "$(echo "$snap" | cut -d'|' -f4)" ] || fail "returning: a Player row was created"
[ "$(q "select concat_ws('|', name, role, photo_path, is_cutout) from app.staff where team_id='$(RN 1)'")" = "Coach Ram|coach|$TN/$RT1/x/p.webp|t" ] || fail "returning: Staff not copied: $(q "select concat_ws(chr(124), name, role, photo_path, is_cutout) from app.staff where team_id='$(RN 1)'")"
[ "$(q "select string_agg(player_id||coalesce(given_by, '-')||consent_given, ',' order by player_id) from app.photo_consent where season_id='$SN2'")" = "$(rp 1)Ret Onetrue,$(rp 2)-false" ] || fail "returning: Photo consent not copied"
[ "$(q "select concat_ws('|', player_id, document_type, document_number, verified_by, (verified_at is not null), coalesce(scan_path, '-'), coalesce(scan_name, '-'), coalesce(scan_uploaded_at::text, '-')) from app.eligibility_record where season_id='$SN2'")" \
  = "$(rp 1)|citizenship|C-123|$A|t|-|-|-" ] || fail "returning: Eligibility not copied without the scan"
[ "$(srcsnap)" = "$snap" ] || fail "returning: the source Season changed"
[ "$(ar $A 4306 $SN2 "$(row $RT1 1),$(row $RT2 2)")|$(q "select count(*) from app.team where season_id='$SN2'")" = "ok|3" ] || fail "returning: repeat command id wrote again"
[ "$(ar $A 4307 $SN2 "$(row $RT1 5)")|$(ar $A 4308 $SN2 "$(row $RT3 7)")" = "already_returned|team_code_taken" ] || fail "returning: a Team returned twice, or the code clash"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 4306)' and actor='$A' and table_name='team' and op='insert'")" = 2 ] || fail "returning: not logged"
# A manager removes a returning Player: only the new Season's rows go.
r=$(as $A "select app.remove_player('$(cmd 4309)', '$(RN 1)', '$(rp 1)', $(q "select version from app.player where id='$(rp 1)'"))")
[ "$(q "select (r->>'ok') from (select '$r'::jsonb r) x")" = true ] || fail "returning: remove_player refused: $r"
[ "$(q "select concat((select count(*) from app.player where id='$(rp 1)'), (select count(*) from app.squad_entry where team_id='$RT1' and player_id='$(rp 1)'), (select count(*) from app.photo_consent where season_id='$SN1' and player_id='$(rp 1)'), (select count(*) from app.eligibility_record where season_id='$SN1' and player_id='$(rp 1)'))")" = 1111 ] || fail "returning: remove_player touched the Player or Season 1"
[ "$(q "select concat((select count(*) from app.squad_entry where team_id='$(RN 1)' and player_id='$(rp 1)'), (select count(*) from app.photo_consent where season_id='$SN2' and player_id='$(rp 1)'), (select count(*) from app.eligibility_record where season_id='$SN2' and player_id='$(rp 1)'))")" = 000 ] || fail "returning: remove_player left the new Season's rows"
# Consent is copied only under the same statement: SN1's differs from a changed SN2's, so a new Team gets none.
q "update app.season set photo_consent='Something else' where id='$SN2'; delete from app.team where id='$(RN 90)'" >/dev/null
[ "$(ar $A 4313 $SN2 "$(row $RT3 9)")|$(q "select count(*) from app.photo_consent where season_id='$SN2' and player_id='$(rp 3)'")|$(q "select count(*) from app.team where id='$(RN 9)'")" = "ok|0|1" ] || fail "returning: consent copied under another statement"
q "update app.season set photo_consent=(select photo_consent from app.season where id='$SN1') where id='$SN2'" >/dev/null
[ "$(ar $A 4314 $SN2 "$(printf '%s,' $(seq 65) | sed 's/[0-9]*,/{},/g; s/,$//')")" = returning_team_invalid ] || fail "returning: more than 64 rows"
q "update app.season set status='started' where id='$SN2'" >/dev/null
[ "$(ar $A 4310 $SN2 "$(row $RT2 8)")|$(q "select count(*) from app.team where season_id='$SN2' and returning_from='$RT3'")" = "season_started|1" ] || fail "returning: allowed after the Season started"
out=$(as anon "select app.add_returning_teams('$(cmd 4312)', '$SN2', '[]')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute add_returning_teams: $out"

# --- Same person as last year (Story 6.3). TP: SP1 (finished) has FSW (Ramesh Chudara, Other Guy) and KTM (Solo Same); SP2 (registration) has KTM with a manager grant GP and
# Players "ramesh chudara", "Solo Same" and "Nobody New". T2 (B's) has a Player of the same name. A organises TP; B does not.
TP=11111111-0000-4000-8000-0000000001b0 SP1=21111111-0000-4000-8000-0000000001b0 SP2=21111111-0000-4000-8000-0000000001b1
TF=47111111-0000-4000-8000-0000000004f1 TKA=47111111-0000-4000-8000-0000000004f2 TKB=47111111-0000-4000-8000-0000000004f3 LGP=67111111-0000-4000-8000-0000000004f4
GP=f1111111-0000-4000-8000-0000000004f5 GQ=f1111111-0000-4000-8000-0000000004f6
sp() { printf '61111111-0000-4000-8000-%08d%04d' 4400 "$1"; }
create $A 4400 $TP $SP1 'Same Cup' >/dev/null
q "update app.season set status='registration' where id='$SP1'; update app.season set status='started' where id='$SP1'; update app.season set status='finished' where id='$SP1';
   insert into app.season (id, tournament_id, number, status) values ('$SP2', '$TP', 2, 'setup'); update app.season set status='registration' where id='$SP2';
   insert into auth.users (id, is_anonymous) values ('$GP', true), ('$GQ', true);
   insert into app.team (id, tournament_id, season_id, name, code, status) values ('$TF', '$TP', '$SP1', 'Far West', 'FSW', 'approved'), ('$TKA', '$TP', '$SP1', 'Kathmandu', 'KTM', 'approved'),
     ('$TKB', '$TP', '$SP2', 'Kathmandu', 'KTM', 'invited'), ('47111111-0000-4000-8000-0000000004fa', '$TP', '$SP2', 'Opp FC', 'OPP', 'invited');
   insert into app.registration_link (id, tournament_id, team_id, token_hash, created_by) values ('$LGP', '$TP', '$TKB', '$(hash same-person)', '$A');
   insert into app.registration_grant (id, link_id, team_id, season_id, tournament_id) values ('$GP', '$LGP', '$TKB', '$SP2', '$TP'), ('$GQ', '$LW', '$W', '$S2', '$T2');
   insert into app.player (id, tournament_id, name, date_of_birth) values ('$(sp 1)', '$TP', 'Ramesh Chudara', '2000-01-01'), ('$(sp 2)', '$TP', 'Other Guy', '2000-01-02'),
     ('$(sp 3)', '$TP', 'Solo Same', '2000-01-03'), ('$(sp 4)', '$TP', 'ramesh chudara', '2001-01-01'), ('$(sp 5)', '$TP', 'Solo Same', '2001-01-03'), ('$(sp 6)', '$TP', 'Nobody New', '2001-01-04'),
     ('$(sp 7)', '$T2', 'Ramesh Chudara', '2000-01-05');
   insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$TP', '$TF', '$(sp 1)', 1), ('$TP', '$TF', '$(sp 2)', 2), ('$TP', '$TKA', '$(sp 3)', 3),
     ('$TP', '$TKB', '$(sp 4)', 4), ('$TP', '$TKB', '$(sp 5)', 5), ('$TP', '$TKB', '$(sp 6)', 6)" >/dev/null
sc() { as "$1" "select coalesce(string_agg(player_id||'/'||name||'/'||team_code||'/'||season_number, ',' order by player_id), 'none') from app.same_person_candidates('$2', '$3')"; }
[ "$(sc $GP $TKB ' RAMESH chudara ')|$(sc $A $TKB 'Ramesh Chudara')" = "$(sp 1)/Ramesh Chudara/FSW/1|$(sp 1)/Ramesh Chudara/FSW/1" ] || fail "same person: lookup for the manager or Organiser"
[ "$(sc $GP $TKB 'Solo Same')|$(sc $GP $TKB 'Nobody New')|$(sc $GP $TKB 'Ramesh')|$(sc $GP $TKB 'Ramesh Chudar')" = "none|none|none|none" ] || fail "same person: same code, unknown or partial name matched"
[ "$(sc $B $TKB 'Ramesh Chudara')|$(sc $GQ $TKB 'Ramesh Chudara')|$(sc $G1 $TKB 'Ramesh Chudara')|$(sc $GP $W 'Ramesh Chudara')|$(sc $A $W 'Ramesh Chudara')" = "none|none|none|none|none" ] || fail "leak: same_person_candidates across Tournaments or Teams"
out=$(as anon "select * from app.same_person_candidates('$TKB', 'Ramesh Chudara')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute same_person_candidates: $out"
out=$(as $GP "select app.player_root('$(sp 4)')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "client can execute player_root: $out"
[ "$(q "select string_agg(a, ',' order by a) from (select unnest(proargnames) a from pg_proc where proname='same_person_candidates') x where a in ('photo_path','date_of_birth','given_by')")" = "" ] || fail "same person: lookup exposes personal columns"
sg() { tc "$1" "suggest_same_person('$(cmd "$2")', '$3', '$4', $5)"; }
# Forged: a candidate of another Tournament, another name, an alias target the lookup would not return, or a Player not in the Squad.
[ "$(sg $GP 4401 $TKB "$(sp 4)" "'$(sp 7)'")|$(sg $GP 4402 $TKB "$(sp 4)" "'$(sp 2)'")|$(sg $GP 4403 $TKB "$(sp 6)" "'$(sp 1)'")|$(sg $GP 4404 $TKB "$(sp 1)" "'$(sp 2)'")" \
  = "candidate_invalid|candidate_invalid|candidate_invalid|player_missing" ] || fail "same person: forged candidate"
[ "$(sg $GQ 4405 $TKB "$(sp 4)" "'$(sp 1)'")|$(sg $B 4406 $TKB "$(sp 4)" "'$(sp 1)'")|$(sg $A 4407 $TKB "$(sp 4)" null)" = "not_authorized|not_authorized|ok" ] || fail "same person: another Tournament's grant or Organiser suggested"
[ "$(q "select coalesce(same_as::text, '-') from app.player where id='$(sp 4)'")" = - ] || fail "same person: refused suggestion wrote"
[ "$(sg $GP 4408 $TKB "$(sp 4)" "'$(sp 1)'")|$(q "select concat_ws('|', same_as, coalesce(merged_into::text, '-'), version) from app.player where id='$(sp 4)'")" = "ok|$(sp 1)|-|1" ] || fail "same person: suggestion not stored or merged early"
[ "$(sg $GP 4408 $TKB "$(sp 4)" "'$(sp 1)'")|$(q "select count(*) from app.activity_log where command_id='$(cmd 4408)' and actor='$GP' and table_name='player' and op='update'")" = "ok|1" ] || fail "same person: repeat wrote again or not logged"
[ "$(q "select (after->>'date_of_birth')||(after->>'same_as') from app.activity_log where command_id='$(cmd 4408)'")" = "date_of_birth$(sp 1)" ] || fail "same person: Activity log shows a personal value"
# A manager can't answer; neither can another Tournament's Organiser or a stale version.
an() { tc "$1" "answer_same_person('$(cmd "$2")', '$3', '$4', $5, $6)"; }
[ "$(an $GP 4409 $TKB "$(sp 4)" true 1)|$(an $B 4410 $TKB "$(sp 4)" true 1)|$(an $A 4411 $TKB "$(sp 4)" true 5)|$(an $A 4412 $TKB "$(sp 6)" true 1)|$(an $A 4413 $TKB "$(sp 1)" true 1)" \
  = "not_authorized|not_authorized|version_conflict|no_suggestion|player_missing" ] || fail "same person: answer checks"
# Another Player pending, rejected; the first confirmed. Both rows kept.
[ "$(sg $GP 4414 $TKB "$(sp 5)" "'$(sp 3)'")" = candidate_invalid ] || fail "same person: a same-code Player suggested"
[ "$(an $A 4415 $TKB "$(sp 4)" false 1)|$(q "select concat_ws('|', coalesce(same_as::text, '-'), coalesce(merged_into::text, '-'), version) from app.player where id='$(sp 4)'")" = "ok|-|-|2" ] || fail "same person: Not the same"
[ "$(an $A 4416 $TKB "$(sp 4)" true 2)" = no_suggestion ] || fail "same person: answered with no suggestion"
[ "$(sg $GP 4417 $TKB "$(sp 4)" "'$(sp 1)'")|$(an $A 4418 $TKB "$(sp 4)" true 2)|$(q "select concat_ws('|', coalesce(same_as::text, '-'), merged_into, version) from app.player where id='$(sp 4)'")" = "ok|ok|-|$(sp 1)|3" ] || fail "same person: Confirm"
[ "$(an $A 4418 $TKB "$(sp 4)" true 2)|$(q "select count(*) from app.player where id in ('$(sp 1)', '$(sp 4)')")|$(q "select count(*) from app.squad_entry where player_id in ('$(sp 1)', '$(sp 4)')")" = "ok|2|2" ] || fail "same person: repeat or rows lost"
[ "$(q "select count(*) from app.activity_log where command_id='$(cmd 4418)' and actor='$A' and table_name='player' and op='update'")" = 1 ] || fail "same person: Confirm not logged"
[ "$(sg $GP 4419 $TKB "$(sp 4)" "'$(sp 1)'")|$(an $A 4420 $TKB "$(sp 4)" true 3)" = "candidate_invalid|no_suggestion" ] || fail "same person: a merged Player merged again"
# Answer-time checks, lookup through aliases, approval gate, remove and erase for a person. TKD (SP2) holds the Players below.
TKD=47111111-0000-4000-8000-0000000004fb
q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$TKD', '$TP', '$SP2', 'Dee FC', 'DEE', 'submitted');
   insert into app.player (id, tournament_id, name, date_of_birth, merged_into, same_as) values
     ('$(sp 8)', '$TP', 'Dup Name', '2000-02-01', null, null), ('$(sp 10)', '$TP', 'Twin Name', '2000-02-02', null, null), ('$(sp 13)', '$TP', 'Root Person', '2000-02-03', null, null);
   insert into app.player (id, tournament_id, name, date_of_birth, merged_into, same_as) values
     ('$(sp 9)', '$TP', 'dup name', '2001-02-01', null, '$(sp 8)'), ('$(sp 11)', '$TP', 'twin name', '2001-02-02', null, '$(sp 10)'),
     ('$(sp 12)', '$TP', 'Twin Name', '2001-02-04', '$(sp 10)', null), ('$(sp 14)', '$TP', 'Root Alias', '2001-02-05', '$(sp 13)', null),
     ('$(sp 15)', '$TP', 'Own Alias', '2001-02-06', null, null), ('$(sp 16)', '$TP', 'Own Alias', '2001-02-07', '$(sp 15)', null);
   update app.player set same_as = '$(sp 16)' where id = '$(sp 15)';
   insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$TP', '$TF', '$(sp 8)', 8), ('$TP', '$TF', '$(sp 10)', 10), ('$TP', '$TF', '$(sp 13)', 13),
     ('$TP', '$TKD', '$(sp 9)', 9), ('$TP', '$TKD', '$(sp 11)', 11), ('$TP', '$TKD', '$(sp 15)', 15), ('$TP', '$TKD', '$(sp 13)', 12), ('$TP', '47111111-0000-4000-8000-0000000004fa', '$(sp 12)', 12)" >/dev/null
[ "$(sc $A 47111111-0000-4000-8000-0000000004fa 'Twin Name')|$(sc $A $TKD 'Twin Name')" = "none|$(sp 10)/Twin Name/FSW/1" ] || fail "same person: lookup ignored an alias already in the Squad"
# The candidate is merged elsewhere after the suggestion: confirming is refused, rejecting works.
q "update app.player set merged_into = '$(sp 1)' where id = '$(sp 8)'" >/dev/null
[ "$(an $A 4430 $TKD "$(sp 9)" true 1)|$(an $A 4431 $TKD "$(sp 9)" false 1)" = "candidate_invalid|ok" ] || fail "same person: confirmed a candidate no longer returned"
# The candidate's person already has a Squad entry in this Season (through an alias): refused.
[ "$(an $A 4432 $TKD "$(sp 11)" true 1)" = candidate_invalid ] || fail "same person: merged into a person already in this Season"
# The suggestion names an alias of the Player itself.
[ "$(an $A 4433 $TKD "$(sp 15)" true 1)" = candidate_invalid ] || fail "same person: merged into its own alias"
# Approve waits for the questions.
[ "$(tc $A "approve_team('$(cmd 4434)', '$TKD')")" = same_person_pending ] || fail "same person: approved with a question pending"
q "update app.player set same_as = null where id in ('$(sp 11)', '$(sp 15)')" >/dev/null
[ "$(tc $A "approve_team('$(cmd 4435)', '$TKD')")" != same_person_pending ] || fail "same person: approve still blocked"
# Erase reaches the root and its aliases; remove keeps a root that has aliases.
[ "$(an $B 4436 $TKD "$(sp 13)" true 1)" = not_authorized ] || fail "leak: another Organiser answered"
[ "$(tc $A "erase_player_personal_data('$(cmd 4437)', '$TKD', '$(sp 13)', 1)")|$(q "select count(*) from app.player where id in ('$(sp 13)', '$(sp 14)') and date_of_birth is not null")" = "ok|0" ] || fail "same person: erase left a merged row's personal data"
[ "$(tc $A "remove_player('$(cmd 4438)', '$TKD', '$(sp 13)', $(q "select version from app.player where id='$(sp 13)'"))")|$(q "select count(*) from app.player where id in ('$(sp 13)', '$(sp 14)')")" = "ok|2" ] || fail "same person: remove_player failed or dropped a root that has aliases"
# Top scorers count the alias under the root; a replay with the alias id would find the row.
SPM=54111111-0000-4000-8000-0000000004f7
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values ('$SPM', '$TP', '$SP2', 'group', 'Group A', 1, '$TKB', '47111111-0000-4000-8000-0000000004fa', 'scheduled');
   insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id, own_goal) values
   (gen_random_uuid(), '$TP', '$SP2', '$SPM', 'goal', 1, 1, now(), '$TKB', '$(sp 4)', false), (gen_random_uuid(), '$TP', '$SP2', '$SPM', 'goal', 1, 2, now(), '$TKB', '$(sp 1)', false),
   (gen_random_uuid(), '$TP', '$SP2', '$SPM', 'goal', 1, 3, now(), '$TKB', '$(sp 5)', false)" >/dev/null
[ "$(as $A "select coalesce(string_agg(player_id||'='||goals, ',' order by goals desc), '-') from app.season_top_scorers('$SP2')")" = "$(sp 4)=2,$(sp 5)=1" ] || fail "same person: top scorers not counted per person, or not the Player in this Season's Squad"
[ "$(as $B "select count(*) from app.season_top_scorers('$SP2')")" = 0 ] || fail "leak: top scorers"
# The next Season uses the surviving Player: SP2 finished, SP3 gets KTM's Squad with the root id.
SP3=21111111-0000-4000-8000-0000000001b2
q "update app.season set status='started' where id='$SP2'; update app.season set status='finished' where id='$SP2';
   insert into app.season (id, tournament_id, number, status) values ('$SP3', '$TP', 3, 'setup'); update app.season set status='registration' where id='$SP3'" >/dev/null
r=$(as $A "select app.add_returning_teams('$(cmd 4421)', '$SP3', '[{\"from_team_id\":\"$TKB\",\"team_id\":\"47111111-0000-4000-8000-0000000004f8\",\"link_id\":\"67111111-0000-4000-8000-0000000004f9\",\"token_hash\":\"$(hash same-person-3)\"}]'::jsonb)")
[ "$(q "select (r->>'ok') from (select '$r'::jsonb r) x")|$(q "select string_agg(player_id::text, ',' order by shirt_number) from app.squad_entry where team_id='47111111-0000-4000-8000-0000000004f8'")" = "true|$(sp 1),$(sp 5),$(sp 6)" ] || fail "same person: returning Team did not copy the root Player: $r"
out=$(as anon "select app.suggest_same_person('$(cmd 4422)', '$TKB', '$(sp 4)', null)" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute suggest_same_person: $out"
out=$(as anon "select app.answer_same_person('$(cmd 4423)', '$TKB', '$(sp 4)', true, 1)" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute answer_same_person: $out"

# --- Player history (Story 6.4). Ramesh = sp1 (root, FSW in SP1) and sp4 (alias, KTM in SP2); SP3 holds the root again for KTM. Season 1: 3 goals, 1 own goal, 1 Man of the
# Match, Player of the Tournament. Season 2: 2 goals counted earlier, plus 1 assist, 1 yellow, 1 Fair Player; a deleted goal, an own goal and an unknown scorer count for nobody.
SPM1=54111111-0000-4000-8000-0000000004fd
ev() { echo "(gen_random_uuid(), '$TP', '$1', '$2', '$3', 1, $4, now(), '$5', $6, $7, $8, $9)"; }
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status, mom_player_id) values ('$SPM1', '$TP', '$SP1', 'group', 'Group A', 1, '$TF', '$TKA', 'scheduled', '$(sp 1)');
   update app.match set fair_player_id = '$(sp 4)' where id = '$SPM';
   insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id, own_goal, assist_id, card) values
   $(ev $SP1 $SPM1 goal 1 $TF "'$(sp 1)'" false null null), $(ev $SP1 $SPM1 goal 2 $TF "'$(sp 1)'" false null null), $(ev $SP1 $SPM1 goal 3 $TF "'$(sp 1)'" false null null),
   $(ev $SP1 $SPM1 goal 4 $TF "'$(sp 1)'" true null null), $(ev $SP2 $SPM goal 4 $TKB "'$(sp 5)'" false "'$(sp 4)'" null),
   $(ev $SP2 $SPM card 5 $TKB "'$(sp 4)'" false null "'yellow'"), $(ev $SP2 $SPM goal 6 $TKB null false null null), $(ev $SP2 $SPM goal 7 $TKB "'$(sp 4)'" true "'$(sp 4)'" null);
   insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id, deleted_at) values
   (gen_random_uuid(), '$TP', '$SP2', '$SPM', 'goal', 1, 8, now(), '$TKB', '$(sp 1)', now());
   insert into app.season_awards (tournament_id, season_id, award, player_id) values ('$TP', '$SP1', 'player_of_tournament', '$(sp 1)')" >/dev/null
ph() { as "$1" "select coalesce(string_agg(concat_ws('/', season_number, team_code, goals, assists, yellow_cards, red_cards, mom, fair_player, nullif(array_to_string(awards, '+'), '')), ' ' order by season_number desc), 'none') from app.player_history('$2')"; }
want="3/KTM/0/0/0/0/0/0 2/KTM/2/1/1/0/0/1 1/FSW/3/0/0/0/1/0/player_of_tournament"
[ "$(ph $A $(sp 1))" = "$want" ] || fail "history: root rows: $(ph $A $(sp 1))"
GR=f1111111-0000-4000-8000-0000000004fe LGR=67111111-0000-4000-8000-0000000004f9 # the returning Team's own link
q "insert into auth.users (id, is_anonymous) values ('$GR', true);
   insert into app.registration_grant (id, link_id, team_id, season_id, tournament_id) values ('$GR', '$LGR', '47111111-0000-4000-8000-0000000004f8', '$SP3', '$TP')" >/dev/null
[ "$(ph $A $(sp 4))|$(ph $GR $(sp 4))|$(ph $GR $(sp 1))" = "$want|$want|$want" ] || fail "history: alias or manager of the latest Season's Team"
[ "$(ph $GP $(sp 1))|$(ph $GP $(sp 4))" = "none|none" ] || fail "leak: an earlier Season's link read history"
[ "$(ph $A $(sp 6))" = "3/KTM/0/0/0/0/0/0 2/KTM/0/0/0/0/0/0" ] || fail "history: a Player with no matches"
# Leaks: a manager of another Team's Player, another Tournament's Organiser or manager, anon.
[ "$(ph $GR $(sp 2))|$(ph $GR $(sp 3))|$(ph $B $(sp 1))|$(ph $GQ $(sp 4))|$(ph $A $(sp 7))|$(ph $B $(sp 7))" = "none|none|none|none|none|none" ] || fail "leak: player_history"
out=$(as anon "select * from app.player_history('$(sp 1)')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute player_history: $out"
[ "$(q "select string_agg(a, ',' order by a) from (select unnest(proargnames) a from pg_proc where proname='player_history') x where a in ('photo_path','date_of_birth','given_by','name','document_number','player_id')")" = "" ] || fail "history: exposes personal columns"

# 0045 goes last, twice, after every other check (those count rows across all Tournaments, and the earlier files narrow match_event.kind again on a second
# pass, which copied missed penalties would violate).
all_rows() { psql -c "select (select count(*) from app.tournament) + (select count(*) from app.team) + (select count(*) from app.match) + (select count(*) from app.match_event) + (select count(*) from app.player) + (select count(*) from app.activity_log)"; }
rows_before=$(all_rows)
for pass in 1 2; do
  f=$dir/0045_copy_tsl_season_1.sql
  if [ $pass = 1 ]; then  # Story 6.5 refusals: nothing is inserted
    out=$({ echo "begin; alter table public.matches rename to matches_hold;"; copy_sql; echo "rollback;"; } | noticing 2>&1) || fail "copy: no legacy tables is an error: $out"
    [[ $out == *"No legacy tables"* ]] || fail "copy: no legacy tables is not said: $out"
    out=$(copy_sql PUT-YOUR-EMAIL-HERE | noticing 2>&1) && fail "copy: the placeholder email ran"
    [[ $out == *"Set tsl.owner_email"* ]] || fail "copy: placeholder message: $out"
    out=$(copy_sql nobody@example.test | noticing 2>&1) && fail "copy: an unknown email ran"
    [[ $out == *"No account with that email"* ]] || fail "copy: unknown email message: $out"
    [ "$(tsl_count)" = 0 ] || fail "copy: a refused run inserted a Tournament"
    [ "$(all_rows)" = "$rows_before" ] || fail "copy: a refused run inserted rows"
  else
    copy_before=$(tsl_rows)
  fi
  copy_sql | psql >/dev/null || fail "pass $pass: $(basename "$f") did not apply"
  [ $pass = 1 ] || [ "$(tsl_rows)" = "$copy_before" ] || fail "copy: running it again changed rows: $copy_before -> $(tsl_rows)"
done

# --- Overlay state (Story 7.1). TO (A organises it; B does not) has SO (started): OA v OB in OM1 (live, on air), OA v OC in OM2 (scheduled, kick-off set), OB v OC in OM3 (live).
# No paid_season row: state is {}. The founder's grant fills it, broadcasts it and shows in the Activity log. Direct writes as postgres stand in for the commands (the 4.x checks above cover those).
TO=a0460000-0000-4000-8000-000000000001 SO=a0460000-0000-4000-8000-000000000002 SO2=a0460000-0000-4000-8000-000000000003
OA=a0460000-0000-4000-8000-0000000000a1 OB=a0460000-0000-4000-8000-0000000000a2 OC=a0460000-0000-4000-8000-0000000000a3
OM1=a0460000-0000-4000-8000-0000000000b1 OM2=a0460000-0000-4000-8000-0000000000b2 OM3=a0460000-0000-4000-8000-0000000000b3 OSP=a0460000-0000-4000-8000-0000000000c1 OR1=a0470000-0000-4000-8000-0000000000d1 OR2=a0470000-0000-4000-8000-0000000000d2 OR3=a0470000-0000-4000-8000-0000000000d3
q "insert into app.tournament (id, name) values ('$TO', 'Overlay Cup');
   insert into app.organiser_membership (tournament_id, user_id) values ('$TO', '$A');
   insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time) values ('$SO', '$TO', 1, 'started', 2, 2, 2, 20, false);
   insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
     ('$OA', '$TO', '$SO', 'Ov A FC', 'OVA', '#ff0000', 'approved'), ('$OB', '$TO', '$SO', 'Ov B FC', 'OVB', '#0000ff', 'approved'), ('$OC', '$TO', '$SO', 'Ov C FC', 'OVC', '#00ff00', 'approved');
   insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status, kick_off) values
     ('$OM1', '$TO', '$SO', 'group', 'Group A', 1, '$OA', '$OB', 'scheduled', null), ('$OM2', '$TO', '$SO', 'group', 'Group A', 2, '$OA', '$OC', 'scheduled', '2030-01-01 10:00+00'),
     ('$OM3', '$TO', '$SO', 'group', 'Group A', 3, '$OB', '$OC', 'scheduled', null);
   update app.match set status = 'live', clock = '{\"running\": true, \"anchor_at\": \"2030-01-01T09:00:00Z\", \"elapsed_ms\": 5000, \"period\": 1, \"interval\": false}' where id = '$OM1';
   update app.match set status = 'live' where id = '$OM3';
   insert into app.live_state (tournament_id, on_air_match_id) values ('$TO', '$OM1');
   insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id) values (gen_random_uuid(), '$TO', '$SO', '$OM1', 'goal', 1, 1, now(), '$OA')" >/dev/null
ovs() { q "select state from app.overlay_state where tournament_id='$TO'"; }
ovk() { q "select key from app.overlay_state where tournament_id='$TO'"; }
sent() { q "select count(*) from realtime.sent where topic = 'overlay:$(ovk)'"; }
# A row for every Tournament; keys are at least 43 characters and differ.
[ "$(q "select (select count(*) from app.tournament) = (select count(*) from app.overlay_state) and (select count(distinct key) from app.overlay_state) = (select count(*) from app.overlay_state)
  and (select min(length(key)) >= 43 from app.overlay_state)")" = t ] || fail "overlay: a row per Tournament with its own long key"
[ "$(q "select app.season_allows('$SO', 'overlay')|| '|' || coalesce(app.season_allows('$SO', 'edit_description'), 'null')")" = 'not_paid|null' ] || fail "overlay: unpaid gate"
# Unpaid: nothing in state, nothing broadcast.
[ "$(ovs)|$(sent)" = '{}|0' ] || fail "overlay: unpaid state is not {}: $(ovs)"
[ "$(as $A "select app.overlay_link('$TO')->>'paid'")" = false ] || fail "overlay: unpaid link says paid"
# Grant (the founder's SQL Editor snippet): same transaction fills state, broadcasts, and the Activity log names it.
q "insert into app.entitlement (season_id, kind, source) select s.id, 'paid_season', 'complimentary' from app.season s join app.tournament t on t.id = s.tournament_id
   where t.name = 'Overlay Cup' and s.number = 1" >/dev/null
[ "$(q "select tournament_id from app.entitlement where season_id = '$SO'")" = $TO ] || fail "overlay: entitlement tournament not set from the Season"
[ "$(q "select string_agg(k, ',' order by k) from jsonb_object_keys((select state from app.overlay_state where tournament_id='$TO')) k")" = 'ads,branding,layout,lineups,match,next_fixture,power_play,scene,sponsor,sponsors' ] \
  || fail "overlay: state keys: $(ovs)"
[ "$(q "select string_agg(k, ',' order by k) from jsonb_object_keys((select state->'match' from app.overlay_state where tournament_id='$TO')) k")" = 'away,clock,fouls,goals,home,id,label,moments,pens,period,periods,rules,score,status,timeouts' ] \
  || fail "overlay: match keys"
[ "$(q "select concat_ws('|', state#>>'{match,home,code}', state#>>'{match,home,kit}', state#>>'{match,away,code}', state#>>'{match,score,home}', state#>>'{match,score,away}',
   state#>>'{match,period}', state#>>'{match,clock,running}', state#>>'{match,clock,elapsed_ms}', state#>>'{match,clock,anchor_at}', state#>>'{next_fixture,home}', state#>>'{next_fixture,away}',
   state#>>'{branding,primary}', state#>>'{branding,template}') from app.overlay_state where tournament_id='$TO'")" \
  = 'OVA|#ff0000|OVB|1|0|1|true|5000|2030-01-01T09:00:00Z|OVA|OVC|#0a1a3f|classic' ] || fail "overlay: filled state: $(ovs)"
[ "$(q "select count(*) || '|' || min(event) || '|' || bool_or(private)::text from realtime.sent where topic = 'overlay:$(ovk)'")|$(q "select payload = (select state from app.overlay_state where tournament_id='$TO') from realtime.sent where topic = 'overlay:$(ovk)' order by id desc limit 1")" \
  = "$(sent)|state|true|t" ] || fail "overlay: broadcast topic or payload"
[ "$(sent)" -ge 1 ] || fail "overlay: grant sent nothing"
[ "$(as $A "select who||'|'||op from app.activity_view where tournament_id='$TO' and table_name='entitlement'")" = 'Complimentary grant|insert' ] || fail "overlay: grant not named in the Activity log"
[ "$(as $A "select app.overlay_link('$TO')->>'paid'")" = true ] || fail "overlay: paid link"
# A goal changes the score and broadcasts in the same transaction; fouls and timeouts count the current period's undeleted events.
n=$(sent)
q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id) values (gen_random_uuid(), '$TO', '$SO', '$OM1', 'goal', 1, 2, now(), '$OB')" >/dev/null
[ "$(q "select state#>>'{match,score,home}' || '-' || (state#>>'{match,score,away}') from app.overlay_state where tournament_id='$TO'")|$(( $(sent) - n ))" = '1-1|1' ] || fail "overlay: goal score or broadcast"
q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, deleted_at) values
     (gen_random_uuid(), '$TO', '$SO', '$OM1', 'foul', 1, 3, now(), '$OA', null), (gen_random_uuid(), '$TO', '$SO', '$OM1', 'foul', 1, 4, now(), '$OA', null),
     (gen_random_uuid(), '$TO', '$SO', '$OM1', 'foul', 1, 5, now(), '$OA', now()), (gen_random_uuid(), '$TO', '$SO', '$OM1', 'foul', 2, 6, now(), '$OA', null),
     (gen_random_uuid(), '$TO', '$SO', '$OM1', 'foul', 1, 7, now(), '$OB', null), (gen_random_uuid(), '$TO', '$SO', '$OM1', 'timeout', 1, 8, now(), '$OB', null)" >/dev/null
[ "$(q "select (state#>'{match,fouls}')::text || (state#>'{match,timeouts}')::text from app.overlay_state where tournament_id='$TO'")" = '{"away": 1, "home": 2}{"away": 1, "home": 0}' ] || fail "overlay: fouls and timeouts: $(ovs)"
# Story 7.2 (0047): status and rules ride on the match; a Format without rules has them all null and no power play, even after a red card.
pp() { q "select coalesce(state->'power_play', 'null'::jsonb) from app.overlay_state where tournament_id='$TO'"; }
[ "$(q "select concat_ws('|', state#>>'{match,status}', state#>>'{match,periods}', coalesce(state#>>'{match,rules,foul_warning}', 'n'), coalesce(state#>>'{match,rules,timeouts_per_period}', 'n'),
   coalesce(state#>>'{match,rules,power_play_minutes}', 'n')) from app.overlay_state where tournament_id='$TO'")" = 'live|2|n|n|n' ] || fail "overlay: status or empty rules: $(ovs)"
q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, card, clock_ms) values
   ('$OR1', '$TO', '$SO', '$OM1', 'card', 2, 3, now(), '$OB', 'red', 180000)" >/dev/null
[ "$(pp)" = null ] || fail "overlay: power play without a rule: $(pp)"
q "update app.season set foul_warning = 5, timeouts_per_period = 1, power_play_minutes = 2 where id = '$SO'" >/dev/null
# A red card with no clock_ms has no known start: no power play.
q "update app.match_event set clock_ms = null where id = '$OR1'" >/dev/null
[ "$(pp)" = null ] || fail "overlay: power play from a red with no clock_ms: $(pp)"
q "update app.match_event set clock_ms = 180000 where id = '$OR1'" >/dev/null
[ "$(q "select (state#>'{match,rules}')::text from app.overlay_state where tournament_id='$TO'")" = '{"foul_warning": 5, "power_play_minutes": 2, "timeouts_per_period": 1}' ] || fail "overlay: rules: $(ovs)"
[ "$(pp)" = '{"short": "away", "end_ms": 300000, "period": 2, "start_ms": 180000}' ] || fail "overlay: red card power play: $(pp)"
q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, clock_ms) values
   ('$OR2', '$TO', '$SO', '$OM1', 'goal', 2, 4, now(), '$OA', 240000)" >/dev/null
[ "$(pp)" = null ] || fail "overlay: opponent goal did not end the power play: $(pp)"
q "update app.match_event set deleted_at = now() where id = '$OR2'" >/dev/null
[ "$(pp)" != null ] || fail "overlay: deleting the goal should bring the power play back"
# A same-period opponent goal with no clock_ms counts as later and ends it.
q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id) values
   ('$OR3', '$TO', '$SO', '$OM1', 'goal', 2, 5, now(), '$OA')" >/dev/null
[ "$(pp)" = null ] || fail "overlay: opponent goal with no clock_ms did not end the power play: $(pp)"
q "update app.match_event set deleted_at = now() where id = '$OR3'" >/dev/null
q "update app.match_event set deleted_at = now() where id = '$OR1'" >/dev/null
[ "$(pp)" = null ] || fail "overlay: deleting the card left a power play: $(pp)"
q "update app.season set foul_warning = null, timeouts_per_period = null, power_play_minutes = null where id = '$SO'" >/dev/null
# Scene override and the Sponsor pop-up; the link (key) never changes.
k=$(ovk)
OSP2=a0480000-0000-4000-8000-0000000000c2
q "insert into app.sponsor (id, tournament_id, season_id, logo_path, caption, sort, ad_paths) values ('$OSP', '$TO', '$SO', '$TO/logo.png', 'Big Sponsor', 1, array['$TO/ad1.png', '$TO/ad2.png']),
     ('$OSP2', '$TO', '$SO', '$TO/logo2.png', 'First Sponsor', 0, array['$TO/ad3.png']);
   update app.live_state set popup_sponsor_id = '$OSP' where tournament_id = '$TO'" >/dev/null
[ "$(q "select coalesce(state->'sponsor', 'null'::jsonb)::text from app.overlay_state where tournament_id='$TO'")" = null ] || fail "overlay: a pop-up with no popup_until: $(ovs)"
q "update app.live_state set popup_sponsor_id = null where tournament_id = '$TO'" >/dev/null

# --- Scenes (Story 7.3, 0048), through the real commands. OM1 is on air at period 1, clock running; A scores it for now.
scn() { q "select state->>'scene' from app.overlay_state where tournament_id='$TO'"; }
mver() { q "select version from app.match where id='$1'"; }
ssc() { tc "$1" "set_scene('$(cmd "$2")', '$SO', '$3')"; }
lsc() { as "$1" "select coalesce(app.live_scene('$SO'), 'null')"; }
np() { tc "$1" "next_period('$(cmd "$2")', '$SO', '$OM1', $(mver $OM1))"; }
q "update app.match set scoring_device = '$A' where id = '$OM1'" >/dev/null
[ "$(scn)|$(lsc $A)" = 'score_bug|auto' ] || fail "scene: a live period is the score bug: $(scn)"
[ "$(q "select string_agg(x, ',' order by n) from jsonb_array_elements_text((select state->'ads' from app.overlay_state where tournament_id='$TO')) with ordinality t(x, n)")" = "$TO/ad3.png,$TO/ad1.png,$TO/ad2.png" ] \
  || fail "scene: ads in Sponsor order: $(ovs)"
[ "$(q "select state#>>'{next_fixture,home_name}' || ' v ' || (state#>>'{next_fixture,away_name}') from app.overlay_state where tournament_id='$TO'")" = 'Ov A FC v Ov C FC' ] || fail "scene: next fixture names"
# Override: holds until Auto; it is logged; a bad scene changes nothing; an unknown one is scene_invalid.
[ "$(ssc $A 4801 starting_soon)|$(scn)|$(lsc $A)" = 'ok|starting_soon|starting_soon' ] || fail "scene: override starting_soon: $(scn)"
[ "$(as $A "select count(*) from app.activity_view where command_id = '$(cmd 4801)' and table_name = 'live_state'")" = 1 ] || fail "scene: the change is not in the Activity log"
[ "$(ssc $A 4802 bogus)|$(ssc $A 4803 '')|$(scn)" = 'scene_invalid|scene_invalid|starting_soon' ] || fail "scene: an unknown scene was accepted"
[ "$(ssc $A 4804 auto)|$(scn)|$(lsc $A)" = 'ok|score_bug|auto' ] || fail "scene: Auto"
[ "$(ssc $A 4805 break)|$(scn)|$(ssc $A 4805 break)" = 'ok|break|ok' ] || fail "scene: break (and a replay)"
[ "$(q "select count(*) from app.activity_log where command_id = '$(cmd 4805)' and table_name = 'live_state'")" = 1 ] || fail "scene: a replay logged twice"
# Reset: an override lasts until the next period change. Override score_bug, half-time starts: Auto rules (break) apply, live_scene is Auto again.
[ "$(ssc $A 4806 score_bug)|$(scn)" = 'ok|score_bug' ] || fail "scene: override score_bug"
[ "$(np $A 4807)|$(scn)|$(lsc $A)|$(q "select state#>>'{match,clock,interval}' from app.overlay_state where tournament_id='$TO'")" = 'ok|break|auto|true' ] || fail "scene: half-time did not reset to Auto: $(scn)"
# Undo half-time: the clock leaves the interval running, the divider is gone, the Overlay is the score bug. Resuming adds the 10 seconds spent in half-time.
q "update app.match set clock = jsonb_set(clock, '{anchor_at}', to_jsonb(now() - interval '10 seconds')) where id='$OM1'" >/dev/null
[ "$(tc $A "undo_period('$(cmd 4808)', '$SO', '$OM1', $(mver $OM1), true)")|$(scn)|$(q "select clock->>'running' || (clock->>'interval') || (clock->>'period') || ((clock->>'elapsed_ms')::int between 14900 and 17000) from app.match where id='$OM1'")|$(q "select count(*) from app.match_event where match_id='$OM1' and kind='period_end' and deleted_at is null")" = 'ok|score_bug|truefalse1true|0' ] \
  || fail "scene: undo half-time: $(scn)"
[ "$(q "select scene_override is null from app.live_state where tournament_id='$TO'")|$(ssc $A 4809 score_bug)|$(ssc $A 4810 auto)" = 't|ok|ok' ] || fail "scene: undo left an override"
[ "$(tc $A "undo_period('$(cmd 4811)', '$SO', '$OM1', $(mver $OM1), true)")" = clock_invalid ] || fail "scene: undo outside an interval"
[ "$(tc $A "undo_period('$(cmd 4812)', '$SO', '$OM1', 1, true)")" = version_conflict ] || fail "scene: undo with a stale version"
[ "$(tc $B "undo_period('$(cmd 4813)', '$SO', '$OM1', $(mver $OM1), true)")" = not_authorized ] || fail "leak: another Organiser undid a period"
out=$(as anon "select app.undo_period('$(cmd 4814)', '$SO', '$OM1', 1, true)" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "anon: can execute undo_period: $out"
# Resume: half-time, then the second half is the score bug again; the override of the half is gone.
[ "$(np $A 4815)|$(scn)|$(np $A 4816)|$(scn)" = 'ok|break|ok|score_bug' ] || fail "scene: half-time then resume"
# Who may change the scene: an Organiser, or the phone scoring the On-air Match; not another Match's phone, a revoked phone, another Tournament, anon.
SCA=a0480000-0000-4000-8000-0000000000e1 SCB=a0480000-0000-4000-8000-0000000000e2 SCR=a0480000-0000-4000-8000-0000000000e3
q "insert into auth.users (id, is_anonymous) values ('$SCA', true), ('$SCB', true), ('$SCR', true);
   insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at, revoked_at) values
   ('$TO', '$SO', '$SCA', 'Pitch phone', 'approved', repeat('0', 64), now() + interval '1 hour', null), ('$TO', '$SO', '$SCB', 'Other phone', 'approved', repeat('0', 64), now() + interval '1 hour', null),
   ('$TO', '$SO', '$SCR', 'Old phone', 'revoked', repeat('0', 64), now() + interval '1 hour', now() - interval '2 hours');
   update app.match set scoring_device = '$SCA' where id = '$OM1'; update app.match set scoring_device = '$SCB' where id = '$OM3'" >/dev/null
[ "$(ssc $SCA 4817 break)|$(scn)|$(lsc $SCA)" = 'ok|break|break' ] || fail "scene: the scoring phone could not set the scene: $(scn)"
[ "$(ssc $SCB 4818 starting_soon)|$(lsc $SCB)|$(ssc $SCR 4819 starting_soon)|$(lsc $SCR)|$(ssc $B 4820 starting_soon)|$(lsc $B)|$(scn)" = 'not_scoring_device|null|not_authorized|null|not_authorized|null|break' ] \
  || fail "leak: set_scene or live_scene: $(ssc $SCB 4818 starting_soon)|$(lsc $SCB)|$(ssc $SCR 4819 starting_soon)|$(lsc $SCR)|$(ssc $B 4820 starting_soon)|$(lsc $B)|$(scn)"
for stmt in "select app.set_scene('$(cmd 4821)', '$SO', 'break')" "select app.live_scene('$SO')"; do
  out=$(as anon "$stmt" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "anon: ran: $stmt: $out"
done
[ "$(q "select count(*) from app.command_result where command_id in ('$(cmd 4818)', '$(cmd 4819)', '$(cmd 4820)') and result->>'ok' = 'true'")" = 0 ] || fail "scene: a refused command succeeded"
[ "$(ssc $A 4822 auto)|$(lsc $A)" = 'ok|auto' ] || fail "scene: the Organiser clears a phone's override"
# Full time: finished is break, with no override.
[ "$(tc $SCA "end_match('$(cmd 4823)', '$SO', '$OM1', $(mver $OM1))")|$(scn)|$(q "select state#>>'{match,status}' from app.overlay_state where tournament_id='$TO'")" = 'ok|break|finished' ] || fail "scene: full time is not break: $(scn)"
# Nothing on air: starting soon names the next Fixture (Teams and kick-off). An On-air Match not yet started is announced itself. With none scheduled, none.
q "update app.live_state set on_air_match_id = null where tournament_id = '$TO'" >/dev/null
[ "$(scn)|$(q "select concat_ws('|', state#>>'{next_fixture,home_name}', state#>>'{next_fixture,away_name}', state#>>'{next_fixture,kickoff_at}') from app.overlay_state where tournament_id='$TO'")" = 'starting_soon|Ov A FC|Ov C FC|2030-01-01T10:00:00+00:00' ] \
  || fail "scene: no On-air Match: $(ovs)"
q "update app.live_state set on_air_match_id = '$OM2' where tournament_id = '$TO'" >/dev/null
[ "$(scn)|$(q "select (state#>>'{next_fixture,home_name}') || (state#>>'{match,period}') from app.overlay_state where tournament_id='$TO'")" = 'starting_soon|Ov A FC0' ] || fail "scene: an unstarted On-air Match: $(ovs)"
q "update app.live_state set on_air_match_id = null where tournament_id = '$TO'; update app.match set status = 'live' where id = '$OM2'" >/dev/null
[ "$(scn)|$(q "select state->'next_fixture' from app.overlay_state where tournament_id='$TO'")" = 'none|null' ] || fail "scene: nothing next is not none: $(ovs)"
q "update app.live_state set on_air_match_id = '$OM1' where tournament_id = '$TO'" >/dev/null
# --- 0059 (UX-4): a manual scene resets when the On-air Match changes; re-showing the same Match keeps it.
q "update app.live_state set on_air_match_id = '$OM1', scene_override = null where tournament_id = '$TO'" >/dev/null
[ "$(ssc $A 5901 break)|$(lsc $A)" = 'ok|break' ] || fail "0059: set a manual scene"
q "update app.live_state set on_air_match_id = '$OM1' where tournament_id = '$TO'" >/dev/null
[ "$(lsc $A)" = break ] || fail "0059: the same On-air Match lost its manual scene"
q "update app.live_state set on_air_match_id = '$OM2' where tournament_id = '$TO'" >/dev/null
[ "$(q "select coalesce(scene_override, 'null') || '|' || coalesce(scene_stamp, 'null') from app.live_state where tournament_id = '$TO'")|$(lsc $A)" = 'null|null|auto' ] \
  || fail "0059: a new On-air Match kept the old manual scene: $(lsc $A)"
[ "$(scn)" != break ] || fail "0059: the Overlay still shows the old manual scene: $(ovs)"
# --- Sponsor ticker and ad pop-up (Story 7.4, 0049), through the real commands. SCA scores the On-air Match OM1 again; A is an Organiser.
q "update app.match set scoring_device = '$SCA' where id = '$OM1'; update app.live_state set on_air_match_id = '$OM1', scene_override = null where tournament_id = '$TO'" >/dev/null
sad() { tc "$1" "show_ad('$(cmd "$2")', '$SO', '$3', ${4:-10})"; }
pop() { q "select coalesce(state->'sponsor', 'null'::jsonb) from app.overlay_state where tournament_id='$TO'"; }
[ "$(q "select string_agg(x->>'caption', ',' order by n) from jsonb_array_elements((select state->'sponsors' from app.overlay_state where tournament_id='$TO')) with ordinality t(x, n)")" = 'First Sponsor,Big Sponsor' ] \
  || fail "ticker: Sponsors in order: $(ovs)"
[ "$(q "select (state->'sponsors'->0)::text from app.overlay_state where tournament_id='$TO'")" = "{\"caption\": \"First Sponsor\", \"logo_path\": \"$TO/logo2.png\"}" ] || fail "ticker: Sponsor keys"
[ "$(sad $A 4901 $OSP)|$(q "select (state->'sponsor'->>'caption') || '|' || (state->'sponsor'->>'ad_path') || '|' || ((state->'sponsor'->>'until')::timestamptz between now() + interval '8 seconds' and now() + interval '11 seconds') from app.overlay_state where tournament_id='$TO'")" \
  = "ok|Big Sponsor|$TO/ad1.png|true" ] || fail "show_ad: state: $(pop)"
[ "$(as $A "select count(*) from app.activity_view where command_id = '$(cmd 4901)' and table_name = 'live_state'")" = 1 ] || fail "show_ad: not in the Activity log"
# A new ad replaces the current one; a Sponsor with no ad image has a null ad_path.
q "insert into app.sponsor (id, tournament_id, season_id, logo_path, caption, sort) values ('a0490000-0000-4000-8000-0000000000c3', '$TO', '$SO', '$TO/logo3.png', 'No Ad Sponsor', 2)" >/dev/null
[ "$(sad $A 4902 $OSP2 30)|$(q "select state->'sponsor'->>'caption' from app.overlay_state where tournament_id='$TO'")|$(sad $A 4903 a0490000-0000-4000-8000-0000000000c3)|$(q "select concat_ws('|', state->'sponsor'->>'caption', coalesce(state->'sponsor'->>'ad_path', 'null')) from app.overlay_state where tournament_id='$TO'")" \
  = 'ok|First Sponsor|ok|No Ad Sponsor|null' ] || fail "show_ad: replace: $(pop)"
# The scoring phone may; seconds outside 1 to 60 is ad_invalid; a Sponsor of another Season is sponsor_not_found; nothing changes on a refusal.
[ "$(sad $SCA 4904 $OSP)|$(pop | grep -c "Big Sponsor")" = 'ok|1' ] || fail "show_ad: the scoring phone"
for sec in 0 61 -5; do [ "$(sad $A 49${sec#-}5 $OSP2 $sec)" = ad_invalid ] || fail "show_ad: $sec seconds"; done
[ "$(sad $A 4906 $OSP2 1)|$(sad $A 4907 $OSP2 60)" = 'ok|ok' ] || fail "show_ad: 1 and 60 seconds"
SO9=a0490000-0000-4000-8000-0000000000e9
q "insert into app.season (id, tournament_id, number, status) values ('$SO9', '$TO', 9, 'setup');
   insert into app.sponsor (id, tournament_id, season_id, logo_path, caption, sort) values ('a0490000-0000-4000-8000-0000000000c4', '$TO', '$SO9', '$TO/logo4.png', 'Other Season Sponsor', 0)" >/dev/null
[ "$(sad $A 4908 a0490000-0000-4000-8000-0000000000c4)|$(sad $A 4913 a0490000-0000-4000-8000-0000000000ff)" = 'sponsor_not_found|sponsor_not_found' ] || fail "show_ad: another Season's or an unknown Sponsor"
# A command entered 5 minutes ago (replayed late) is already expired; one entered now is not.
late() { psql <<<"begin; set local role authenticated; set local request.jwt.claims to '{\"sub\":\"$A\"}'; set local request.headers to '{\"x-entered-at\":\"$(date -u -d '-5 minutes' +%Y-%m-%dT%H:%M:%SZ)\"}';
  select case when (r->>'ok')::boolean then 'ok' else r->>'code' end from app.show_ad('$(cmd 4914)', '$SO', '$OSP2', 10) r; commit;"; }
[ "$(late)|$(q "select (state->'sponsor'->>'until')::timestamptz < now() - interval '4 minutes' from app.overlay_state where tournament_id='$TO'")" = 'ok|t' ] || fail "show_ad: a late replay is not expired: $(pop)"
q "delete from app.sponsor where season_id = '$SO9'; delete from app.season where id = '$SO9'" >/dev/null
[ "$(pop | grep -c "First Sponsor")" = 1 ] || fail "show_ad: a refusal changed the pop-up: $(pop)"
# Refused: another Match's phone, a revoked phone, another Organiser; anonymous cannot execute.
[ "$(sad $SCB 4909 $OSP)|$(sad $SCR 4910 $OSP)|$(sad $B 4911 $OSP)|$(pop | grep -c "First Sponsor")" = 'not_scoring_device|not_authorized|not_authorized|1' ] \
  || fail "leak: show_ad: $(sad $SCB 4909 $OSP)|$(sad $SCR 4910 $OSP)|$(sad $B 4911 $OSP)"
out=$(as anon "select app.show_ad('$(cmd 4912)', '$SO', '$OSP', 10)" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "anon: can execute show_ad: $out"
out=$(as anon "select app.stream_sponsors('$SO')" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "anon: can execute stream_sponsors: $out"
[ "$(q "select count(*) from app.command_result where command_id in ('$(cmd 4909)', '$(cmd 4910)', '$(cmd 4911)') and result->>'ok' = 'true'")" = 0 ] || fail "show_ad: a refused command succeeded"
# The stream menu's list: in order for an Organiser and the scoring phone; empty for the others.
sl() { as "$1" "select coalesce(string_agg(x->>'caption', ',' order by n), 'none') from jsonb_array_elements(app.stream_sponsors('$SO')) with ordinality t(x, n)"; }
[ "$(sl $A)|$(sl $SCA)|$(sl $SCB)|$(sl $SCR)|$(sl $B)" = 'First Sponsor,Big Sponsor,No Ad Sponsor|First Sponsor,Big Sponsor,No Ad Sponsor|none|none|none' ] || fail "stream_sponsors: $(sl $A)|$(sl $SCA)|$(sl $SCB)|$(sl $SCR)|$(sl $B)"
# A Season with no Sponsors: sponsors is [] and no pop-up.
q "update app.live_state set popup_until = null where tournament_id = '$TO'; delete from app.sponsor where season_id = '$SO'" >/dev/null
[ "$(q "select (state->'sponsors')::text || '|' || coalesce(state->'sponsor', 'null'::jsonb)::text from app.overlay_state where tournament_id='$TO'")" = '[]|null' ] || fail "ticker: no Sponsors: $(ovs)"

# --- Prices (Story 8.1, 0052): anyone reads the two seeded rows; no client role writes; re-running keeps the founder's figure.
[ "$(as anon "select string_agg(product || ' ' || amount_paisa || ' ' || currency, ',' order by product) from app.price")" = 'custom_template 1500000 NPR,paid_season 500000 NPR' ] || fail "price: anon seed"
[ "$(as $A "select count(*) from app.price")" = 2 ] || fail "price: authenticated cannot read"
for who in $A anon; do
  for w in "update app.price set amount_paisa = 1" "insert into app.price (product, amount_paisa, currency) values ('paid_season', 1, 'NPR')" "delete from app.price"; do
    as "$who" "$w" >/dev/null 2>&1 && fail "price: $who ran: $w"
  done
done
q "update app.price set amount_paisa = 777700 where product = 'paid_season'" >/dev/null
psql < "$dir/0052_prices.sql" || fail "price: 0052 re-run failed"
[ "$(q "select amount_paisa from app.price where product = 'paid_season'")" = 777700 ] || fail "price: re-run overwrote the founder's figure"
q "update app.price set amount_paisa = 500000 where product = 'paid_season'" >/dev/null
for bad in "('paid_season', 0, 'NPR')" "('other', 1, 'NPR')" "('paid_season', 1, 'npr')"; do
  q "insert into app.price (product, amount_paisa, currency) values $bad on conflict do nothing" >/dev/null 2>&1 && fail "price: accepted $bad"
done

# --- Season tier (Story 8.2, 0053): season_paid answers for members only; no client role writes an entitlement; an Organiser reads only their own Tournaments'.
rm_ent $SO
tier="$(as $A "select app.season_paid('$SO')")|$(as $B "select app.season_paid('$SO') is null")|$(as $A "select app.season_paid(gen_random_uuid()) is null")"
[ "$tier" = 'f|t|t' ] || fail "tier: Free Season or a non-member read: $tier"
out=$(as anon "select app.season_paid('$SO')" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "tier: anon ran season_paid: $out"
q "insert into app.entitlement (season_id, kind, source) values ('$SO', 'paid_season', 'payment')" >/dev/null
[ "$(as $A "select app.season_paid('$SO')")|$(as $A "select app.season_paid('$SO2') is null")|$(as $B "select app.season_paid('$SO') is null")" = 't|t|t' ] || fail "tier: Paid Season, another Tournament's Season or a non-member read"
[ "$(as $A "select count(*) from app.entitlement")|$(as $B "select count(*) from app.entitlement")" = '1|0' ] || fail "tier: an Organiser reads another Tournament's entitlement"
for who in $A $B $SCA $G1 anon; do
  for stmt in "insert into app.entitlement (season_id, kind, source) values ('$SO', 'paid_season', 'payment')" "update app.entitlement set source = 'payment'" "delete from app.entitlement"; do
    out=$(as $who "$stmt" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "tier: $who wrote: $stmt: $out"
  done
done
[ "$(as $SCA "select count(*) from app.entitlement")|$(as $G1 "select count(*) from app.entitlement")" = '0|0' ] || fail "tier: a Scorer device or grant reads an entitlement"
[ "$(as $SCA "select app.season_paid('$SO') is null")|$(as $G1 "select app.season_paid('$SO') is null")" = 't|t' ] || fail "tier: a Scorer device or grant reads the tier"
# SO stays Paid for the Layout block below.

# --- Layout (Story 7.5, 0050), through the real command. A is an Organiser of TO, B of another Tournament, SCA is a Scorer phone.
LAY() { printf '{"layers":{"score_bug":{"x":%s,"y":5,"w":30,"visible":true},"ticker":{"x":5,"y":20,"w":30,"visible":%s},"popup":{"x":60,"y":60,"w":30,"visible":true},"break":{"x":10,"y":10,"w":80,"visible":true},"starting_soon":{"x":10,"y":10,"w":80,"visible":true}}}' "$1" "${2:-true}"; }
sly() { tc "$1" "save_layout('$(cmd "$2")', '$TO', $3, $4)"; }
lyv() { q "select coalesce(max(version), 0) from app.overlay_layout where tournament_id = '$TO'"; }
lys() { q "select coalesce(state->'layout', 'null'::jsonb)::text from app.overlay_state where tournament_id='$TO'"; }
[ "$(lys)|$(lyv)" = 'null|0' ] || fail "layout: not null before a save: $(lys)"
n=$(sent)
[ "$(sly $A 5001 "'$(LAY 5)'::jsonb" 0)|$(lyv)|$(( $(sent) - n ))|$(q "select state->'layout' = '$(LAY 5)'::jsonb from app.overlay_state where tournament_id='$TO'")" = 'ok|1|1|t' ] || fail "layout: save: $(lys)"
[ "$(as anon "select app.overlay_by_key('$(ovk)')->'layout'->'layers'->'score_bug'->>'x'")" = 5 ] || fail "layout: not in the public state"
[ "$(as $A "select count(*) from app.activity_view where command_id = '$(cmd 5001)' and table_name = 'overlay_layout'")" = 1 ] || fail "layout: not in the Activity log"
# A stale version writes nothing and returns the conflict envelope with the current Layout.
r=$(as $A "select app.save_layout('$(cmd 5002)', '$TO', '$(LAY 40)'::jsonb, 0)")
[ "$(q "select concat_ws('|', r->>'code', r->'conflict'->>'current_version', r->'conflict'->'current'->'layout'->'layers'->'score_bug'->>'x', r->'conflict'->>'changed_by', (r->'conflict'->>'changed_at')::timestamptz is not null) from (select '$r'::jsonb r) x")" = 'version_conflict|1|5|a|t' ] || fail "layout: conflict envelope: $r"
[ "$(sly $A 5003 "'$(LAY 40)'::jsonb" 'null')|$(lyv)" = 'version_conflict|1' ] || fail "layout: a null base is not a conflict"
[ "$(sly $A 5004 "'$(LAY 12 false)'::jsonb" 1)|$(lyv)|$(q "select state#>>'{layout,layers,ticker,visible}' || (state#>>'{layout,layers,score_bug,x}') from app.overlay_state where tournament_id='$TO'")" = 'ok|2|false12' ] || fail "layout: second save: $(lys)"
# The same command id returns the stored answer and does not run twice.
[ "$(sly $A 5004 "'$(LAY 12 false)'::jsonb" 1)|$(lyv)" = 'ok|2' ] || fail "layout: a repeated command ran again"
# Invalid shapes are refused, and nothing changes.
bad() { [ "$(sly $A "$1" "$2" 2)" = layout_invalid ] || fail "layout: not refused ($3): $(sly $A "$1" "$2" 2)"; }
L=$(LAY 5)
bad 5010 "'{}'::jsonb" 'empty'
bad 5011 "'[]'::jsonb" 'array'
bad 5012 "'7'::jsonb" 'number'
bad 5013 "'${L%\}},\"extra\":1}'::jsonb" 'extra top key'
bad 5014 "'${L/\"x\":5,/\"x\":5,\"z\":1,}'::jsonb" 'extra Layer key'
bad 5015 "'${L/\"ticker\"/\"tickerr\"}'::jsonb" 'wrong Layer name'
bad 5016 "'${L/\"w\":80/\"w\":200}'::jsonb" 'w 200'
bad 5017 "'${L/\"w\":30/\"w\":4.9}'::jsonb" 'w under 5'
bad 5018 "'${L/\"x\":5,/\"x\":-1,}'::jsonb" 'x below 0'
bad 5019 "'${L/\"x\":5,/\"x\":100.5,}'::jsonb" 'x above 100'
bad 5020 "'${L/\"y\":20/\"y\":\"20\"}'::jsonb" 'y as text'
bad 5021 "'${L/\"visible\":true/\"visible\":\"yes\"}'::jsonb" 'visible as text'
bad 5022 "'${L/\"y\":20,/}'::jsonb" 'a missing key'
bad 5023 "'{\"layers\":{}}'::jsonb" 'no Layers'
bad 5024 "'{\"layers\":\"x\"}'::jsonb" 'Layers as text'
# 0087: the optional design is one of the six names (0090).
bad 87002 "'${L%\}},\"design\":\"neon\"}'::jsonb" 'an unknown design'
bad 87003 "'${L%\}},\"design\":7}'::jsonb" 'a design as a number'
bad 87004 "'${L%\}},\"design\":null}'::jsonb" 'a null design'
[ "$(q "select bool_and(app.layout_valid(jsonb_set('$L'::jsonb, '{design}', to_jsonb(d)))) from unnest(array['broadcast', 'light', 'teams', 'glass', 'maidan', 'kuna']) d")" = t ] || fail "0087, 0090: a design is refused"
bad 5032 "'${L/\"x\":5,\"y\":5,\"w\":30/\"x\":80,\"y\":5,\"w\":30}'::jsonb" 'x + w over 100'
[ "$(lyv)|$(q "select layout#>>'{layers,score_bug,x}' from app.overlay_layout where tournament_id='$TO'")" = '2|12' ] || fail "layout: a refusal changed the Layout"
# Edge values are valid: w 5 and 100, x and y 0 and 100.
[ "$(sly $A 5025 "'${L/\"w\":30/\"w\":5}'::jsonb" 2)|$(sly $A 5026 "'${L/\"x\":5,\"y\":5,\"w\":30/\"x\":95,\"y\":100,\"w\":5}'::jsonb" 3)" = 'ok|ok' ] || fail "layout: edge values refused"
# Reset: null saves null and the state follows.
[ "$(sly $A 5027 'null::jsonb' 4)|$(lyv)|$(lys)" = 'ok|5|null' ] || fail "layout: reset: $(lys)"
# Unpaid: refused, nothing written, and the state is empty until the Season is paid again.
src=$(q "select source from app.entitlement where season_id = '$SO'")
rm_ent $SO
[ "$(sly $A 5028 "'$(LAY 9)'::jsonb" 5)|$(lyv)" = 'not_paid|5' ] || fail "layout: unpaid"
q "insert into app.entitlement (season_id, kind, source) values ('$SO', 'paid_season', '$src')" >/dev/null
# Refused: another Tournament's Organiser, a Scorer phone, anonymous; nothing changes.
[ "$(sly $B 5029 "'$(LAY 9)'::jsonb" 5)|$(sly $SCA 5030 "'$(LAY 9)'::jsonb" 5)|$(lyv)" = 'not_authorized|not_authorized|5' ] || fail "layout leak: $(sly $B 5029 "'$(LAY 9)'::jsonb" 5)|$(sly $SCA 5030 "'$(LAY 9)'::jsonb" 5)"
out=$(as anon "select app.save_layout('$(cmd 5031)', '$TO', '$(LAY 9)'::jsonb, 5)" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "anon: can execute save_layout: $out"
[ "$(q "select count(*) from app.command_result where command_id in ('$(cmd 5029)', '$(cmd 5030)') and result->>'ok' = 'true'")" = 0 ] || fail "layout: a refused command succeeded"
# The table: members read their Tournament's row; nobody else; no client writes it.
[ "$(as $A "select count(*) from app.overlay_layout")|$(as $B "select count(*) from app.overlay_layout")" = '1|0' ] || fail "layout leak: rows"
for who in anon $B $A; do
  for stmt in "select count(*) from app.overlay_layout" "insert into app.overlay_layout (tournament_id, layout) values ('$TO', null)" "update app.overlay_layout set layout = null" "delete from app.overlay_layout" "select app.layout_valid('{}')"; do
    out=$(as $who "$stmt" 2>&1 || true)
    [[ $out == *"permission denied"* || ( $who != anon && $stmt == "select count(*)"* ) ]] || fail "layout leak: $who ran: $stmt: $out"
  done
done

# Branding and Team changes show; the On-air Match changes without a new link.
q "update app.tournament set brand_primary = '#112233', template = 'split' where id = '$TO'; update app.team set code = 'OVX' where id = '$OB';
   update app.live_state set on_air_match_id = '$OM3' where tournament_id = '$TO'" >/dev/null
[ "$(q "select concat_ws('|', state#>>'{branding,primary}', state#>>'{branding,template}', state#>>'{match,id}', state#>>'{match,home,code}', state#>>'{match,clock,period}', state#>>'{match,clock,running}') from app.overlay_state where tournament_id='$TO'")" \
  = "#112233|split|$OM3|OVX|0|false" ] || fail "overlay: branding, Team code or On-air change: $(ovs)"
[ "$(ovk)" = "$k" ] || fail "overlay: the key changed"
# No personal field or photo path anywhere in state.
[ "$(q "select state::text ~* 'player|photo|birth|eligib|scan' from app.overlay_state where tournament_id='$TO'")" = f ] || fail "overlay: a personal field in state"
# Reads: anon gets the row of its key, nothing for any other key; no client lists either table or runs the internals.
[ "$(as anon "select (app.overlay_by_key('$k'))->>'scene'")|$(as anon "select app.overlay_by_key('x') is null")|$(as $B "select app.overlay_by_key('$k')->>'scene'")" = 'starting_soon|t|starting_soon' ] || fail "overlay: read by key"
[ "$(as anon "select app.overlay_by_key('x') is null")" = t ] || fail "overlay: wrong key"
for who in anon $B $A; do
  for stmt in "select count(*) from app.overlay_state" "insert into app.overlay_state (tournament_id) values (gen_random_uuid())" "update app.overlay_state set state = '{}'" "delete from app.overlay_state" \
      "select app.overlay_refresh('$TO')" "select app.overlay_after()"; do
    out=$(as $who "$stmt" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "overlay leak: $who ran: $stmt: $out"
  done
done
out=$(as anon "select app.overlay_link('$TO')" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "overlay leak: anon ran overlay_link"
[ "$(as $B "select app.overlay_link('$TO') is null")" = t ] || fail "overlay leak: B got A's link"
[ "$(as $B "select count(*) from app.entitlement")|$(as $A "select count(*) from app.entitlement")" = '0|1' ] || fail "overlay leak: entitlement rows"
for who in anon $B $A; do
  for stmt in "insert into app.entitlement (season_id, kind, source) values ('$SO', 'paid_season', 'payment')" "update app.entitlement set source = 'payment'" "delete from app.entitlement"; do
    out=$(as $who "$stmt" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "overlay leak: $who wrote: $stmt: $out"
  done
done
# Gate Season: with no On-air Match it is the latest Season. A later unpaid Season takes the link and the state back.
q "insert into app.season (id, tournament_id, number, status) values ('$SO2', '$TO', 2, 'setup')" >/dev/null
[ "$(as $A "select app.overlay_link('$TO')->>'paid'")|$(q "select state ? 'match' from app.overlay_state where tournament_id='$TO'")" = 'false|t' ] || fail "overlay: latest Season in the link"
q "update app.live_state set on_air_match_id = null where tournament_id = '$TO'" >/dev/null
[ "$(ovs)" = '{}' ] || fail "overlay: no On-air Match gates on the latest Season: $(ovs)"
q "delete from app.season where id = '$SO2'; update app.live_state set on_air_match_id = '$OM1' where tournament_id = '$TO'" >/dev/null
[ "$(q "select state ? 'match' from app.overlay_state where tournament_id='$TO'")" = t ] || fail "overlay: back on air"
# Revoking the entitlement empties the state at once (and broadcasts it).
n=$(sent)
rm_ent $SO
[ "$(ovs)|$(( $(sent) - n ))|$(q "select payload from realtime.sent where topic = 'overlay:$k' order by id desc limit 1")" = '{}|1|{}' ] || fail "overlay: revoke"
# A failing broadcast never blocks the change that caused it.
q "alter function realtime.send(jsonb, text, text, boolean) rename to send_gone" >/dev/null
q "insert into app.entitlement (season_id, kind, source) values ('$SO', 'paid_season', 'payment')" >/dev/null
[ "$(q "select state ? 'match' from app.overlay_state where tournament_id='$TO'")" = t ] || fail "overlay: state not written when the broadcast fails"
q "alter function realtime.send_gone(jsonb, text, text, boolean) rename to send" >/dev/null
# A new unpaid Season with no On-air Match empties the state by itself (the Season trigger; live_state is not touched).
q "update app.live_state set on_air_match_id = null where tournament_id = '$TO'" >/dev/null
[ "$(q "select state ? 'branding' from app.overlay_state where tournament_id='$TO'")" = t ] || fail "overlay: paid latest Season, nothing on air"
q "insert into app.season (id, tournament_id, number, status) values ('$SO2', '$TO', 3, 'setup')" >/dev/null
[ "$(ovs)" = '{}' ] || fail "overlay: a new unpaid Season did not empty the state: $(ovs)"

# --- Payments (Story 8.3, 0054). A organises TO, B does not. SO2 (Season 3) and SO3 (Season 4) are unpaid. svc runs as the service role, as the Edge Function does.
SO3=a0540000-0000-4000-8000-000000000003 P1=a0540000-0000-4000-8000-0000000000a1 P2=a0540000-0000-4000-8000-0000000000a2 P3=a0540000-0000-4000-8000-0000000000a3
P4=a0540000-0000-4000-8000-0000000000a4 P5=a0540000-0000-4000-8000-0000000000a5 P6=a0540000-0000-4000-8000-0000000000a6 P7=a0540000-0000-4000-8000-0000000000a7
P8=a0540000-0000-4000-8000-0000000000a8 P9=a0540000-0000-4000-8000-0000000000a9 P10=a0540000-0000-4000-8000-0000000000aa
sp() { tc "$1" "start_payment('$(cmd "$2")', '$3', '${4:-paid_season}', '${5:-esewa}', '$6')"; }
svc() { psql <<<"begin; set local role service_role; $1; commit;"; }
pst() { q "select status from app.payment where id = '$1'"; }
ents() { q "select count(*) from app.entitlement where season_id = '$1'"; }
palog() { q "select count(*) from app.activity_log where tournament_id = '$TO' and table_name in ('payment', 'entitlement')"; }
# Start: the amount is the price's, a repeat tap gives the same row, no argument carries an amount, a bad product or provider and a non-member are refused.
[ "$(sp $A 54001 $SO2 paid_season esewa $P1)" = ok ] || fail "payment: start refused"
[ "$(q "select status || ' ' || amount_paisa || ' ' || currency || ' ' || provider || ' ' || version from app.payment where id = '$P1'")" = 'pending 500000 NPR esewa 1' ] || fail "payment: row not from the price"
[ "$(q "select pg_get_function_arguments('app.start_payment(uuid,uuid,text,text,uuid,text)'::regprocedure) ~* 'amount|currency|price'")" = f ] || fail "payment: start_payment takes an amount"
[ "$(as $A "select app.start_payment('$(cmd 54002)', '$SO2', 'paid_season', 'esewa', '$P2')->>'payment_id'")|$(q "select count(*) from app.payment where season_id = '$SO2'")" = "$P1|1" ] \
  || fail "payment: a repeat tap made a second row"
[ "$(sp $A 54003 $SO2 custom_template esewa $P2)|$(sp $A 54004 $SO2 paid_season stripe $P2)|$(sp $B 54005 $SO2 paid_season esewa $P2)" = 'payment_invalid|payment_invalid|not_authorized' ] \
  || fail "payment: bad product, provider or non-member"
out=$(as anon "select app.start_payment('$(cmd 54006)', '$SO2', 'paid_season', 'esewa', '$P2')" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "payment: anon started one: $out"
[ "$(q "select count(*) from app.payment")" = 1 ] || fail "payment: a refused start wrote a row"
# A pending payment older than 30 minutes is not reused.
q "update app.payment set created_at = now() - interval '31 minutes' where id = '$P1'" >/dev/null
[ "$(sp $A 54007 $SO2 paid_season esewa $P2)|$(pst $P2)" = 'ok|pending' ] || fail "payment: old pending reused"
q "delete from app.payment where id = '$P2'; update app.payment set created_at = now() where id = '$P1'" >/dev/null
# Wrong provider, amount, currency or a reused reference: failed, no entitlement.
svc "select app.payment_confirmed('$P1', 'khalti', 'X1', 500000, 'NPR')" >/dev/null
[ "$(pst $P1)|$(ents $SO2)" = 'failed|0' ] || fail "payment: wrong provider confirmed"
[ "$(sp $A 54008 $SO2 paid_season esewa $P3)" = ok ] || fail "payment: start after a failed one"
svc "select app.payment_confirmed('$P3', 'esewa', 'X2', 400000, 'NPR')" >/dev/null
[ "$(pst $P3)|$(ents $SO2)" = 'failed|0' ] || fail "payment: wrong amount confirmed"
[ "$(sp $A 54009 $SO2 paid_season esewa $P4)" = ok ] || fail "payment: start 4"
svc "select app.payment_confirmed('$P4', 'esewa', 'X3', 500000, 'USD')" >/dev/null
[ "$(pst $P4)|$(ents $SO2)" = 'failed|0' ] || fail "payment: wrong currency confirmed"
[ "$(q "select reason from app.activity_log where table_name = 'payment' and row_id = '$P4' and op = 'update'")" = 'Provider answer did not match the payment' ] || fail "payment: failure reason not logged"
# Pending stays pending until the provider answers; the Overlay is still empty.
[ "$(sp $A 54010 $SO2 paid_season esewa $P5)" = ok ] || fail "payment: start 5"
[ "$(pst $P5)|$(ovs)" = 'pending|{}' ] || fail "payment: pending changed the state: $(ovs)"
# Confirmed: entitlement from the payment, Overlay state filled, Activity log says "Payment".
[ "$(svc "select app.payment_confirmed('$P5', 'esewa', 'REF-1', 500000, 'NPR')->>'status'")" = confirmed ] || fail "payment: not confirmed"
[ "$(pst $P5)|$(ents $SO2)|$(q "select source from app.entitlement where season_id = '$SO2'")|$(q "select provider_ref from app.payment where id = '$P5'")" = 'confirmed|1|payment|REF-1' ] || fail "payment: confirmed row"
[ "$(q "select state ? 'branding' from app.overlay_state where tournament_id = '$TO'")" = t ] || fail "payment: Overlay state not filled"
[ "$(as $A "select string_agg(distinct who, ',') from app.activity_view where tournament_id = '$TO' and ((table_name = 'payment' and op = 'update' and row_id = '$P5') or (table_name = 'entitlement' and season_id = '$SO2'))")" = Payment ] || fail "payment: Activity log does not say Payment"
# Replay: the same reference changes nothing; another reference on a confirmed payment changes nothing.
n=$(palog); v=$(q "select version from app.payment where id = '$P5'")
[ "$(svc "select app.payment_confirmed('$P5', 'esewa', 'REF-1', 500000, 'NPR')->>'code'")" = replay ] || fail "payment: replay not recognised"
[ "$(svc "select app.payment_confirmed('$P5', 'esewa', 'REF-2', 500000, 'NPR')->>'code'")" = not_pending ] || fail "payment: second ref accepted"
svc "select app.payment_failed('$P5', 'late')" >/dev/null
[ "$(palog)|$(q "select version from app.payment where id = '$P5'")|$(pst $P5)|$(ents $SO2)" = "$n|$v|confirmed|1" ] || fail "payment: replay wrote something"
# Already Paid: refused, no row.
[ "$(sp $A 54011 $SO2 paid_season esewa $P6)|$(q "select count(*) from app.payment where id = '$P6'")" = 'already_paid|0' ] || fail "payment: already_paid"
# A changed price applies to the next payment; a reference another payment holds fails the new one.
q "insert into app.season (id, tournament_id, number, status) values ('$SO3', '$TO', 4, 'setup')" >/dev/null
q "update app.price set amount_paisa = 600000 where product = 'paid_season'" >/dev/null
[ "$(sp $A 54012 $SO3 paid_season esewa $P7)|$(q "select amount_paisa from app.payment where id = '$P7'")" = 'ok|600000' ] || fail "payment: price change not used"
svc "select app.payment_confirmed('$P7', 'esewa', 'REF-1', 600000, 'NPR')" >/dev/null
[ "$(pst $P7)|$(ents $SO3)" = 'failed|0' ] || fail "payment: a reused reference confirmed"
q "update app.price set amount_paisa = 500000 where product = 'paid_season'" >/dev/null
# payment_failed: pending only.
[ "$(sp $A 54013 $SO3 paid_season esewa $P8)" = ok ] || fail "payment: start 8"
# Another provider's pending payment is not reused; the same provider's is.
[ "$(as $A "select app.start_payment('$(cmd 54014)', '$SO3', 'paid_season', 'khalti', '$P9')->>'payment_id'")" = "$P9" ] || fail "payment: another provider's pending row reused"
[ "$(svc "select app.payment_failed('$P8', 'CANCELED')->>'status'")|$(pst $P8)|$(ents $SO3)" = 'failed|failed|0' ] || fail "payment: payment_failed"
[ "$(q "select reason from app.activity_log where table_name = 'payment' and row_id = '$P8' and op = 'update'")" = CANCELED ] || fail "payment: cancel reason not logged"
# A late correct answer for a failed payment writes nothing.
svc "select app.payment_confirmed('$P8', 'esewa', 'REF-9', 400000, 'NPR')" >/dev/null
[ "$(pst $P8)|$(ents $SO3)" = 'failed|0' ] || fail "payment: a failed payment confirmed with a wrong amount"
# An exact later answer revives a failed payment (money was taken): entitlement and confirmed.
svc "select app.payment_confirmed('$P8', 'esewa', 'REF-9', 500000, 'NPR')" >/dev/null
[ "$(pst $P8)|$(ents $SO3)" = 'confirmed|1' ] || fail "payment: a failed payment not revived by an exact answer"
# Leak: no client role runs the confirmed path or writes a payment; another Tournament reads none.
for who in anon $A $B; do
  out=$(as $who "select app.payment_confirmed('$P8', 'esewa', 'REF-9', 500000, 'NPR')" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "payment leak: $who ran payment_confirmed: $out"
  out=$(as $who "select app.payment_failed('$P8', 'x')" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "payment leak: $who ran payment_failed: $out"
  for stmt in "insert into app.payment (id, tournament_id, season_id, product, amount_paisa, currency, provider) values (gen_random_uuid(), '$TO', '$SO3', 'paid_season', 1, 'NPR', 'esewa')" "update app.payment set status = 'confirmed'" "delete from app.payment"; do
    out=$(as $who "$stmt" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "payment leak: $who wrote: $stmt: $out"
  done
done
out=$(as anon "select count(*) from app.payment" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "payment leak: anon read payments: $out"
[ "$(as $B "select count(*) from app.payment")|$(as $A "select count(*) >= 5 from app.payment")" = '0|t' ] || fail "payment leak: another Tournament reads payments"
[ "$(as $SCA "select count(*) from app.payment")|$(as $G1 "select count(*) from app.payment")" = '0|0' ] || fail "payment leak: a Scorer device or grant reads payments"
# --- Khalti (Story 8.5, 0055): the same path with provider khalti; the adapter stores Khalti's pidx as provider_ref (payment_set_ref) first.
SO4=a0540000-0000-4000-8000-000000000004 P11=a0540000-0000-4000-8000-0000000000b1 P12=a0540000-0000-4000-8000-0000000000b2 P13=a0540000-0000-4000-8000-0000000000b3
P14=a0540000-0000-4000-8000-0000000000b4
q "insert into app.season (id, tournament_id, number, status) values ('$SO4', '$TO', 5, 'setup')" >/dev/null
[ "$(sp $A 55001 $SO4 paid_season khalti $P11)" = ok ] || fail "khalti: start refused"
[ "$(svc "select app.payment_set_ref('$P11', null, 'PIDX-1')->>'ok'")|$(q "select status || ' ' || provider || ' ' || provider_ref from app.payment where id = '$P11'")" = 'true|pending khalti PIDX-1' ] || fail "khalti: pidx not stored"
for who in anon $A $B; do
  out=$(as $who "select app.payment_set_ref('$P11', 'PIDX-1', 'PIDX-X')" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "khalti leak: $who ran payment_set_ref: $out"
done
# Compare-and-set: a stale expected ref (or null once one is stored) changes nothing; the right one replaces it; an eSewa payment is never touched.
[ "$(svc "select app.payment_set_ref('$P11', null, 'PIDX-B')->>'code'")|$(q "select provider_ref from app.payment where id = '$P11'")" = 'ref_changed|PIDX-1' ] || fail "khalti: set_ref overwrote a stored pidx"
[ "$(svc "select app.payment_set_ref('$P11', 'PIDX-1', 'PIDX-1')->>'ok'")" = true ] || fail "khalti: set_ref with the right old ref refused"
[ "$(svc "select app.payment_set_ref('$P5', null, 'PIDX-E')->>'code'")|$(q "select coalesce(provider_ref, '') from app.payment where id = '$P5'")" = 'not_pending|REF-1' ] || fail "khalti: set_ref touched an eSewa payment"
# Wrong amount: failed, no entitlement. Failed ref is kept; set_ref no longer touches it.
svc "select app.payment_confirmed('$P11', 'khalti', 'PIDX-1', 400000, 'NPR')" >/dev/null
[ "$(pst $P11)|$(ents $SO4)" = 'failed|0' ] || fail "khalti: wrong amount confirmed"
[ "$(svc "select app.payment_set_ref('$P11', 'PIDX-1', 'PIDX-X')->>'code'")|$(q "select provider_ref from app.payment where id = '$P11'")" = 'not_pending|PIDX-1' ] || fail "khalti: set_ref touched a failed payment"
# Cancelled / expired: failed, no entitlement.
[ "$(sp $A 55002 $SO4 paid_season khalti $P12)" = ok ] || fail "khalti: start 12"
svc "select app.payment_set_ref('$P12', null, 'PIDX-2')" >/dev/null
svc "select app.payment_failed('$P12', 'Khalti status User canceled')" >/dev/null
[ "$(pst $P12)|$(ents $SO4)" = 'failed|0' ] || fail "khalti: cancelled payment not failed"
# Completed with the right amount: confirmed once, entitlement from the payment; a duplicate and a late set_ref change nothing.
[ "$(sp $A 55003 $SO4 paid_season khalti $P13)" = ok ] || fail "khalti: start 13"
svc "select app.payment_set_ref('$P13', null, 'PIDX-3')" >/dev/null
[ "$(svc "select app.payment_confirmed('$P13', 'khalti', 'PIDX-3', 500000, 'NPR')->>'status'")|$(pst $P13)|$(ents $SO4)" = 'confirmed|confirmed|1' ] || fail "khalti: not confirmed"
[ "$(q "select source from app.entitlement where season_id = '$SO4'")|$(as $A "select string_agg(distinct who, ',') from app.activity_view where tournament_id = '$TO' and table_name = 'entitlement' and season_id = '$SO4'")" = 'payment|Payment' ] || fail "khalti: entitlement source or actor"
n=$(palog); v=$(q "select version from app.payment where id = '$P13'")
[ "$(svc "select app.payment_confirmed('$P13', 'khalti', 'PIDX-3', 500000, 'NPR')->>'code'")" = replay ] || fail "khalti: duplicate not a replay"
svc "select app.payment_set_ref('$P13', 'PIDX-3', 'PIDX-9')" >/dev/null
[ "$(palog)|$(q "select version from app.payment where id = '$P13'")|$(q "select provider_ref from app.payment where id = '$P13'")|$(ents $SO4)" = "$n|$v|PIDX-3|1" ] || fail "khalti: duplicate wrote something"

# --- Buy a custom Template (Story 8.7, 0057). TC (A organises, B does not) has SC1 (setup, Free) and SC2 (started); TD has SD (finished). Tournament-level: no Paid tier needed.
TC=a0570000-0000-4000-8000-000000000001 SC1=a0570000-0000-4000-8000-000000000011 SC2=a0570000-0000-4000-8000-000000000012
TD=a0570000-0000-4000-8000-000000000002 SD=a0570000-0000-4000-8000-000000000021
CP1=a0570000-0000-4000-8000-0000000000a1 CP2=a0570000-0000-4000-8000-0000000000a2 CP3=a0570000-0000-4000-8000-0000000000a3 CP4=a0570000-0000-4000-8000-0000000000a4 CP5=a0570000-0000-4000-8000-0000000000a5
q "insert into app.tournament (id, name) values ('$TC', 'Custom Cup'), ('$TD', 'Done Cup');
   insert into app.organiser_membership (tournament_id, user_id) values ('$TC', '$A'), ('$TD', '$A');
   insert into app.season (id, tournament_id, number, status) values ('$SC1', '$TC', 1, 'setup'), ('$SC2', '$TC', 2, 'started'), ('$SD', '$TD', 1, 'finished')" >/dev/null
spc() { tc "$1" "start_payment('$(cmd "$2")', '$3', 'custom_template', '${4:-esewa}', '$5', $6)"; }
cents() { q "select count(*) from app.entitlement where tournament_id = '$1' and kind = 'custom_template' and season_id is null"; }
crows() { q "select count(*) from app.custom_template where tournament_id = '$1'"; }
# A brief is required (1 to 1000 characters); a non-member and anonymous are refused; a refused start writes nothing.
[ "$(spc $A 57001 $SC1 esewa $CP1 null)|$(spc $A 57002 $SC1 esewa $CP1 "'   '")|$(spc $A 57003 $SC1 esewa $CP1 "'$(printf 'x%.0s' $(seq 1001))'")|$(spc $B 57004 $SC1 esewa $CP1 "'Red and gold'")" = 'payment_invalid|payment_invalid|payment_invalid|not_authorized' ] \
  || fail "custom template: brief or member rules"
out=$(as anon "select app.start_payment('$(cmd 57005)', '$SC1', 'custom_template', 'esewa', '$CP1', 'x')" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "custom template: anon started one: $out"
[ "$(q "select count(*) from app.payment where tournament_id = '$TC'")" = 0 ] || fail "custom template: a refused start wrote a row"
# A Free-tier Season in setup can buy it: the amount is the price's, the brief is kept on the payment, nothing is written before the provider confirms.
[ "$(spc $A 57006 $SC1 esewa $CP1 "'  Red and gold  '")" = ok ] || fail "custom template: start refused"
[ "$(q "select status || ' ' || amount_paisa || ' ' || currency || ' ' || product || ' [' || brief || ']' from app.payment where id = '$CP1'")" = 'pending 1500000 NPR custom_template [Red and gold]' ] || fail "custom template: payment row"
[ "$(spc $A 57007 $SC2 esewa $CP2 "'Red and gold, bolder'")|$(q "select count(*) from app.payment where tournament_id = '$TC'")|$(q "select brief from app.payment where id = '$CP1'")" = 'ok|1|Red and gold, bolder' ] || fail "custom template: a repeat tap made a second payment or kept the old brief"
out=$(q "insert into app.payment (id, tournament_id, season_id, product, amount_paisa, currency, provider) values ('$CP5', '$TC', '$SC1', 'custom_template', 1500000, 'NPR', 'esewa')" 2>&1 || true); [[ $out == *payment_brief_required* ]] || fail "custom template: a payment without a brief was stored: $out"
[ "$(cents $TC)|$(crows $TC)" = '0|0' ] || fail "custom template: written before confirmation"
# A wrong amount fails it and writes nothing; the exact answer later confirms it.
svc "select app.payment_confirmed('$CP1', 'esewa', 'CT-1', 1400000, 'NPR')" >/dev/null
[ "$(pst $CP1)|$(cents $TC)|$(crows $TC)" = 'failed|0|0' ] || fail "custom template: wrong amount confirmed"
# The Tournament-level entitlement does not open the Paid tier of any Season.
[ "$(svc "select app.payment_confirmed('$CP1', 'esewa', 'CT-1', 1500000, 'NPR')->>'status'")" = confirmed ] || fail "custom template: not confirmed"
[ "$(cents $TC)|$(crows $TC)|$(q "select source from app.entitlement where tournament_id = '$TC'")|$(q "select status || ' [' || brief || '] ' || coalesce(template_key, 'none') from app.custom_template where tournament_id = '$TC'")" = '1|1|payment|in_progress [Red and gold, bolder] none' ] \
  || fail "custom template: confirmed rows"
[ "$(q "select app.season_allows('$SC1', 'overlay', null, false)|| '|' || app.season_allows('$SC2', 'overlay', null, false)")" = 'not_paid|not_paid' ] || fail "custom template: opened the Paid tier"
[ "$(as $A "select (app.overlay_link('$TC')->>'paid')")" = false ] || fail "custom template: Overlay link is paid"
# Replay writes nothing; a second request is refused (already_requested) and makes no payment.
n=$(palog)
[ "$(svc "select app.payment_confirmed('$CP1', 'esewa', 'CT-1', 1500000, 'NPR')->>'code'")|$(palog)|$(cents $TC)|$(crows $TC)" = "replay|$n|1|1" ] || fail "custom template: replay wrote something"
[ "$(spc $A 57008 $SC2 khalti $CP3 "'Another'")|$(q "select count(*) from app.payment where tournament_id = '$TC'")" = 'already_requested|1' ] || fail "custom template: second request"
# The request, and the entitlement, show in the Activity log.
[ "$(q "select count(*) from app.activity_log where tournament_id = '$TC' and table_name in ('custom_template', 'entitlement') and op = 'insert'")" = 2 ] || fail "custom template: not logged"
# Leaks: no client role writes the request or its entitlement; another Tournament's Organiser reads neither.
for who in anon $B $A; do
  for stmt in "insert into app.custom_template (tournament_id, brief) values ('$TD', 'x')" "update app.custom_template set status = 'delivered'" "delete from app.custom_template" \
    "insert into app.entitlement (tournament_id, kind, source) values ('$TD', 'custom_template', 'payment')" "update app.entitlement set source = 'payment' where kind = 'custom_template'" "delete from app.entitlement where kind = 'custom_template'"; do
    out=$(as $who "$stmt" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "custom template leak: $who wrote: $stmt: $out"
  done
done
[ "$(as $B "select count(*) from app.custom_template")|$(as $B "select count(*) from app.entitlement where kind = 'custom_template'")|$(as $A "select count(*) from app.custom_template where tournament_id = '$TC'")" = '0|0|1' ] || fail "custom template leak: read"
out=$(as anon "select count(*) from app.custom_template" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "custom template leak: anon read: $out"
# The 8.6 lock is unaffected: a Paid tier still locks next to the Tournament-level row, and the Tournament-level row is not a Season's.
[ "$(sp $A 57009 $SC2 paid_season esewa $CP4)" = ok ] || fail "custom template: paid_season start next to it"
svc "select app.payment_confirmed('$CP4', 'esewa', 'CT-2', 500000, 'NPR')" >/dev/null
[ "$(q "select app.season_allows('$SC2', 'overlay', null, false) is null")|$(q "select app.season_allows('$SC1', 'overlay', null, false)")" = 't|not_paid' ] || fail "custom template: paid_season tier"
out=$(q "update app.entitlement set source = 'payment' where season_id = '$SC2'" 2>&1 || true); [[ $out == *entitlement_locked* ]] || fail "custom template: lock lost: $out"
out=$(q "delete from app.entitlement where season_id = '$SC2'" 2>&1 || true); [[ $out == *entitlement_locked* ]] || fail "custom template: delete lock lost: $out"
# Any Season status: a finished Season buys one for its Tournament but not a Paid tier.
[ "$(spc $A 57010 $SD esewa $CP5 "'Green'")|$(sp $A 57011 $SD paid_season esewa $CP5)" = 'ok|season_finished' ] || fail "custom template: finished Season"
# Only the payment-confirmed path writes the request.
[ "$(q "select string_agg(proname, ',' order by proname) from pg_proc where pronamespace = 'app'::regnamespace and prosrc ~* '(insert into|update|delete from) +app\\.custom_template'")" = deliver_custom_template,deliver_template_design,payment_confirmed ] \
  || fail "custom template: another function writes the request"

# --- Delivered custom Template (Story 8.8, 0058). TC has the entitlement and an in-progress request (above); TD has none; TE is a third Tournament (A organises, no request).
TE=a0580000-0000-4000-8000-000000000001
q "insert into app.tournament (id, name) values ('$TE', 'Plain Cup'); insert into app.organiser_membership (tournament_id, user_id) values ('$TE', '$A')" >/dev/null
dlv() { svc "select app.deliver_custom_template('$1', '$2')->>'code'"; }
tv() { q "select version from app.tournament where id = '$1'"; }
# Delivering needs the entitlement; a bad key is refused; no client role can call it.
[ "$(dlv $TD sample)|$(dlv $TE sample)|$(dlv $TC 'Bad Key')|$(dlv $TC '')|$(q "select count(*) from app.custom_template where status = 'delivered'")" = 'not_entitled|not_entitled|key_invalid|key_invalid|0' ] || fail "deliver: refusals"
for who in anon $A $B; do
  out=$(as $who "select app.deliver_custom_template('$TC', 'sample')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "deliver: $who can execute it: $out"
done
# Before delivery 'custom' is refused (and so is it for a Tournament with no request); the value is valid in the check.
v=$(tv $TC)
[ "$(tpl $A 58001 $TC $v custom)|$(tpl $A 58002 $TE $(tv $TE) custom)|$(q "select template from app.tournament where id = '$TC'")" = 'template_unavailable|template_unavailable|classic' ] || fail "deliver: custom accepted before delivery"
# Delivered: it is logged, the key reads back for a member only, and set_template accepts it for TC but not for another Tournament.
[ "$(dlv $TC sample)" = '' ] || fail "deliver: refused"
[ "$(q "select status || ' ' || template_key || ' ' || (delivered_at is not null)::text from app.custom_template where tournament_id = '$TC'")" = 'delivered sample true' ] || fail "deliver: row"
[ "$(q "select count(*) from app.activity_log where tournament_id = '$TC' and table_name = 'custom_template' and op = 'update'")" = 1 ] || fail "deliver: not logged"
[ "$(as $A "select template_key from app.custom_template where tournament_id = '$TC'")|$(as $B "select count(*) from app.custom_template")" = 'sample|0' ] || fail "deliver: read"
[ "$(tpl $A 58003 $TC $v custom)|$(q "select template from app.tournament where id = '$TC'")|$(tpl $A 58004 $TE $(tv $TE) custom)|$(tpl $B 58005 $TC $(tv $TC) custom)|$(q "select template from app.tournament where id = '$TE'")" = 'ok|custom|template_unavailable|not_authorized|classic' ] || fail "deliver: set_template custom"
[ "$(tpl $A 58006 $TC $(tv $TC) classic)|$(tpl $A 58007 $TC $(tv $TC) custom)" = 'ok|ok' ] || fail "deliver: switching back and forth"
[ "$(q "select count(*) from app.activity_log where tournament_id = '$TC' and table_name = 'custom_template' and op = 'update'")" = 1 ] || fail "deliver: set_template wrote the request"

# The payment-confirmed path is the only writer of an entitlement among the migrations and the app functions.
[ "$(grep -il 'insert into app\.entitlement' "$dir"/0*.sql | xargs -n1 basename | tr '\n' ' ')" = '0054_payments.sql 0057_custom_template.sql ' ] || fail "payment: a migration other than 0054 inserts entitlements"
[ "$(q "select string_agg(proname, ',') from pg_proc where pronamespace = 'app'::regnamespace and prosrc ~* '(insert into|update|delete from) +app\\.entitlement'")" = payment_confirmed ] \
  || fail "payment: another function writes entitlements"

# --- Payment problems never stop a Season (Story 8.6, 0056). TG (A organises it) has ZS0 (setup), ZS1 (registration, Teams ZA and ZB, a Match with a kick-off) and
# ZS2 (started, one phone ZD, matches ZM1 live and ZM2 scheduled). Every Season carries a pending and a failed payment first, then a confirmed one that is reversed.
TG=a0560000-0000-4000-8000-000000000001 ZS0=a0560000-0000-4000-8000-000000000010 ZS1=a0560000-0000-4000-8000-000000000011 ZS2=a0560000-0000-4000-8000-000000000012
ZA=a0560000-0000-4000-8000-0000000000a1 ZB=a0560000-0000-4000-8000-0000000000a2 ZC=a0560000-0000-4000-8000-0000000000a3 ZE=a0560000-0000-4000-8000-0000000000a4
ZM0=a0560000-0000-4000-8000-0000000000b0 ZM1=a0560000-0000-4000-8000-0000000000b1 ZM2=a0560000-0000-4000-8000-0000000000b2 ZD=a0560000-0000-4000-8000-0000000000d1
q "insert into auth.users (id, is_anonymous) values ('$ZD', true);
   insert into app.tournament (id, name) values ('$TG', 'Gate Cup');
   insert into app.organiser_membership (tournament_id, user_id) values ('$TG', '$A');
   insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time) values ('$ZS0', '$TG', 1, 'setup', 2, 2, 2, 20, false);
   insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time, structure, group_count, teams_per_group, qualifiers_per_group)
     values ('$ZS1', '$TG', 2, 'registration', 2, 2, 2, 20, false, 'groups_knockout', 2, 2, 1);
   insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time) values ('$ZS2', '$TG', 3, 'started', 2, 2, 2, 20, false);
   insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
     ('$ZA', '$TG', '$ZS1', 'Gate A FC', 'GTA', '#ff0000', 'approved'), ('$ZB', '$TG', '$ZS1', 'Gate B FC', 'GTB', '#0000ff', 'approved'),
     ('$ZC', '$TG', '$ZS2', 'Gate C FC', 'GTC', '#ff0000', 'approved'), ('$ZE', '$TG', '$ZS2', 'Gate E FC', 'GTE', '#0000ff', 'approved');
   insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status, kick_off) values
     ('$ZM0', '$TG', '$ZS1', 'group', 'Group A', 1, '$ZA', '$ZB', 'scheduled', '2030-01-01 10:00+00'),
     ('$ZM1', '$TG', '$ZS2', 'group', 'Group A', 1, '$ZC', '$ZE', 'scheduled', null), ('$ZM2', '$TG', '$ZS2', 'group', 'Group A', 2, '$ZC', '$ZE', 'scheduled', null);
   insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values ('$TG', '$ZS2', '$ZD', 'Gate phone', 'approved', repeat('0', 64), now() + interval '1 hour')" >/dev/null
for t in 91 92; do for n in 1 2 3 4; do
  q "insert into app.player (id, tournament_id, name, date_of_birth) values ('$(pl $t $n)', '$TG', 'Player $t-$n', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$TG', '$([ $t = 91 ] && echo $ZC || echo $ZE)', '$(pl $t $n)', $n)" >/dev/null
done; done
X91=$ZC X92=$ZE
ZL1=$(lu 91 '1 2' '3 4' '#ff0000') ZL2=$(lu 92 '1 2' '3 4' '#0000ff')
[ "$(tc $ZD "take_scoring('$(cmd 5600)', '$ZS2', '$ZM1')")|$(tc $ZD "confirm_lineups('$(cmd 5601)', '$ZS2', '$ZM1', '$ZL1'::jsonb, '$ZL2'::jsonb)")|$(tc $ZD "start_clock('$(cmd 5602)', '$ZS2', '$ZM1', $(mver $ZM1))")" = 'ok|ok|ok' ] || fail "gate: set up"
zid() { printf 'a0560000-0000-4000-8000-%012d' "$1"; }
zpay() { q "insert into app.payment (id, tournament_id, season_id, product, amount_paisa, currency, provider, status) values ('$1', '$TG', '$2', 'paid_season', 500000, 'NPR', 'esewa', '$3')" >/dev/null; }
zents() { q "select count(*) from app.entitlement where tournament_id = '$TG'"; }
# One Free command of each feature; round 1 runs before any entitlement, round 2 with a reversed payment (fresh command ids, other values).
zrun() {
  local k=$((5600 + $1 * 20)) out=
  out+="$(tc $A "set_season_rules('$(cmd $k)', '$ZS0', $(q "select version from app.season where id = '$ZS0'"), description => 'Round $1')")|"
  out+="$(tc $A "edit_team('$(cmd $((k + 1)))', '$ZA', $(ver $ZA), name => 'Gate A $1')")|"
  if [ "$1" = 1 ]; then
    out+="$(tc $A "place_team_in_draw('$(cmd $((k + 2)))', '$ZS1', '$(zid $((k + 2)))', '$ZA', 1, 1)")|$(tc $A "place_team_in_draw('$(cmd $((k + 3)))', '$ZS1', '$(zid $((k + 3)))', '$ZB', 1, 2)")|"
    out+="$(tc $A "publish_fixtures('$(cmd $((k + 4)))', '$ZS1')")|"
    out+="$(tc $ZD "record_goal('$(cmd $((k + 5)))', '$ZS2', '$ZM1', '$ZC', '$(pl 91 1)', false, 1, 3)")|"
  else
    out+="$(tc $ZD "record_goal('$(cmd $((k + 5)))', '$ZS2', '$ZM1', '$ZE', '$(pl 92 1)', false, 1, 4)")|"
    out+="$(tc $A "type_result('$(cmd $((k + 6)))', '$ZS2', '$ZM2', $(mver $ZM2), 3, 0)")|"
  fi
  # Post-match pack read (the Match's goals and the standings) and Graphics read (Template, Teams, Sponsors): all readable by the Organiser.
  out+="$(as $A "select (select count(*) from app.match_event where match_id = '$ZM1' and kind = 'goal' and deleted_at is null) >= 1 and (select count(*) from app.standings('$ZS2')) >= 0")|"
  out+="$(as $A "select (select count(*) from app.team where season_id = '$ZS2') = 2 and (select template from app.tournament where id = '$TG') is not null and (select count(*) from app.sponsor where tournament_id = '$TG') >= 0")"
  echo "$out"
}
for s in 10 11 12; do zpay "$(zid $((s * 10 + 1)))" a0560000-0000-4000-8000-0000000000$s pending; zpay "$(zid $((s * 10 + 2)))" a0560000-0000-4000-8000-0000000000$s failed; done
# Pending and failed: every Free feature works, and the Season stays Free.
r1=$(zrun 1)
[ "$r1|$(zents)" = 'ok|ok|ok|ok|ok|ok|t|t|0' ] || fail "gate: a Free command failed with a pending and a failed payment: $r1"
# A confirmed payment that the provider then refunds: reversed and logged, nothing else changes. Paid stays and the Overlay state follows it.
for s in 10 11 12; do
  zpay "$(zid $((s * 10 + 3)))" a0560000-0000-4000-8000-0000000000$s pending
  svc "select app.payment_confirmed('$(zid $((s * 10 + 3)))', 'esewa', 'ZREF-$s', 500000, 'NPR')" >/dev/null
done
[ "$(zents)|$(q "select count(*) from app.payment where tournament_id = '$TG' and status = 'confirmed'")" = '3|3' ] || fail "gate: confirm made no entitlements"
for s in 10 11 12; do
  p=$(zid $((s * 10 + 3)))
  [ "$(svc "select app.payment_reversed('$p', 'ZREF-$s', 'eSewa FULL_REFUND')->>'status'")|$(pst $p)" = 'reversed|reversed' ] || fail "gate: reversal $s"
done
[ "$(zents)|$(q "select string_agg(distinct source, ',') from app.entitlement where tournament_id = '$TG'")|$(as $A "select app.season_paid('$ZS2')")|$(q "select state ? 'branding' from app.overlay_state where tournament_id = '$TG'")" = '3|payment|t|t' ] \
  || fail "gate: a reversal changed the entitlement, the tier or the Overlay"
# A repeat, an unknown id and a payment that is not confirmed change nothing; a reversed payment is never confirmed again; no client role runs it.
n=$(q "select count(*) from app.activity_log where tournament_id = '$TG'"); p=$(zid 123)
[ "$(svc "select app.payment_reversed('$p', 'ZREF-12', 'again')->>'code'")|$(svc "select app.payment_reversed('$(zid 1)', null, 'x')->>'code'")|$(svc "select app.payment_reversed('$(zid 121)', null, 'x')->>'code'")|$(svc "select app.payment_confirmed('$p', 'esewa', 'ZREF-12', 500000, 'NPR')->>'code'")" = 'replay|not_found|not_confirmed|not_pending' ] \
  || fail "gate: reversal edge cases"
[ "$(q "select count(*) from app.activity_log where tournament_id = '$TG'")|$(pst $p)" = "$n|reversed" ] || fail "gate: a refused or repeated reversal wrote"
for who in $A $B anon; do
  out=$(as $who "select app.payment_reversed('$p', null, 'x')" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "gate leak: $who ran payment_reversed: $out"
done
# The reversal is in the Activity log, with its reason.
[ "$(as $A "select string_agg(distinct who || ':' || coalesce(reason, ''), ',') from app.activity_view where tournament_id = '$TG' and table_name = 'payment' and row_id = '$p' and op = 'update' and after->>'status' = 'reversed'")" = 'Payment:eSewa FULL_REFUND' ] \
  || fail "gate: the reversal is not in the Activity log"
# With the payment reversed (Paid tier kept), every Free command still works.
r2=$(zrun 2)
[ "$r2|$(zents)" = 'ok|ok|ok|ok|t|t|3' ] || fail "gate: a Free command failed with a reversed payment: $r2"
# The lock (postgres; the service role has no write grant at all): nothing changes or removes a paid_season entitlement while its Season is not finished.
for stmt in "delete from app.entitlement where season_id = '$ZS2'" "update app.entitlement set source = 'complimentary' where season_id = '$ZS2'" "update app.entitlement set granted_at = now() where season_id = '$ZS0'" "delete from app.entitlement"; do
  out=$(psql -c "$stmt" 2>&1 || true); [[ $out == *entitlement_locked* ]] || fail "gate: '$stmt' was not refused: $out"
done
out=$(psql -c "truncate app.entitlement" 2>&1 || true); [[ $out == *entitlement_locked* ]] || fail "gate: truncate was not refused: $out"
[ "$(zents)" = 3 ] || fail "gate: an entitlement went"
# After finish_season the same delete works; the other Seasons keep theirs.
[ "$(tc $ZD "end_match('$(cmd 5680)', '$ZS2', '$ZM1', $(mver $ZM1), now(), null, null, null, null)")|$(tc $A "finish_season('$(cmd 5681)', '$ZS2')")|$(q "select status from app.season where id = '$ZS2'")" = 'ok|ok|finished' ] \
  || fail "gate: finish_season"
[ "$(psql -c "delete from app.entitlement where season_id = '$ZS2'; select count(*) from app.entitlement where tournament_id = '$TG'" | tail -1)" = 2 ] || fail "gate: a finished Season's entitlement could not be deleted"
# No SQL function removes an entitlement, and no migration deletes one.
[ "$(q "select count(*) from pg_proc where pronamespace = 'app'::regnamespace and prosrc ~* 'delete +from +app\\.entitlement'")" = 0 ] || fail "gate: a function deletes entitlements"
[ "$(grep -il 'delete from app\.entitlement' "$dir"/0*.sql | wc -l)" = 0 ] || fail "gate: a migration deletes entitlements"

# --- TSL Season 1 copy (Story 6.5): 0045 ran in both passes above (rerun and refusals are asserted in the loop). The founder stand-in organises it.
FOUNDER=f0f0f0f0-0000-4000-8000-000000000001
TSLT=$(q "select id from app.tournament where name = 'Tamghas Super League'")
TSLS=$(q "select id from app.season where tournament_id = '$TSLT' and number = 1")
[ "$(q "select count(*) from app.tournament where name = 'Tamghas Super League'")" = 1 ] || fail "copy: one Tournament"
[ "$(as $FOUNDER "select t.name || '|' || s.number || '|' || s.status || '|' || s.setup_step || '|' || s.format_preset || '|' || s.structure || '|' || s.group_count || s.teams_per_group || s.qualifiers_per_group || '|' || s.points_win || s.points_draw || s.points_loss from app.tournament t join app.season s on s.tournament_id = t.id")" \
  = 'Tamghas Super League|1|finished|7|futsal|groups_knockout|442|310' ] || fail "copy: Tournament and Season"
[ "$(as $B "select count(*) from app.tournament where id = '$TSLT'")" = 0 ] || fail "leak: another Organiser sees the copy"
[ "$(q "select count(*) from app.team where season_id = '$TSLS' and status = 'approved'")|$(q "select count(*) from app.match where season_id = '$TSLS' and status = 'finished'")|$(q "select count(*) from app.draw_slot where season_id = '$TSLS'")" = '13|22|13' ] \
  || fail "copy: 13 Teams, 22 finished Matches, 13 draw slots"
# Every Match score is the legacy score, and comes from goal events only.
[ "$(q "select count(*) from app.match a join public.matches l on l.n = a.ord and l.season = 1 where a.season_id = '$TSLS' and a.hg = l.hg and a.ag = l.ag and a.home_pens is not distinct from l.hp and a.away_pens is not distinct from l.ap")" = 22 ] \
  || fail "copy: a Match score differs from the legacy one"
[ "$(q "select count(*) from app.match a where a.season_id = '$TSLS' and (a.hg, a.ag) <> (select count(*) filter (where e.team_id = a.home_team_id), count(*) filter (where e.team_id = a.away_team_id) from app.match_event e where e.match_id = a.id and e.kind = 'goal')")" = 0 ] \
  || fail "copy: a score is not its goal events"
[ "$(q "select count(*) from app.match where season_id = '$TSLS' and (home_src is not null or away_src is not null or home_team_id is null or away_team_id is null)")" = 0 ] || fail "copy: source labels"
[ "$(q "select string_agg(label, ' ' order by ord) from app.match where season_id = '$TSLS' and stage = 'knockout'")" = 'QF1 QF2 QF3 QF4 SF1 SF2 Final' ] || fail "copy: knockout labels"
[ "$(q "select count(*) from app.match where season_id = '$TSLS' and stage = 'group' and round !~ '^Group [A-D]$'")" = 0 ] || fail "copy: group rounds"
# Final: only Dilson Sunar 2' recorded; the rest are unknown scorers. Four Star Warriors win it 4-1.
FIN="select id from app.match where season_id = '$TSLS' and round = 'Final'"
[ "$(q "select t.code || ' ' || m.hg || '-' || m.ag from app.match m join app.team t on t.id = case when m.hg > m.ag then m.home_team_id else m.away_team_id end where m.id = ($FIN)")" = 'FSW 4-1' ] || fail "copy: champion is not Four Star Warriors 4-1"
[ "$(q "select string_agg(t.code || ':' || coalesce(p.name || '@' || e.minute, 'unknown'), ' ' order by t.code, p.name nulls last) from app.match_event e join app.team t on t.id = e.team_id left join app.player p on p.id = e.player_id where e.match_id = ($FIN) and e.kind = 'goal'")" \
  = 'FSW:Dilson Sunar@2 FSW:unknown FSW:unknown FSW:unknown RE8:unknown' ] || fail "copy: Final goals"
# Squads, Staff, cards and goals line up with the legacy rows.
[ "$(q "select count(*) from app.squad_entry e join app.team t on t.id = e.team_id where t.season_id = '$TSLS' and e.shirt_number is null")|$(q "select count(*) from app.squad_entry where tournament_id = '$TSLT'")|$(q "select count(*) from app.staff where tournament_id = '$TSLT'")" \
  = "$(q "select count(*) from public.squad where season = 1 and coalesce(role, '') not in ('Coach', 'Manager')")|$(q "select count(*) from public.squad where season = 1 and coalesce(role, '') not in ('Coach', 'Manager')")|$(q "select count(*) from public.squad where season = 1 and role in ('Coach', 'Manager')")" ] \
  || fail "copy: Squad and Staff counts"
[ "$(q "select count(*) from app.player where tournament_id = '$TSLT' and (photo_path is not null or date_of_birth is not null or merged_into is not null or same_as is not null)")" = 0 ] || fail "copy: Player personal columns"
[ "$(q "select (select count(*) from app.photo_consent where tournament_id = '$TSLT') + (select count(*) from app.eligibility_record where tournament_id = '$TSLT') + (select count(*) from app.registration_link where tournament_id = '$TSLT') + (select count(*) from app.registration_grant where tournament_id = '$TSLT') + (select count(*) from app.sponsor where tournament_id = '$TSLT') + (select count(*) from app.season_awards where tournament_id = '$TSLT')")" = 0 ] \
  || fail "copy: consent, Eligibility, links, Sponsors or awards were created"
[ "$(q "select count(*) from app.match where season_id = '$TSLS' and (kick_off is not null or mom_player_id is not null or fair_player_id is not null)")" = 0 ] || fail "copy: dates or Man of the Match"
[ "$(q "select count(*) filter (where card = 'yellow') || '/' || count(*) filter (where card = 'red') || '/' || count(*) filter (where kind = 'missed_penalty') from app.match_event where tournament_id = '$TSLT'")" \
  = "$(q "select count(*) filter (where kind = 'Yellow Card') || '/' || count(*) filter (where kind in ('Red Card', 'Second Yellow')) || '/' || count(*) filter (where kind = 'Penalty Missed') from public.events")" ] || fail "copy: cards and missed penalties"
[ "$(q "select count(*) from app.match_event where tournament_id = '$TSLT' and kind = 'goal' and own_goal")" = "$(q "select count(*) from public.goals where og")" ] || fail "copy: own goals"
# Activity log: every row is the "Season 1 copy" actor from one command.
[ "$(q "select count(distinct command_id) || '/' || count(distinct actor) || '/' || (count(*) > 0) from app.activity_log where tournament_id = '$TSLT'")" = '1/1/true' ] || fail "copy: Activity rows are not one command and one actor"
[ "$(as $FOUNDER "select string_agg(distinct who, ',') from app.activity_view where tournament_id = '$TSLT'")" = 'Season 1 copy' ] || fail "copy: Activity actor is not named Season 1 copy: $(as $FOUNDER "select string_agg(distinct who, ',') from app.activity_view where tournament_id = '$TSLT'")"
# Shirt numbers are optional for copied Squads only.
out=$(q "insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) select tournament_id, team_id, player_id, 100 from app.squad_entry where tournament_id = '$TSLT' limit 1" 2>&1 || true)
[[ $out == *squad_entry_shirt_number_check* ]] || fail "copy: shirt number range check is gone: $out"
# The legacy tables were only read.
[ "$(legacy_sums)" = "$legacy_before" ] || fail "copy: a legacy table changed"

# --- 0060 (CLOCK-1): each period has its own length; the clock stops at the limit; added time. S60 is a running-clock Season with lengths 20 and 25,
# S61 a stopped-clock one without lengths. D9 scores both; backdating anchor_at stands in for time passing.
S60=21111111-0000-4000-8000-000000006001 S61=21111111-0000-4000-8000-000000006002
Y1=41111111-0000-4000-8000-000000006011 Y2=41111111-0000-4000-8000-000000006012 Y3=41111111-0000-4000-8000-000000006013 Y4=41111111-0000-4000-8000-000000006014
K1=51111111-0000-4000-8000-000000006021 K2=51111111-0000-4000-8000-000000006022 K3=51111111-0000-4000-8000-000000006023 K4=51111111-0000-4000-8000-000000006024 K5=51111111-0000-4000-8000-000000006025
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, period_lengths, clock, extra_time, extra_time_periods, extra_time_minutes) values
  ('$S60', '$T15', 40, 'started', 2, 2, 2, 20, '{20,25}', 'running', true, 2, 5), ('$S61', '$T15', 41, 'started', 2, 2, 2, 20, null, 'stopped', false, 2, 5)" >/dev/null
q "insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$Y1', '$T15', '$S60', 'Lim A', 'LMA', '#ff0000', 'approved'), ('$Y2', '$T15', '$S60', 'Lim B', 'LMB', '#0000ff', 'approved'),
  ('$Y3', '$T15', '$S61', 'Lim C', 'LMC', '#ff0000', 'approved'), ('$Y4', '$T15', '$S61', 'Lim D', 'LMD', '#0000ff', 'approved')" >/dev/null
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values
  ('$K1', '$T15', '$S60', 'group', 'Group A', 1, '$Y1', '$Y2', 'scheduled'), ('$K2', '$T15', '$S60', 'knockout', 'Final', 2, '$Y1', '$Y2', 'scheduled'),
  ('$K3', '$T15', '$S61', 'group', 'Group A', 1, '$Y3', '$Y4', 'scheduled'), ('$K4', '$T15', '$S60', 'group', 'Group A', 3, '$Y1', '$Y2', 'scheduled'), ('$K5', '$T15', '$S60', 'group', 'Group A', 4, '$Y1', '$Y2', 'scheduled')" >/dev/null
q "insert into app.match_lineup (tournament_id, season_id, match_id, team_id, side, starters, kit_colour)
  select '$T15', m.season_id, m.id, t.team, t.side, '{}', '#ff0000' from app.match m join lateral (values (m.home_team_id, 'home'), (m.away_team_id, 'away')) t (team, side) on true
  where m.id in ('$K1', '$K2', '$K3', '$K4', '$K5')" >/dev/null
q "insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values
  ('$T15', '$S60', '$D9', 'Limit phone', 'approved', repeat('0', 64), now() + interval '1 hour'), ('$T15', '$S61', '$D9', 'Limit phone', 'approved', repeat('0', 64), now() + interval '1 hour')" >/dev/null
q "update app.match set scoring_device = '$D9' where id in ('$K1', '$K2', '$K3', '$K4', '$K5')" >/dev/null
ck6() { local s=$S60; [ "${4:-}" = s61 ] && s=$S61; tc "$1" "$2(gen_random_uuid(), '$s', '$3', $(mver "$3"))"; }
lim() { q "select coalesce(clock->>'limit_ms', 'none')||':'||coalesce(clock->>'added', 'none')||':'||(clock->>'elapsed_ms') from app.match where id='$1'"; }
ago() { q "update app.match set clock = jsonb_set(clock, '{anchor_at}', to_jsonb(now() - interval '$2')) where id='$1'" >/dev/null; }
out=$(as anon "select app.add_time('$(cmd 6108)', '$S60', '$K1', 1)" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "anon: can execute add_time: $out"
# The console reads the lengths (always one per regular period) and the Format's clock.
[ "$(as $D9 "select (j->'rules'->>'period_lengths')||'|'||(j->'rules'->>'clock') from (select app.console_match('$K1') j) x")" = '[20, 25]|running' ] || fail "0060: console lengths"
[ "$(as $D9 "select (j->'rules'->>'period_lengths')||'|'||(j->'rules'->>'clock') from (select app.console_match('$K3') j) x")" = '[20, 20]|stopped' ] || fail "0060: console lengths without a list"
# The first period's limit, the check before the limit, who may add time.
[ "$(ck6 $D9 start_clock $K1)|$(lim $K1)" = 'ok|1200000:false:0' ] || fail "0060: first limit: $(lim $K1)"
[ "$(ck6 $D9 add_time $K1)" = add_time_invalid ] || fail "0060: add_time before the limit"
ago $K1 '25 minutes'
[ "$(ck6 $A add_time $K1)|$(ck6 $D10 add_time $K1)" = 'not_scoring_device|not_authorized' ] || fail "0060: add_time by a non-holder"
[ "$(lim $K1)" = '1200000:false:0' ] || fail "0060: a refused add_time wrote"
[ "$(ck6 $D9 add_time $K1)|$(q "select (clock->>'added')||':'||(clock->>'running')||':'||((clock->>'elapsed_ms')::int between 1500000 and 1503000)::text from app.match where id='$K1'")" = 'ok|true:true:true' ] || fail "0060: add_time on a running clock keeps counting from the limit: $(lim $K1)"
[ "$(ck6 $D9 add_time $K1)" = add_time_invalid ] || fail "0060: add_time twice"
ago $K1 '90 seconds'
[ "$(ck6 $D9 pause_clock $K1)|$(q "select (clock->>'elapsed_ms')::int between 1589000 and 1593000 from app.match where id='$K1'")" = 'ok|t' ] || fail "0060: elapsed past the limit is kept after add_time: $(lim $K1)"
# Next period: the second length; left running for hours it stops at the limit; set_clock and the period end are capped too.
[ "$(ck6 $D9 start_clock $K1)|$(ck6 $D9 next_period $K1)|$(ck6 $D9 next_period $K1)|$(lim $K1)" = 'ok|ok|ok|1500000:false:0' ] || fail "0060: second limit: $(lim $K1)"
ago $K1 '5 hours'
[ "$(ck6 $D9 pause_clock $K1)|$(lim $K1)" = 'ok|1500000:false:1500000' ] || fail "0060: pause after the limit: $(lim $K1)"
[ "$(tc $D9 "set_clock('$(cmd 6150)', '$S60', '$K1', $(mver $K1), 1900000)")|$(lim $K1)" = 'ok|1500000:false:1500000' ] || fail "0060: set_clock past the limit: $(lim $K1)"
[ "$(tc $D9 "set_clock('$(cmd 6151)', '$S60', '$K1', $(mver $K1), 600000)")|$(lim $K1)" = 'ok|1500000:false:600000' ] || fail "0060: set_clock inside the limit"
q "update app.match set clock = jsonb_set(jsonb_set(clock, '{elapsed_ms}', '1500000'), '{running}', 'true') where id='$K1'" >/dev/null; ago $K1 '5 hours'
[ "$(ck6 $D9 end_match $K1)|$(q "select minute from app.match_event where match_id='$K1' and kind='match_end'")|$(lim $K1)" = 'ok|25|1500000:false:1500000' ] || fail "0060: end_match after the limit: $(lim $K1)"
# Extra time: a knockout Match's extra period has extra_time_minutes.
[ "$(ck6 $D9 start_clock $K2)|$(ck6 $D9 next_period $K2)|$(ck6 $D9 next_period $K2)|$(lim $K2)|$(ck6 $D9 next_period $K2)|$(lim $K2)" = 'ok|ok|ok|1500000:false:0|ok|300000:false:0' ] || fail "0060: limits $(lim $K2)"
# Paused exactly at the limit, a running-clock Format can still add time; it starts at that tap. A goal keeps the clock time it was entered at.
[ "$(ck6 $D9 start_clock $K5)" = ok ] || fail "0060: K5 start"
ago $K5 '25 minutes'
[ "$(ck6 $D9 pause_clock $K5)|$(lim $K5)" = 'ok|1200000:false:1200000' ] || fail "0060: paused at the limit: $(lim $K5)"
[ "$(ck6 $D9 add_time $K5)|$(lim $K5)|$(q "select clock->>'running' from app.match where id='$K5'")" = 'ok|1200000:true:1200000|true' ] || fail "0060: add_time while paused at the limit: $(lim $K5)"
[ "$(tc $D9 "record_goal('$(cmd 6160)', '$S60', '$K5', '$Y1', null, false, 1, 20, now(), 1270000)")|$(q "select minute||':'||clock_ms from app.match_event where id='$(cmd 6160)'")" = 'ok|20:1270000' ] || fail "0060: goal clock_ms"
# A stopped-clock Format never adds time, even past the limit.
[ "$(ck6 $D9 start_clock $K3 s61)|$(lim $K3)" = 'ok|1200000:false:0' ] || fail "0060: stopped-clock limit: $(lim $K3)"
ago $K3 '25 minutes'
[ "$(ck6 $D9 add_time $K3 s61)|$(lim $K3)" = 'add_time_invalid|1200000:false:0' ] || fail "0060: stopped-clock Format added time"
# A clock written before 0060 has no limit and counts as before.
q "update app.match set status = 'live', clock = jsonb_build_object('running', true, 'anchor_at', now() - interval '3 hours', 'elapsed_ms', 0, 'period', 1, 'interval', false) where id='$K4'" >/dev/null
[ "$(ck6 $D9 pause_clock $K4)|$(q "select (clock->>'elapsed_ms')::bigint > 10700000 and not clock ? 'limit_ms' from app.match where id='$K4'")" = 'ok|t' ] || fail "0060: a clock without a limit changed: $(lim $K4)"
# The Overlay's clock carries the limit and added.
q "update app.live_state set on_air_match_id = '$OM1' where tournament_id = '$TO'; update app.match set clock = coalesce(clock, '{\"running\": false, \"anchor_at\": null, \"elapsed_ms\": 0, \"period\": 1, \"interval\": false}'::jsonb) || '{\"limit_ms\": 1200000, \"added\": true}' where id='$OM1'" >/dev/null
q "select app.overlay_refresh('$TO')" >/dev/null
[ "$(q "select (state#>>'{match,clock,limit_ms}')||':'||(state#>>'{match,clock,added}') from app.overlay_state where tournament_id='$TO'")" = '1200000:true' ] || fail "0060: Overlay clock lacks the limit"

# --- 0062 (LINEUP-1): console_match gives each Team its last confirmed line-up in another Match (else its returning_from Team's). S62 is the old Season.
S62=21111111-0000-4000-8000-000000006201 S63=21111111-0000-4000-8000-000000006202
Z0=41111111-0000-4000-8000-000000006210 Z1=41111111-0000-4000-8000-000000006211 Z2=41111111-0000-4000-8000-000000006212 Z3=41111111-0000-4000-8000-000000006213
Z4=41111111-0000-4000-8000-000000006214 Z5=41111111-0000-4000-8000-000000006215
W0=51111111-0000-4000-8000-000000006220 W1=51111111-0000-4000-8000-000000006221 W2=51111111-0000-4000-8000-000000006222 W3=51111111-0000-4000-8000-000000006223 W4=51111111-0000-4000-8000-000000006224 W5=51111111-0000-4000-8000-000000006225
q "insert into app.season (id, tournament_id, number, status, starters, max_bench) values ('$S62', '$T15', 62, 'finished', 2, 2), ('$S63', '$T15', 63, 'started', 2, 2);
  insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status, returning_from) values
  ('$Z0', '$T15', '$S62', 'Old Team', 'ZOL', '#ff0000', 'approved', null), ('$Z4', '$T15', '$S62', 'Old Foe', 'ZPR', '#0000ff', 'approved', null),
  ('$Z1', '$T15', '$S63', 'New Team', 'ZNW', '#ff0000', 'approved', '$Z0'), ('$Z2', '$T15', '$S63', 'Foe', 'ZOP', '#0000ff', 'approved', null),
  ('$Z3', '$T15', '$S63', 'Fresh', 'ZFR', '#00ff00', 'approved', null), ('$Z5', '$T15', '$S63', 'Back', 'ZBK', '#00ffff', 'approved', '$Z0');
  insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status) values
  ('$W0', '$T15', '$S62', 'knockout', 'Final', 1, '$Z0', '$Z4', 'finished'), ('$W1', '$T15', '$S63', 'knockout', 'QF', 1, '$Z1', '$Z2', 'finished'),
  ('$W2', '$T15', '$S63', 'knockout', 'SF', 2, '$Z1', '$Z2', 'finished'), ('$W3', '$T15', '$S63', 'knockout', 'Final', 3, '$Z1', '$Z2', 'scheduled'),
  ('$W4', '$T15', '$S63', 'group', 'Group A', 4, '$Z3', '$Z2', 'scheduled'), ('$W5', '$T15', '$S63', 'group', 'Group A', 5, '$Z5', '$Z3', 'scheduled');
  insert into app.match_lineup (tournament_id, season_id, match_id, team_id, side, starters, bench, kit_colour, confirmed_at) values
  ('$T15', '$S62', '$W0', '$Z0', 'home', '{aaaaaaaa-0000-4000-8000-000000000000}', '{}', '#ff0000', now() - interval '9 days'),
  ('$T15', '$S62', '$W0', '$Z4', 'away', '{}', '{}', '#0000ff', now() - interval '9 days'),
  ('$T15', '$S63', '$W1', '$Z1', 'home', '{aaaaaaaa-0000-4000-8000-000000000001}', '{bbbbbbbb-0000-4000-8000-000000000001}', '#111111', now() - interval '3 days'),
  ('$T15', '$S63', '$W1', '$Z2', 'away', '{}', '{}', '#0000ff', now() - interval '3 days'),
  ('$T15', '$S63', '$W2', '$Z1', 'home', '{aaaaaaaa-0000-4000-8000-000000000002}', '{bbbbbbbb-0000-4000-8000-000000000002}', '#222222', now() - interval '2 days'),
  ('$T15', '$S63', '$W2', '$Z2', 'away', '{}', '{}', '#0000ff', now() - interval '2 days'),
  ('$T15', '$S63', '$W3', '$Z1', 'home', '{aaaaaaaa-0000-4000-8000-000000000003}', '{}', '#333333', now() - interval '1 day'),
  ('$T15', '$S63', '$W3', '$Z2', 'away', '{}', '{}', '#0000ff', now() - interval '1 day')" >/dev/null
ll() { as $A "select coalesce((select e->'last_lineup' from jsonb_array_elements(app.console_match('$1')->'teams') e where e->>'code' = '$2')::text, 'none')"; }
# None yet: a Team with no other line-up gets null.
[ "$(ll $W4 ZFR)" = null ] || fail "0062: first Match: $(ll $W4 ZFR)"
# The latest of two (W2 over W1), by confirmed_at; the Match's own line-up (W3) is never used.
[ "$(ll $W3 ZNW)" = '{"bench": ["bbbbbbbb-0000-4000-8000-000000000002"], "starters": ["aaaaaaaa-0000-4000-8000-000000000002"], "formation": null, "kit_colour": "#222222", "match_label": "SF · ZOP"}' ] || fail "0062: latest of two: $(ll $W3 ZNW)"
[ "$(ll $W2 ZNW | grep -c QF)|$(ll $W1 ZNW | grep -c 000000000003)" = '0|1' ] || fail "0062: another Match's line-up, own Match skipped: $(ll $W2 ZNW) $(ll $W1 ZNW)"
# A returning Team with no line-up this Season gets the previous Season's, with the old opponent.
[ "$(ll $W5 ZBK)" = '{"bench": [], "starters": ["aaaaaaaa-0000-4000-8000-000000000000"], "formation": null, "kit_colour": "#ff0000", "match_label": "Final · ZPR"}' ] || fail "0062: returning Team: $(ll $W5 ZBK)"
# A phone approved for another Season, and anon, get nothing new.
[ "$(as $D8 "select coalesce(app.console_match('$W3')::text, 'none')")" = none ] || fail "0062: another Season's phone reads the console"
out=$(as anon "select app.console_match('$W3')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "0062: anon can execute console_match: $out"

# --- 0063 (TB-1): platform admins save template designs; a delivered Tournament's member reads its design. TC is delivered 'sample' (above), TE has no request, A is the admin.
blk='"x":5,"y":5,"w":40,"visible":true' txt='"x":5,"y":5,"w":40,"visible":true,"align":"center"'
L="{\"version\":1,\"background\":{\"fill\":\"navy\",\"image\":true,\"dim\":40},\"blocks\":{\"logo\":{$blk},\"tournament\":{$txt},\"round\":{$txt},\"home\":{$blk},\"away\":{$blk},\"score\":{$txt},\"goals\":{$txt},\"when\":{$txt},\"sponsors\":{$blk}}}"
lv() { q "select app.template_layout_valid('$1'::jsonb)"; }
sd() { tc "$1" "save_template_design('$(cmd "$2")', '$3', '$4', '$5'::jsonb, $6, $7)"; }
dv() { q "select coalesce((select version::text from app.template_design where key = '$1'), 'none')"; }
dfor() { as "$1" "select coalesce(app.template_design_for('$2')::text, 'none')"; }
# The shape: the valid layout passes; each of these is refused.
bad=
[ "$(lv "$L")" = t ] || fail "0063: the valid layout was refused"
for edit in "{background,dim}|81" "{background,dim}|-1" "{background,fill}|\"red\"" "{background,image}|\"yes\"" "{version}|2" "{blocks,logo,w}|4" "{blocks,logo,w}|100" "{blocks,home,x}|-1" "{blocks,score,align}|\"top\"" "{blocks,sponsors,visible}|1"; do
  [ "$(lv "$(q "select jsonb_set('$L'::jsonb, '${edit%%|*}', '${edit##*|}'::jsonb)")")" = f ] || bad="$bad $edit"
done
for drop in "{blocks,logo}" "{blocks,score,align}" "{background}" "{version}"; do [ "$(lv "$(q "select '$L'::jsonb #- '$drop'")")" = f ] || bad="$bad drop$drop"; done
[ "$(lv "$(q "select '$L'::jsonb || '{\"extra\":1}'")")|$(lv "$(q "select jsonb_set('$L'::jsonb, '{blocks,logo,align}', '\"left\"')")")|$(lv '[]')|$(lv 'null')" = 'f|f|f|f' ] || bad="$bad extra"
[ -z "$bad" ] || fail "0063: layouts accepted that should be refused:$bad"
# Not an admin yet: refused, and nothing written.
[ "$(sd $A 63001 tsl-bold 'TSL Bold' "$L" null 0)|$(dv tsl-bold)" = 'not_authorized|none' ] || fail "0063: a non-admin saved a design"
q "insert into app.platform_admin (user_id) values ('$A')" >/dev/null
# Create, save again, conflict, invalid.
[ "$(sd $A 63002 tsl-bold 'TSL Bold' "$L" null 0)|$(dv tsl-bold)" = 'ok|1' ] || fail "0063: admin create"
[ "$(as $A "select app.save_template_design('$(cmd 63002)', 'tsl-bold', 'TSL Bold', '$L'::jsonb, null, 0)->>'version'")" = 1 ] || fail "0063: a replay changed the answer"
[ "$(sd $A 63003 tsl-bold 'TSL Bold' "$L" null 0)|$(dv tsl-bold)" = 'version_conflict|1' ] || fail "0063: create over an existing key"
[ "$(sd $A 63004 tsl-bold 'TSL Bolder' "$L" "'$T1/bg.webp'" 1)|$(dv tsl-bold)|$(q "select name || ' ' || background_path from app.template_design where key = 'tsl-bold'")" = "ok|2|TSL Bolder $T1/bg.webp" ] || fail "0063: admin update"
r=$(as $A "select app.save_template_design('$(cmd 63005)', 'tsl-bold', 'Stale', '$L'::jsonb, null, 1)")
[ "$(q "select (r->>'code') || ' ' || (r#>>'{conflict,current_version}') || ' ' || (r#>>'{conflict,current,name}') || ' ' || (r#>>'{conflict,changed_by}') from (select '$r'::jsonb r) x")" = 'version_conflict 2 TSL Bolder a' ] || fail "0063: conflict envelope: $r"
[ "$(sd $A 63006 nothing New "$L" null 3)|$(dv nothing)" = 'version_conflict|none' ] || fail "0063: expected version on a new key"
[ "$(sd $A 63007 tsl-bold X "$(q "select jsonb_set('$L'::jsonb, '{background,dim}', '81')")" null 2)|$(sd $A 63008 'Bad Key' X "$L" null 0)|$(sd $A 63009 tsl-x '' "$L" null 0)|$(sd $A 63010 tsl-x "$(printf 'n%.0s' $(seq 61))" "$L" null 0)" = 'layout_invalid|key_invalid|name_invalid|name_invalid' ] || fail "0063: invalid design"
[ "$(sd $A 63011 tsl-x X "$L" "'../x.webp'" 0)|$(sd $A 63012 tsl-x X "$L" "'/abs.webp'" 0)|$(sd $A 63013 tsl-x X "$L" "'a b.webp'" 0)|$(sd $A 63014 tsl-x X '[]' null 0)|$(dv tsl-bold)|$(dv tsl-x)" = 'layout_invalid|layout_invalid|layout_invalid|layout_invalid|2|none' ] || fail "0063: invalid design wrote"
[ "$(q "select count(*) from app.activity_log where table_name = 'template_design' and actor = '$A' and tournament_id is null")" = 2 ] || fail "0063: saves not logged"
# Others: refused, nothing for anon, the table and the admin list hidden from clients.
[ "$(sd $B 63015 tsl-bold X "$L" null 2)|$(sd $U 63016 tsl-bold X "$L" null 2)|$(dv tsl-bold)" = 'not_authorized|email_not_verified|2' ] || fail "0063: a non-admin or an unverified account saved"
for f in "save_template_design('$(cmd 63017)', 'tsl-bold', 'X', '$L'::jsonb, null, 2)" "template_designs()" "template_design_for('$TC')" "is_platform_admin()" "template_layout_valid('$L'::jsonb)"; do
  out=$(as anon "select app.$f" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0063: anon can execute $f: $out"
  out=$(as $A "select app.$f" 2>&1 || true)
  case $f in is_platform_admin*|template_layout_valid*) [[ $out == *"permission denied for function"* ]] || fail "0063: a client can execute $f: $out";; esac
done
for t in platform_admin template_design; do out=$(as $A "select count(*) from app.$t" 2>&1 || true); [[ $out == *"permission denied for table"* ]] || fail "0063: a client reads $t: $out"; done
[ "$(as $A "select jsonb_array_length(app.template_designs())")|$(as $A "select app.template_designs() -> 0 ->> 'key'")|$(as $B "select app.template_designs()")" = '1|tsl-bold|[]' ] || fail "0063: designs list"
# template_design_for: the delivered key's design for a member; none for a non-member, an undelivered request, an unknown key or a Tournament with no request.
[ "$(sd $A 63018 sample 'Sample' "$L" "'$T1/sample.webp'" 0)" = ok ] || fail "0063: sample design"
[ "$(dfor $A $TC)" = "{\"layout\": $(q "select '$L'::jsonb"), \"background_path\": \"$T1/sample.webp\"}" ] || fail "0063: member read: $(dfor $A $TC)"
[ "$(dfor $B $TC)|$(dfor $A $TE)|$(dfor $A $TD)" = 'none|none|none' ] || fail "0063: non-member, no request or other Tournament read a design"
q "update app.custom_template set status = 'in_progress' where tournament_id = '$TC'" >/dev/null
[ "$(dfor $A $TC)" = none ] || fail "0063: an undelivered request gave a design"
q "update app.custom_template set status = 'delivered', template_key = 'nodesign' where tournament_id = '$TC'" >/dev/null
[ "$(dfor $A $TC)" = none ] || fail "0063: a key with no design gave one"
q "update app.custom_template set template_key = 'sample' where tournament_id = '$TC'" >/dev/null
[ "$(dfor $A $TC | cut -c1-10)" = '{"layout":' ] || fail "0063: restored delivery lost its design"

# --- 0064 (TB-2): admins can ask whether they are one, and upload backgrounds under platform/; Tournament folders are unchanged.
[ "$(as $A "select app.am_platform_admin()")|$(as $B "select app.am_platform_admin()")" = 't|f' ] || fail "0064: am_platform_admin"
out=$(as anon "select app.am_platform_admin()" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0064: anon can execute am_platform_admin: $out"
obj $A tournament-assets "platform/backgrounds/bg-64.webp" >/dev/null || fail "0064: admin cannot write platform/"
! obj $B tournament-assets "platform/backgrounds/bg-64b.webp" >/dev/null 2>&1 || fail "0064: an Organiser wrote platform/"
! obj anon tournament-assets "platform/backgrounds/bg-64c.webp" >/dev/null 2>&1 || fail "0064: anon wrote platform/"
! obj $A tournament-assets "platformx/bg.webp" >/dev/null 2>&1 || fail "0064: admin wrote a look-alike folder"
obj $A tournament-assets "$TC/logo-64.webp" >/dev/null || fail "0064: member cannot upload to the Tournament folder"
! obj $A tournament-assets "00000000-0000-4000-8000-0000000000aa/logo-64.webp" >/dev/null 2>&1 || fail "0064: member wrote into another tournament's folder"
! obj $B tournament-assets "$TC/logo-64b.webp" >/dev/null 2>&1 || fail "0064: non-member wrote into the folder"
[ "$(as $B "select count(*) from storage.objects where name like 'platform/%'")|$(as $A "select count(*) from storage.objects where name like 'platform/%'")" = '0|1' ] || fail "0064: platform/ select scope"
q "delete from storage.objects where name in ('platform/backgrounds/bg-64.webp', '$TC/logo-64.webp')" >/dev/null

# --- 0065 (TB-3): an admin reads every request and delivers a saved design. TC is delivered 'sample'; TE has no request; B is an Organiser (not an admin); U is unverified.
dd() { tc "$1" "deliver_template_design('$(cmd "$2")', '$3', '$4')"; }
ck() { q "select status || ' ' || coalesce(template_key, '-') || ' ' || (delivered_at is not null)::text from app.custom_template where tournament_id = '$TC'"; }
d0=$(q "select delivered_at from app.custom_template where tournament_id = '$TC'")
[ "$(as $A "select jsonb_array_length(app.template_requests())")|$(as $A "select app.template_requests() -> 0 ->> 'tournament_id'")|$(as $B "select app.template_requests()")" = "$(q "select count(*) from app.custom_template")|$TC|[]" ] || fail "0065: request list"
[ "$(as $A "select (app.template_requests() -> 0) ?& array['tournament_name','brief','status','template_key','requested_at','delivered_at']")|$(as $A "select (select count(*) from jsonb_object_keys(app.template_requests() -> 0))")" = 't|7' ] || fail "0065: request fields"
out=$(as anon "select app.template_requests()" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0065: anon can execute template_requests: $out"
# Deliver, re-deliver (key replaced, date kept), and the refusals that write nothing.
[ "$(dd $A 65001 $TC tsl-bold)|$(ck)|$(q "select delivered_at = '$d0' from app.custom_template where tournament_id = '$TC'")" = 'ok|delivered tsl-bold true|t' ] || fail "0065: deliver"
[ "$(q "select count(*) from app.activity_log where tournament_id = '$TC' and table_name = 'custom_template' and reason = 'Custom template delivered' and actor = '$A'")" -ge 1 ] || fail "0065: not logged with its reason"
[ "$(as $A "select app.deliver_template_design('$(cmd 65001)', '$TC', 'tsl-bold')->>'code' is null")" = t ] || fail "0065: replay"
[ "$(dd $A 65002 $TC sample)|$(ck)" = 'ok|delivered sample true' ] || fail "0065: re-deliver"
[ "$(dd $A 65003 $TC nothing)|$(dd $A 65004 $TC 'Bad Key')|$(dd $A 65005 $TE sample)|$(dd $A 65006 a0580000-0000-4000-8000-0000000000ff sample)|$(ck)" = 'design_missing|design_missing|not_entitled|not_entitled|delivered sample true' ] || fail "0065: refusals"
[ "$(dd $B 65007 $TC tsl-bold)|$(dd $U 65008 $TC tsl-bold)|$(ck)" = 'not_authorized|email_not_verified|delivered sample true' ] || fail "0065: a non-admin delivered"
out=$(as anon "select app.deliver_template_design('$(cmd 65009)', '$TC', 'sample')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0065: anon can execute deliver_template_design: $out"
[ "$(q "select count(*) from app.custom_template where tournament_id = '$TE'")" = 0 ] || fail "0065: a request was invented"
# After delivery the Organiser reads the design and may choose it.
[ "$(dd $A 65010 $TC tsl-bold)|$(as $A "select app.template_design_for('$TC') -> 'layout' -> 'version'")|$(q "select template_key from app.custom_template where tournament_id = '$TC'")" = 'ok|1|tsl-bold' ] || fail "0065: the Organiser does not read the delivered design"
[ "$(tpl $A 65011 $TC $(tv $TC) custom)" = ok ] || fail "0065: set_template custom after delivery"
dd $A 65012 $TC sample >/dev/null

# --- 0066 (LINEUP-2): the lineups scene. TO's On-air Match OM1 is put back to live with its current Teams LH v LV; shirt numbers and names only reach the state while the scene is lineups.
LH=$(q "select home_team_id from app.match where id = '$OM1'") LV=$(q "select away_team_id from app.match where id = '$OM1'")
LP1=a0660000-0000-4000-8000-000000000001 LP2=a0660000-0000-4000-8000-000000000002 LP3=a0660000-0000-4000-8000-000000000003 LP4=a0660000-0000-4000-8000-000000000004
q "update app.match set scoring_device = '$SCA', status = 'live', clock = '{\"running\": true, \"anchor_at\": \"2030-01-01T09:00:00Z\", \"elapsed_ms\": 5000, \"period\": 1, \"interval\": false}' where id = '$OM1'; update app.live_state set on_air_match_id = '$OM1', scene_override = null, scene_stamp = null where tournament_id = '$TO';
  insert into app.player (id, tournament_id, name, date_of_birth, photo_path, is_cutout) values ('$LP1', '$TO', 'Zed Late', '2001-02-03', '$TO/ph.webp', true), ('$LP2', '$TO', 'Amy First', '2002-02-03', null, null),
    ('$LP3', '$TO', 'No Number', '2003-02-03', null, null), ('$LP4', '$TO', 'Away Bee', '2004-02-03', null, null);
  insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$TO', '$LH', '$LP1', 7), ('$TO', '$LH', '$LP2', 7 + 1), ('$TO', '$LH', '$LP3', 9), ('$TO', '$LV', '$LP4', 3);
  update app.squad_entry set shirt_number = null where player_id = '$LP3';
  insert into app.match_lineup (tournament_id, season_id, match_id, team_id, side, starters, bench, kit_colour) values
    ('$TO', '$SO', '$OM1', '$LH', 'home', '{$LP1,$LP2}', '{$LP3}', '#112233')" >/dev/null
lu() { q "select coalesce(state->'lineups', 'null'::jsonb) from app.overlay_state where tournament_id='$TO'"; }
# One line-up only: the forced scene falls back to the automatic one, nothing is shown.
[ "$(ssc $A 66001 lineups)|$(scn)|$(lu)|$(lsc $A)" = 'ok|score_bug|null|lineups' ] || fail "0066: lineups without both line-ups: $(ovs)"
q "insert into app.match_lineup (tournament_id, season_id, match_id, team_id, side, starters, bench, kit_colour) values ('$TO', '$SO', '$OM1', '$LV', 'away', '{$LP4}', '{}', '#445566')" >/dev/null
[ "$(scn)" = lineups ] || fail "0066: both line-ups confirmed but the scene is $(scn)"
[ "$(q "select (state->'lineups'->'home'->>'code') || (state->'lineups'->'away'->>'code') || '|' || (state->'lineups'->'home'->>'kit') from app.overlay_state where tournament_id='$TO'")" = "$(q "select h.code || a.code from app.team h, app.team a where h.id = '$LH' and a.id = '$LV'")|#112233" ] || fail "0066: Team code or kit: $(lu)"
[ "$(q "select (state->'lineups'->'home'->'starters')::text || (state->'lineups'->'home'->'bench')::text || (state->'lineups'->'away'->'starters')::text from app.overlay_state where tournament_id='$TO'")" \
  = '[{"name": "Zed Late", "number": 7}, {"name": "Amy First", "number": 8}][{"name": "No Number", "number": null}][{"name": "Away Bee", "number": 3}]' ] || fail "0066: line-up rows: $(lu)"
[ "$(q "select count(*) from (select jsonb_object_keys(p) from app.overlay_state, jsonb_array_elements(state->'lineups'->'home'->'starters' || (state->'lineups'->'home'->'bench') || (state->'lineups'->'away'->'starters')) p where tournament_id='$TO' group by 1) k")" = 2 ] || fail "0066: a Player carries more than number and name"
[ "$(q "select (state::text ~* '(photo|dob|date_of_birth|eligib)')::text from app.overlay_state where tournament_id='$TO'")" = false ] || fail "0066: private Player data in the state"
# A Player leaves the line-up: gone from the state. A number change shows.
q "update app.match_lineup set starters = '{$LP1}' where match_id = '$OM1' and team_id = '$LH'; update app.squad_entry set shirt_number = 10 where player_id = '$LP1'" >/dev/null
[ "$(q "select (state->'lineups'->'home'->'starters')::text from app.overlay_state where tournament_id='$TO'")" = '[{"name": "Zed Late", "number": 10}]' ] || fail "0066: a removed Player stayed: $(lu)"
# Auto clears it; anon and a non-member are refused; the scoring phone may; a period change clears the override as for any scene.
[ "$(ssc $A 66002 auto)|$(scn)|$(lu)" = 'ok|score_bug|null' ] || fail "0066: Auto: $(ovs)"
[ "$(ssc $SCA 66003 lineups)|$(scn)|$(ssc $B 66004 auto)|$(scn)" = 'ok|lineups|not_authorized|lineups' ] || fail "0066: phone / non-member"
[ "$(q "select count(*) from app.command_result where command_id = '$(cmd 66004)' and result->>'ok' = 'true'")" = 0 ] || fail "0066: a refused scene command succeeded"
out=$(as anon "select app.set_scene('$(cmd 66005)', '$SO', 'lineups')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0066: anon can execute set_scene: $out"
r66="$(np $SCA 66006)|$(scn)|$(lu)"; [ "$r66" = 'ok|break|null' ] || fail "0066: half-time kept the line-ups scene: $r66"
q "delete from app.match_lineup where match_id = '$OM1'; update app.live_state set scene_override = null, scene_stamp = null where tournament_id = '$TO'" >/dev/null

# --- 0087: designs, formations and goals on the stream (TO's On-air Match OM1, Teams LH v LV as above).
q "update app.squad_entry set positions = case player_id when '$LP1' then '{FW}'::text[] when '$LP2' then '{DF,MF}'::text[] else '{GK}'::text[] end where player_id in ('$LP1', '$LP2', '$LP3');
  insert into app.match_lineup (tournament_id, season_id, match_id, team_id, side, starters, bench, kit_colour, formation) values ('$TO', '$SO', '$OM1', '$LH', 'home', '{$LP1,$LP2,$LP3}', '{}', '#112233', '1-1'),
    ('$TO', '$SO', '$OM1', '$LV', 'away', '{$LP4}', '{}', '#445566', null)" >/dev/null
[ "$(ssc $A 87010 lineups)|$(q "select (select string_agg(x->>'name', ',' order by n) from jsonb_array_elements(state#>'{lineups,home,starters}') with ordinality t(x, n)) || '|' || (state#>>'{lineups,home,formation}') || '|' || (state#>'{lineups,away,formation}')::text from app.overlay_state where tournament_id='$TO'")" \
  = 'ok|No Number,Amy First,Zed Late|1-1|null' ] || fail "0087: formation order: $(lu)"
q "delete from app.match_lineup where match_id = '$OM1'; update app.live_state set scene_override = null, scene_stamp = null where tournament_id = '$TO';
  delete from app.match_event where match_id = '$OM1' and kind = 'goal';
  insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id, own_goal, created_at) values
    ('a0870000-0000-4000-8000-000000000001', '$TO', '$SO', '$OM1', 'goal', 1, 7, now(), '$LH', '$LP1', false, now()),
    ('a0870000-0000-4000-8000-000000000002', '$TO', '$SO', '$OM1', 'goal', 1, 3, now() - interval '9 minutes', '$LV', null, true, now())" >/dev/null
g87() { q "select string_agg(concat_ws(':', x->>'side', x->>'name', x->>'number', x->>'minute', x->>'own_goal', (x->>'at' is not null)::text), ' ' order by n) from jsonb_array_elements((select state#>'{match,goals}' from app.overlay_state where tournament_id='$TO')) with ordinality t(x, n)"; }
[ "$(g87)" = 'away:3:true:false home:Zed Late:10:7:false:true' ] || fail "0087: goals: $(g87)"
q "update app.match_event set deleted_at = now() where id = 'a0870000-0000-4000-8000-000000000001'" >/dev/null
[ "$(g87)" = 'away:3:true:false' ] || fail "0087: a deleted goal stayed: $(g87)"
[ "$(q "select (state::text ~* '(photo|dob|date_of_birth|eligib|contact)')::text from app.overlay_state where tournament_id='$TO'")" = false ] || fail "0087: private data in the state"
# 0088: cards and substitutions; a red after two yellows is a second yellow; one sent late is left out, a deleted one goes.
ev88() { printf "('a0880000-0000-4000-8000-00000000000%s', '$TO', '$SO', '$OM1', '%s', 1, %s, now() - interval '%s minutes', '$LH', '%s', %s, %s, now() + interval '%s seconds')" "$1" "$2" "$1" "$3" "$4" "$5" "$6" "$1"; }
q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id, card, player_on_id, created_at) values
  $(ev88 1 card 0 $LP1 "'yellow'" null), $(ev88 2 card 9 $LP2 "'yellow'" null), $(ev88 3 sub 0 $LP2 null "'$LP3'"), $(ev88 4 card 0 $LP1 "'yellow'" null), $(ev88 5 card 0 $LP1 "'red'" null)" >/dev/null
m88() { q "select string_agg(concat_ws(':', x->>'kind', x->>'side', x->>'name', x->>'number', x->>'card', x->>'on_name', x->>'minute'), ' ' order by n) from jsonb_array_elements((select state#>'{match,moments}' from app.overlay_state where tournament_id='$TO')) with ordinality t(x, n)"; }
[ "$(m88)" = 'card:home:Zed Late:10:yellow:1 sub:home:Amy First:8:No Number:3 card:home:Zed Late:10:yellow:4 card:home:Zed Late:10:second_yellow:5' ] || fail "0088: moments: $(m88)"
q "update app.match_event set deleted_at = now() where id = 'a0880000-0000-4000-8000-000000000004'" >/dev/null
[ "$(m88)" = 'card:home:Zed Late:10:yellow:1 sub:home:Amy First:8:No Number:3 card:home:Zed Late:10:red:5' ] || fail "0088: a deleted card stayed, or a plain red reads as a second yellow: $(m88)"
q "delete from app.match_event where id::text like 'a0880000-%'" >/dev/null
q "delete from app.match_event where id in ('a0870000-0000-4000-8000-000000000001', 'a0870000-0000-4000-8000-000000000002')" >/dev/null

# --- 0090: photos of the starters, only in maidan and kuna, only on air and only with consent; anon reads such a photo and no other. LP1 has consent, LP2 has none.
F90="$TO/$LH/$LP1/a0900000-0000-4000-8000-000000000001.webp" N90="$TO/$LH/$LP2/a0900000-0000-4000-8000-000000000002.webp"
L90=$(q "select coalesce((select layout from app.overlay_layout where tournament_id='$TO')::text, 'none')")
q "update app.player set photo_path = case id when '$LP1' then '$F90' else '$N90' end, is_cutout = true where id in ('$LP1', '$LP2');
  insert into storage.objects (bucket_id, name) values ('player-photos', '$F90'), ('player-photos', '$N90');
  insert into app.photo_consent (tournament_id, player_id, season_id, consent_given, given_by) values ('$TO', '$LP1', '$SO', true, 'Mina Late');
  insert into app.overlay_layout (tournament_id, layout) values ('$TO', jsonb_set('$L'::jsonb, '{design}', '\"glass\"')) on conflict (tournament_id) do update set layout = excluded.layout;
  insert into app.match_lineup (tournament_id, season_id, match_id, team_id, side, starters, bench, kit_colour) values ('$TO', '$SO', '$OM1', '$LH', 'home', '{$LP1,$LP2}', '{$LP3}', '#112233'), ('$TO', '$SO', '$OM1', '$LV', 'away', '{$LP4}', '{}', '#445566')" >/dev/null
f90() { q "select coalesce(string_agg(coalesce(x->>'photo', 'null'), ',' order by n), 'none') from jsonb_array_elements((select state#>'{lineups,home,starters}' from app.overlay_state where tournament_id='$TO')) with ordinality t(x, n) where x ? 'photo'"; }
a90() { as anon "set local storage.operation to 'storage.object.get_authenticated'; select coalesce(string_agg(name, ','), 'none') from storage.objects where bucket_id = 'player-photos'"; }
[ "$(ssc $A 90001 lineups)|$(f90)|$(a90)" = 'ok|none|none' ] || fail "0090: a photo in another design: $(f90) $(a90)"
for d in maidan kuna; do
  q "update app.overlay_layout set layout = jsonb_set(layout, '{design}', '\"$d\"') where tournament_id = '$TO'" >/dev/null
  [ "$(f90)|$(a90)" = "null,$F90|$F90" ] || fail "0090: $d: photos $(f90), anon reads $(a90)"
done
# 0091: only the download; a signed link would outlive the scene and the consent.
for o in storage.object.sign storage.object.sign_many storage.object.list storage.object.list_v2 storage.s3.object.get ''; do
  [ "$(as anon "set local storage.operation to '$o'; select count(*) from storage.objects where bucket_id = 'player-photos'")" = 0 ] || fail "0091: anon may do '$o' with a photo on air"
done
[ "$(q "select (state#>'{lineups,home,bench}')::text || (state#>>'{branding,name}') from app.overlay_state where tournament_id='$TO'")" = "[{\"name\": \"No Number\", \"number\": null}]$(q "select name from app.tournament where id = '$TO'")" ] || fail "0090: bench or Tournament name"
[ "$(as anon "with d as (delete from storage.objects where bucket_id = 'player-photos' returning 1) select count(*) from d")" = 0 ] || fail "0090: anon deleted a photo"
# Consent withdrawn while on air: gone from the state and closed at once; given again it is back.
q "update app.photo_consent set consent_given = false, given_by = null where player_id = '$LP1' and season_id = '$SO'" >/dev/null
[ "$(f90)|$(a90)" = 'null,null|none' ] || fail "0090: a photo stayed after consent was withdrawn: $(f90) $(a90)"
q "update app.photo_consent set consent_given = true, given_by = 'Mina Late' where player_id = '$LP1' and season_id = '$SO'" >/dev/null
[ "$(f90)|$(a90)" = "null,$F90|$F90" ] || fail "0090: a photo did not come back"
q "update app.player set is_cutout = false where id = '$LP1'" >/dev/null
[ "$(f90)|$(a90)" = 'null,null|none' ] || fail "0090: a photo with its background is shown"
q "update app.player set is_cutout = true where id = '$LP1'" >/dev/null
[ "$(ssc $A 90002 auto)|$(f90)|$(a90)" = 'ok|none|none' ] || fail "0090: a photo is open off air: $(a90)"
q "delete from app.match_lineup where match_id = '$OM1'; delete from app.photo_consent where player_id = '$LP1'; delete from storage.objects where name in ('$F90', '$N90');
  update app.player set photo_path = null, is_cutout = null where id = '$LP2'; update app.live_state set scene_override = null, scene_stamp = null where tournament_id = '$TO'" >/dev/null
if [ "$L90" = none ]; then q "delete from app.overlay_layout where tournament_id = '$TO'" >/dev/null; else q "update app.overlay_layout set layout = '$L90'::jsonb where tournament_id = '$TO'" >/dev/null; fi

# --- 0067 (OV-1): an Organiser makes a new Overlay link. A is an Organiser of TO; SCA is a Scorer phone of SO; B is not a member.
rok() { tc "$1" "rotate_overlay_key('$(cmd "$2")', '$TO')"; }
k0=$(ovk); s0=$(ovs)
[ "$(rok $SCA 67001)|$(rok $B 67002)|$(ovk)" = "not_authorized|not_authorized|$k0" ] || fail "0067: a Scorer phone or non-member rotated: $(rok $SCA 67001)"
out=$(as anon "select app.rotate_overlay_key('$(cmd 67003)', '$TO')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0067: anon can execute rotate_overlay_key: $out"
[ "$(rok $A 67004)" = ok ] || fail "0067: Organiser refused"
k1=$(ovk)
[ "$k1" != "$k0" ] && [ "${#k1}" -ge 43 ] || fail "0067: key not replaced"
[ "$(as $A "select app.overlay_link('$TO')->>'key'")" = "$k1" ] || fail "0067: overlay_link does not return the new key"
[ "$(q "select app.overlay_by_key('$k0') is null")|$(q "select app.overlay_by_key('$k1') = state from app.overlay_state where tournament_id = '$TO'")" = 't|t' ] || fail "0067: old or new key lookup"
[ "$(q "select payload = '{}'::jsonb from realtime.sent where topic = 'overlay:$k0' order by id desc limit 1")|$(q "select payload = '$s0'::jsonb from realtime.sent where topic = 'overlay:$k1' order by id desc limit 1")" = 't|t' ] \
  || fail "0067: old topic not blanked or new topic not sent"
[ "$(as $A "select count(*) from app.activity_view where command_id = '$(cmd 67004)' and table_name = 'overlay_state' and reason = 'Overlay link replaced'")" = 1 ] || fail "0067: not in the Activity log"
[ "$(q "select count(*) from app.activity_log where tournament_id = '$TO' and (before::text like '%$k0%' or after::text like '%$k0%' or before::text like '%$k1%' or after::text like '%$k1%' or reason like '%$k0%' or reason like '%$k1%')")" = 0 ] || fail "0067: the key is in the Activity log"
[ "$(rok $A 67004)|$(ovk)" = "ok|$k1" ] || fail "0067: replay rotated again"
[ "$(rok $A 67005)|$([ "$(ovk)" != "$k1" ] && echo changed)" = 'ok|changed' ] || fail "0067: a second command did not rotate"
[ "$(q "select count(*) from app.command_result where command_id in ('$(cmd 67001)', '$(cmd 67002)', '$(cmd 67003)') and result->>'ok' = 'true'")" = 0 ] || fail "0067: a refused command succeeded"

# --- 0068 (SC-1): the phones that held a Match read its pack. S26 (above): D21 took HV1 and HV4, handed HV1 to D22 and took it back; HV3 was held by D24 and an Organiser; HV2 stays live.
q "update app.match set status = 'finished' where id in ('$HV1', '$HV3')" >/dev/null
sp() { as "$1" "select coalesce(app.scorer_pack('$2')::text, 'null')"; }
sm() { as "$1" "select coalesce(jsonb_path_query_array(app.scored_matches('$S26'), '\$.match_id')::text, '[]')"; }
ms_who() { q "select coalesce(string_agg(user_id::text, ',' order by user_id), '') from app.match_scorer where match_id='$1'"; }
[ "$(ms_who $HV1)|$(ms_who $HV4)" = "$D21,$D22|$D21" ] || fail "0068: holders recorded: $(ms_who $HV1)|$(ms_who $HV4)"
# Another phone gets scoring of live HV2 (take-over moves scoring_device the same way): it is recorded too.
q "update app.match set scoring_device = '$D24' where id = '$HV2'" >/dev/null
[ "$(ms_who $HV2 | grep -c "$D24")" = 1 ] || fail "0068: a new holder is not recorded: $(ms_who $HV2)"
# Backfill: empty the table and apply the file again; the same holders come back.
q "delete from app.match_scorer" >/dev/null
psql < "$dir/0068_scorer_packs.sql" >/dev/null
psql < "$dir/0069_scorer_pack_live.sql" >/dev/null  # 0068 re-created scorer_pack as finished-only; 0069 runs again over it
[ "$(q "select count(*) from app.match m where m.scoring_device is not null and not exists (select 1 from app.match_scorer w where w.match_id = m.id and w.user_id = m.scoring_device)")" = 0 ] || fail "0068: backfill missed a current holder"
[ "$(ms_who $HV1)|$(ms_who $HV4)" = "$D21,$D22|$D21" ] || fail "0068: backfill: $(ms_who $HV1)|$(ms_who $HV4)"
# The pack: the scoring phones get it; nobody else does.
[ "$(sp $D21 $HV1)" != null ] && [ "$(sp $D22 $HV1)" != null ] && [ "$(sp $D21 $HV4)" != null ] || fail "0068: a scoring phone has no pack"
[ "$(sp $D21 $HV3)|$(sp $D22 $HV4)|$(sp $D24 $HV1)|$(sp $D23 $HV1)|$(sp $D7 $HV1)|$(sp $A $HV1)|$(sp $B $HV1)|$(sp anon $HV1)" = 'null|null|null|null|null|null|null|null' ] \
  || fail "0068: a pack reached a phone that did not score the finished Match"
[ "$(as $D21 "select (select string_agg(k, ',' order by k) from jsonb_object_keys(j) k)||'/'||(select string_agg(k, ',' order by k) from jsonb_object_keys(j->'tournament') k)||'/'||(select string_agg(k, ',' order by k) from jsonb_object_keys(j->'season') k)||'/'||jsonb_typeof(j->'sponsors') from app.scorer_pack('$HV1') j")" \
  = 'design,season,sponsors,tournament/brand_primary,brand_secondary,delivered,id,logo_path,name,template/id,paid,venue/array' ] || fail "0068: pack keys"
[ "$(as $D21 "select (j->'tournament'->>'id')||(j->'season'->>'id') = '$T15'||'$S26' from app.scorer_pack('$HV1') j")" = t ] || fail "0068: pack ids"
q "insert into app.sponsor (id, tournament_id, season_id, logo_path, caption) values ('$(cmd 68010)', '$T15', '$S26', 'x/logo.webp', 'Himal Cement')" >/dev/null
[ "$(as $D21 "select (j->'sponsors'->0->>'caption')||'|'||(j->'season'->>'paid') from app.scorer_pack('$HV1') j")" = 'Himal Cement|false' ] || fail "0068: pack sponsors and tier"
out=$(sp $D21 $HV1)
for w in email photo date_of_birth dob '@'; do [[ $out != *"$w"* ]] || fail "0068: pack contains $w"; done
# 0069 (FT-1): a live Match's pack too, to the phones that held it only; a scheduled Match still gets none.
[ "$(as $D21 "select (select string_agg(k, ',' order by k) from jsonb_object_keys(j) k) from app.scorer_pack('$HV2') j")" = 'design,season,sponsors,tournament' ] && [ "$(sp $D24 $HV2)" != null ] || fail "0069: a live Match's holder has no pack"
[ "$(sp $D22 $HV2)|$(sp $D23 $HV2)|$(sp $D7 $HV2)|$(sp $A $HV2)|$(sp anon $HV2)" = 'null|null|null|null|null' ] || fail "0069: a live pack reached a phone that never held the Match"
q "update app.match set status = 'scheduled' where id = '$HV2'" >/dev/null
[ "$(sp $D21 $HV2)|$(sp $D24 $HV2)" = 'null|null' ] || fail "0069: a scheduled Match has a pack"
q "update app.match set status = 'live' where id = '$HV2'" >/dev/null
# The list: only the phone's finished Matches, newest first; empty for the rest.
[ "$(sm $D21)|$(sm $D22)|$(sm $D24)|$(sm $D23)|$(sm $D7)|$(sm $A)|$(sm anon)" = "[\"$HV4\", \"$HV1\"]|[\"$HV1\"]|[\"$HV3\"]|[]|[]|[]|[]" ] || fail "0068: scored_matches: $(sm $D21)|$(sm $D22)|$(sm $D24)"
[ "$(as $D21 "select (j->0->>'home_code')||(j->0->>'away_code')||(j->0->>'round') from app.scored_matches('$S26') j")" = 'NNTTWNGroup A' ] || fail "0068: scored_matches fields"
# No client reads the table; revoking a phone cuts it off from the pack and the list.
[ "$(as $D21 "select count(*) from app.match_scorer" 2>&1 | grep -c 'permission denied')" = 1 ] || fail "0068: a client reads match_scorer"
q "update app.scorer_device set status = 'revoked', revoked_at = now() where user_id = '$D22'" >/dev/null
[ "$(sp $D22 $HV1)|$(sm $D22)" = 'null|[]' ] && [ "$(sp $D21 $HV1)" != null ] || fail "0068: a revoked phone still reads the pack"
out=$(as anon "select app.scorer_pack('$HV1')" 2>&1) || true
[ "$(psql -c "select has_function_privilege('anon','app.scorer_pack(uuid)','execute') and has_function_privilege('authenticated','app.scored_matches(uuid)','execute') and not has_function_privilege('anon','app.match_scorer_record()','execute')")" = t ] || fail "0068: grants"

# --- 0071 (FT-5): withdrawals and walkovers. S71 of T15 (started; A organises it): Group A W1..W4 (all six Matches; W1 v W2 finished 2-0), Group B W5..W7,
# knockout K1 (W5 v W1), K2 (W2 v W6) and K3 (Winner K1 v Winner K2); D71 is an approved Scorer phone. S72 (registration) has V1..V3.
S71=21111111-0000-4000-8000-000000007101 S72=21111111-0000-4000-8000-000000007102 D71=d7111111-0000-4000-8000-000000000071
fwt() { printf '79111111-0000-4000-8000-%012d' "$1"; }
fwm() { printf '7a111111-0000-4000-8000-%012d' "$1"; }
q "insert into auth.users (id, is_anonymous) values ('$D71', true)" >/dev/null
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time, structure, group_count, teams_per_group, qualifiers_per_group)
   values ('$S71', '$T15', 71, 'started', 2, 2, 2, 20, false, 'groups_knockout', 2, 4, 2),
          ('$S72', '$T15', 72, 'registration', 2, 2, 2, 20, false, 'groups_knockout', 2, 3, 2)" >/dev/null
for i in 1 2 3 4 5 6 7 8 9 10; do
  s=$S71; [ $i -gt 7 ] && s=$S72
  q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(fwt $i)', '$T15', '$s', 'Walk team $i', 'W$i', 'approved')" >/dev/null
done
for i in 1 2 3 4; do q "insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T15', '$S71', 1, $i, '$(fwt $i)')" >/dev/null; done
for i in 5 6 7; do q "insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T15', '$S71', 2, $((i - 4)), '$(fwt $i)')" >/dev/null; done
for i in 8 9 10; do q "insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T15', '$S72', 1, $((i - 7)), '$(fwt $i)')" >/dev/null; done
fgm() { q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id) values ('$(fwm "$1")', '$T15', '$2', 'group', 'Group', $1, '$(fwt "$3")', '$(fwt "$4")')" >/dev/null; }
fgm 1 $S71 1 2; fgm 2 $S71 1 3; fgm 3 $S71 1 4; fgm 4 $S71 2 3; fgm 5 $S71 2 4; fgm 6 $S71 3 4; fgm 7 $S71 5 6; fgm 8 $S71 5 7; fgm 9 $S71 6 7
fgm 30 $S72 8 9; fgm 31 $S72 8 10; fgm 32 $S72 9 10
q "insert into app.match (id, tournament_id, season_id, stage, round, label, ord, home_team_id, away_team_id) values
  ('$(fwm 20)', '$T15', '$S71', 'knockout', 'QF', 'K1', 20, '$(fwt 5)', '$(fwt 1)'), ('$(fwm 21)', '$T15', '$S71', 'knockout', 'QF', 'K2', 21, '$(fwt 2)', '$(fwt 6)'),
  ('$(fwm 33)', '$T15', '$S72', 'knockout', 'QF', 'K4', 33, '$(fwt 8)', '$(fwt 9)');
  insert into app.match (id, tournament_id, season_id, stage, round, label, ord, home_src, away_src) values
  ('$(fwm 22)', '$T15', '$S71', 'knockout', 'SF', 'K3', 22, 'Winner K1', 'Winner K2')" >/dev/null
q "insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values
  ('$T15', '$S71', '$D71', 'Walkover phone', 'approved', repeat('0', 64), now() + interval '1 hour')" >/dev/null
# W1 beat W2 2-0 (seeded; the goal trigger is not involved in a seeded result).
q "update app.match set status = 'finished', hg = 2, ag = 0 where id = '$(fwm 1)'" >/dev/null
fwd() { tc "$1" "withdraw_team('$(cmd "$2")', '$(fwt "$3")')"; }
fwdm() { as "$1" "select r->>'message' from app.withdraw_team('$(cmd "$2")', '$(fwt "$3")') r"; }
faw() { tc "$1" "award_walkover('$(cmd "$2")', '$S71', '$(fwm "$3")', '$(fwt "$4")', $(mver "$(fwm "$3")"))"; }
fst() { as $A "select coalesce(string_agg(t.code||':'||s.pts||':'||s.gf, ' ' order by s.grp, s.pos), '-') from app.standings('$S71') s join app.team t on t.id = s.team_id"; }
fms() { q "select status||':'||coalesce(hg::text, '-')||'-'||coalesce(ag::text, '-')||':'||walkover||':'||version from app.match where id='$(fwm "$1")'"; }
fcount() { q "select count(*) from app.match where season_id = '$1'"; }
[ "$(fst)" = 'W1:3:2 W3:0:0 W4:0:0 W2:0:0 W5:0:0 W6:0:0 W7:0:0' ] || fail "0071: table before: $(fst)"
# Fences first: refused callers change nothing; anon can't call; no client writes the new column; the helper is closed.
for who in $B $D71 $G1; do
  [ "$(fwd $who 71000 2)|$(faw $who 71001 20 5)" = 'not_authorized|not_authorized' ] || fail "0071: $who withdrew or awarded: $(fwd $who 71000 2)|$(faw $who 71001 20 5)"
  redo 71000; redo 71001
done
for f in "withdraw_team('$(cmd 71002)', '$(fwt 2)')" "award_walkover('$(cmd 71002)', '$S71', '$(fwm 20)', '$(fwt 5)', 1)" "walkover_step('$(fwm 20)', '$(fwt 5)')"; do
  out=$(as anon "select app.$f" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0071: anon can execute $f: $out"
done
out=$(as $A "select app.walkover_step('$(fwm 20)', '$(fwt 5)')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0071: Organiser can execute walkover_step: $out"
out=$(as $A "update app.match set walkover = true" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "0071: a client writes walkover: $out"
[ "$(fcount $S71)|$(fms 20)|$(q "select status from app.team where id='$(fwt 2)'")" = '12|scheduled:---:false:1|approved' ] || fail "0071: a refused call wrote: $(fcount $S71) $(fms 20)"
# After the start, review_team (approve, return) is still refused; withdrawing is allowed.
[ "$(tc $A "approve_team('$(cmd 71003)', '$(fwt 3)')")|$(tc $A "return_team('$(cmd 71004)', '$(fwt 3)', 'x')")" = 'season_started|season_started' ] || fail "0071: review_team after the start"
# A Team in a live Match can't withdraw; the Match and the Team stay.
q "update app.match set status = 'live' where id = '$(fwm 7)'" >/dev/null
[ "$(fwd $A 71005 5)|$(q "select status from app.team where id='$(fwt 5)'")|$(fcount $S71)" = 'match_live|approved|12' ] || fail "0071: withdrew from a live Match"
[ "$(faw $A 71006 7 5)" = match_live ] || fail "0071: walkover in a live Match"
q "update app.match set status = 'scheduled' where id = '$(fwm 7)'" >/dev/null
# Withdraw W2 after the start: 1 finished (W1 2-0), 2 scheduled (v W3, v W4) and a knockout tie with W6 (known sides).
[ "$(fwdm $A 71007 2)" = 'Withdrawn. 2 Fixtures cancelled, 1 results now 3–0 forfeits, 1 walkovers.' ] || fail "0071: withdraw message: $(fwdm $A 71007 2)"
[ "$(q "select status from app.team where id='$(fwt 2)'")|$(fcount $S71)" = 'withdrawn|10' ] || fail "0071: withdraw W2: $(fcount $S71)"
[ "$(q "select count(*) from app.match where id in ('$(fwm 2)', '$(fwm 3)', '$(fwm 4)', '$(fwm 5)') ")" = 2 ] || fail "0071: the wrong Fixtures were deleted"
[ "$(q "select count(*) from app.match where id in ('$(fwm 4)', '$(fwm 5)')")|$(fms 1)" = '0|finished:2-0:false:2' ] || fail "0071: W2's scheduled Fixtures stayed or its finished one changed: $(fms 1)"
# Its tie went to W6 3-0 as a walkover, with three unknown-scorer goals; the result is derived, never typed.
[ "$(fms 21)|$(tg $(fwm 21) $(fwt 6))|$(tg $(fwm 21) $(fwt 2))" = 'finished:0-3:true:2|3|0' ] || fail "0071: knockout walkover: $(fms 21)"
[ "$(q "select count(*) from app.activity_log where command_id = '$(cmd 71007)' and table_name = 'match_event' and op = 'insert'")|$(q "select count(*) from app.activity_log where command_id = '$(cmd 71007)' and table_name = 'match' and op = 'delete'")" = '3|2' ] || fail "0071: withdraw not in the log"
# The table keeps W2, last, and W1's win over it counts 3-0 (FT-9); K3's second side is now W6.
[ "$(fst)" = 'W1:3:3 W3:0:0 W4:0:0 W2:0:0 W5:0:0 W6:0:0 W7:0:0' ] || fail "0071: table after: $(fst)"
[ "$(as $A "select coalesce(r.away_resolved::text, '-') from app.match_sides('$S71') r where r.match_id = '$(fwm 22)'")" = "$(fwt 6)" ] || fail "0071: Winner K2 did not resolve to W6"
# Again is ok and changes nothing.
[ "$(fwd $A 71008 2)|$(fcount $S71)|$(fms 21)" = 'ok|10|finished:0-3:true:2' ] || fail "0071: withdrawing again"
[ "$(fwd $A 71007 2)" = ok ] || fail "0071: replay"
# award_walkover: refusals first, then K1 to W1.
[ "$(faw $A 71010 20 7)|$(faw $A 71011 21 6)|$(faw $A 71012 22 6)|$(faw $A 71013 1 1)|$(fms 20)" = 'team_invalid|match_finished|team_invalid|match_finished|scheduled:---:false:1' ] || fail "0071: award refusals: $(faw $A 71010 20 7)"
[ "$(tc $A "award_walkover('$(cmd 71014)', '$S71', '$(fwm 20)', '$(fwt 1)', 9)")|$(tc $A "award_walkover('$(cmd 71015)', '$S71', '$(fwm 20)', null, 1)")" = 'version_conflict|team_invalid' ] || fail "0071: award version or null winner"
[ "$(faw $A 71016 20 1)|$(fms 20)|$(tg $(fwm 20) $(fwt 1))|$(tg $(fwm 20) $(fwt 5))" = 'ok|finished:0-3:true:2|3|0' ] || fail "0071: award K1: $(fms 20)"
[ "$(as $A "select (app.console_match('$(fwm 20)')->'match'->>'walkover')||(app.console_match('$(fwm 1)')->'match'->>'walkover')")" = truefalse ] || fail "0071: console_match walkover"
[ "$(as $A "select coalesce(r.home_resolved::text, '-') from app.match_sides('$S71') r where r.match_id = '$(fwm 22)'")" = "$(fwt 1)" ] || fail "0071: Winner K1 did not resolve to W1"
# A walkover on a finished Match is refused; the replay answers as the first time; the same Match twice is match_finished.
[ "$(faw $A 71016 20 1)|$(faw $A 71017 20 1)|$(fms 20)" = 'ok|match_finished|finished:0-3:true:2' ] || fail "0071: award twice: $(fms 20)"
# A correction turns a walkover into an ordinary result: the flag follows the goals (type_result 1-2 over the 0-3 walkover).
[ "$(tc $A "type_result('$(cmd 71040)', '$S71', '$(fwm 20)', $(mver "$(fwm 20)"), 1, 2)")|$(fms 20)" = 'ok|finished:1-2:false:3' ] || fail "0071: type_result over a walkover: $(fms 20)"
# An unknown Team is refused by authorize.
[ "$(tc $A "withdraw_team('$(cmd 71041)', 'ffffffff-0000-4000-8000-0000000000ff')")" = not_authorized ] || fail "0071: unknown Team"
# Before the start (S72, registration): its Group Fixtures go, its knockout tie is a walkover to the opponent, the table leaves it out.
[ "$(fwdm $A 71020 8)|$(fcount $S72)|$(q "select status||':'||hg||'-'||ag||':'||walkover from app.match where id='$(fwm 33)'")" = 'Withdrawn. 2 Fixtures cancelled, 0 results now 3–0 forfeits, 1 walkovers.|2|finished:0-3:true' ] || fail "0071: withdraw before the start"
[ "$(as $A "select string_agg(t.code, ',' order by s.pos) from app.standings('$S72') s join app.team t on t.id = s.team_id")" = 'W10,W9,W8' ] || fail "0071: a withdrawn group member left the table or did not sort last"
# A finished Season refuses a withdrawal.
q "update app.season set status = 'finished' where id = '$S71'" >/dev/null
[ "$(fwd $A 71021 3)|$(q "select status from app.team where id='$(fwt 3)'")" = 'season_finished|approved' ] || fail "0071: withdrew in a finished Season"


# --- 0071, group rules. S73 (T15, started): Group A W11 W12 W13, Group B W14 W15 W16, Group C W17 W18; semi-finals A1 v B2 and B1 v A2, and a tie C2 v A1.
S73=21111111-0000-4000-8000-000000007103
fpl() { printf '7b111111-0000-4000-8000-%012d' "$1"; }
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time, structure, group_count, teams_per_group, qualifiers_per_group)
   values ('$S73', '$T15', 73, 'started', 2, 2, 2, 20, false, 'groups_knockout', 3, 3, 2)" >/dev/null
for i in 11 12 13 14 15 16 17 18; do
  q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(fwt $i)', '$T15', '$S73', 'Walk team $i', 'W$i', 'approved');
     insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T15', '$S73', $(( i < 14 ? 1 : i < 17 ? 2 : 3 )), $(( i < 14 ? i - 10 : i < 17 ? i - 13 : i - 16 )), '$(fwt $i)');
     insert into app.player (id, tournament_id, name, date_of_birth) values ('$(fpl $i)', '$T15', 'Walk player $i', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$(fwt $i)', '$(fpl $i)', 1)" >/dev/null
done
fm3() { q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status, hg, ag) values ('$(fwm "$1")', '$T15', '$S73', 'group', 'Group', $1, '$(fwt "$2")', '$(fwt "$3")', '${4:-scheduled}', ${5:-null}, ${6:-null})" >/dev/null; }
fm3 40 11 12 finished 1 0; fm3 41 11 13; fm3 42 12 13 finished 0 2; fm3 43 14 15 finished 1 0; fm3 44 15 16 finished 1 0; fm3 45 14 16 finished 1 0; fm3 46 17 18
q "insert into app.match (id, tournament_id, season_id, stage, round, label, ord, home_src, away_src, status) values
  ('$(fwm 50)', '$T15', '$S73', 'knockout', 'SF', 'SF1', 50, 'A1', 'B2', 'scheduled'), ('$(fwm 51)', '$T15', '$S73', 'knockout', 'SF', 'SF2', 51, 'B1', 'A2', 'scheduled'),
  ('$(fwm 52)', '$T15', '$S73', 'knockout', 'SF', 'T3', 52, 'C2', 'A1', 'scheduled');
  select set_config('app.actor', '$A', false);
  insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id) values
  (gen_random_uuid(), '$T15', '$S73', '$(fwm 40)', 'goal', 1, 5, now(), '$(fwt 11)', '$(fpl 11)'),
  (gen_random_uuid(), '$T15', '$S73', '$(fwm 42)', 'goal', 1, 5, now(), '$(fwt 13)', '$(fpl 13)'), (gen_random_uuid(), '$T15', '$S73', '$(fwm 42)', 'goal', 1, 9, now(), '$(fwt 13)', '$(fpl 13)')" >/dev/null
fst3() { as $A "select string_agg(t.code||':'||s.pts, ' ' order by s.grp, s.pos) from app.standings('$S73') s join app.team t on t.id = s.team_id"; }
fts() { as $A "select coalesce(string_agg(player_id::text||'='||goals, ',' order by player_id), '-') from app.season_top_scorers('$S73')"; }
fsd() { as $A "select coalesce(home_resolved::text, '-')||'|'||coalesce(away_resolved::text, '-') from app.match_sides('$S73') where match_id = '$(fwm "$1")'"; }
fvoid() { q "select string_agg(code||':'||results_void, ',' order by code) from app.team where id in ('$(fwt 13)', '$(fwt 15)', '$(fwt 18)')"; }
[ "$(fst3)|$(fts)" = "W13:3 W11:3 W12:0 W14:6 W15:3 W16:0 W17:0 W18:0|$(fpl 11)=1,$(fpl 13)=2" ] || fail "0071: group start: $(fst3) $(fts)"
# Mid-group withdrawal (W13, Group A not complete): its 0-2 loss to W12 is a 3-0 forfeit, its other Fixture goes, Group A is now complete, W13 sorts last and its goals stay on the top scorers.
[ "$(fwdm $A 73001 13)|$(fst3)|$(fts)|$(fvoid)" = "Withdrawn. 1 Fixtures cancelled, 1 results now 3–0 forfeits, 0 walkovers.|W11:3 W12:3 W13:0 W14:6 W15:3 W16:0 W17:0 W18:0|$(fpl 11)=1,$(fpl 13)=2|W13:false,W15:false,W18:false" ] || fail "0071: mid-group withdrawal: $(fst3) $(fts) $(fvoid)"
[ "$(fsd 50)|$(fsd 51)" = "$(fwt 11)|$(fwt 15)|$(fwt 14)|$(fwt 12)" ] || fail "0071: A1/A2 after a mid-group withdrawal: $(fsd 50) $(fsd 51)"
# Group C has one Team left after W18 withdraws: its second position is missing, so the tie C2 v A1 is a walkover to A1 (W11). The Fixture on air goes, and the Overlay goes back to Auto.
q "insert into app.live_state (tournament_id, on_air_match_id, scene_override, scene_stamp) values ('$T15', '$(fwm 46)', 'break', 'x')
   on conflict (tournament_id) do update set on_air_match_id = excluded.on_air_match_id, scene_override = 'break', scene_stamp = 'x'" >/dev/null
[ "$(fwdm $A 73002 18)|$(fms 52)|$(q "select coalesce(on_air_match_id::text, '-')||':'||coalesce(scene_override, '-') from app.live_state where tournament_id = '$T15'")" = 'Withdrawn. 1 Fixtures cancelled, 0 results now 3–0 forfeits, 1 walkovers.|finished:0-3:true:2|-:-' ] || fail "0071: missing position: $(fms 52)"
# Withdrawing after its group is complete: its two results become 3-0 forfeits (to W14 and W16), W16 takes B2 and SF1 is A1 v B2 = W11 v W16, not a walkover.
[ "$(fwdm $A 73003 15)|$(fst3)|$(fms 50)|$(fsd 50)" = "Withdrawn. 0 Fixtures cancelled, 2 results now 3–0 forfeits, 0 walkovers.|W11:3 W12:3 W13:0 W14:6 W16:3 W15:0 W17:0 W18:0|scheduled:---:false:1|$(fwt 11)|$(fwt 16)" ] || fail "0071: post-group withdrawal: $(fst3) $(fms 50) $(fsd 50)"
# A walkover can't go to a withdrawn Team.
q "insert into app.match (id, tournament_id, season_id, stage, round, label, ord, home_team_id, away_team_id) values ('$(fwm 60)', '$T15', '$S73', 'knockout', 'F', 'F1', 60, '$(fwt 14)', '$(fwt 13)')" >/dev/null
[ "$(tc $A "award_walkover('$(cmd 73004)', '$S73', '$(fwm 60)', '$(fwt 13)', 1)")|$(fms 60)" = 'team_invalid|scheduled:---:false:1' ] || fail "0071: walkover to a withdrawn Team"

# --- 0072 (FT-6a): the public page and a minor's name consent. S74 of T15 (started, Fixtures published, starts 2026-11-01): PA (adult Aarav #9, consenting minor Mira #7) v PB
# (non-consenting minor Sunil #10); one finished Match with a goal by each. A organises T15; B is not a member.
S74=21111111-0000-4000-8000-000000007104
PA=79111111-0000-4000-8000-000000007401 PB=79111111-0000-4000-8000-000000007402 PM=7a111111-0000-4000-8000-000000007401
PP1=7b111111-0000-4000-8000-000000007401 PP2=7b111111-0000-4000-8000-000000007402 PP3=7b111111-0000-4000-8000-000000007403
q "insert into app.season (id, tournament_id, number, status, starts_on, fixtures_published_at, starters, max_bench, periods, period_minutes, extra_time, structure)
   values ('$S74', '$T15', 74, 'started', '2026-11-01', now(), 2, 2, 2, 20, false, 'league');
   insert into app.team (id, tournament_id, season_id, name, code, status) values ('$PA', '$T15', '$S74', 'Pub Alpha', 'PA', 'approved'), ('$PB', '$T15', '$S74', 'Pub Beta', 'PB', 'approved');
   insert into app.player (id, tournament_id, name, date_of_birth) values ('$PP1', '$T15', 'Adult Aarav', '1990-01-01'), ('$PP2', '$T15', 'Minor Mira', '2012-05-05'), ('$PP3', '$T15', 'Minor Sunil', '2012-06-06');
   insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$PA', '$PP1', 9), ('$T15', '$PA', '$PP2', 7), ('$T15', '$PB', '$PP3', 10);
   insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id) values ('$PM', '$T15', '$S74', 'league', 'Round 1', 1, '$PA', '$PB');
   insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id)
   select gen_random_uuid(), '$T15', '$S74', '$PM', 'goal', 1, x.m, now(), x.t::uuid, x.p::uuid from (values (5, '$PA', '$PP1'), (9, '$PA', '$PP2'), (12, '$PB', '$PP3')) x(m, t, p)" >/dev/null
ppk() { q "select coalesce((select key from app.public_page_key where tournament_id = '$T15'), '-')"; }
ppj() { as anon "select coalesce(app.public_page('$1')::text, 'null')"; }
pplink() { as $A "select app.public_page_link('$T15')->>'key' is null, app.public_page_link('$T15')->>'enabled'" | tr -d ' '; }
spp() { tc "$1" "set_public_page('$(cmd "$2")', '$T15', $3)"; }
snp() { tc "$1" "set_name_public('$(cmd "$2")', '$PA', '$PP2', $3, $4, $5)"; }
# Off by default: no key yet; a wrong key and a missing key give null; a non-member and anon can do nothing.
[ "$(ppk)|$(pplink)|$(ppj nokey)|$(as $B "select app.public_page_link('$T15') is null")" = '-|t|false|null|t' ] || fail "0072: before the page is on: $(pplink)"
[ "$(spp $B 72001 true)|$(ppk)" = 'not_authorized|-' ] || fail "0072: a non-member turned the page on"
out=$(as anon "select app.set_public_page('$(cmd 72002)', '$T15', true)" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0072: anon can execute set_public_page: $out"
out=$(as anon "select app.public_page_link('$T15')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0072: anon can execute public_page_link: $out"
out=$(as anon "select app.public_name('$PP2', '$S74')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0072: anon can execute public_name: $out"
out=$(as anon "select count(*) from app.public_page_key" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "0072: anon reads public_page_key: $out"
out=$(as $A "select count(*) from app.public_page_key" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "0072: an Organiser reads public_page_key: $out"
[ "$(spp $A 72003 true)|$(spp $A 72003 true)" = 'ok|ok' ] || fail "0072: turn on"
k72=$(ppk)
[[ $k72 =~ ^[0-9a-f]{12}$ ]] || fail "0072: key shape: $k72"
[ "$(pplink)" = 'f|true' ] || fail "0072: link after on: $(pplink)"
[ "$(as $A "select app.public_page_link('$T15')->>'key'")" = "$k72" ] || fail "0072: link key"
[ "$(q "select count(*) from app.activity_log where tournament_id = '$T15' and (before::text like '%$k72%' or after::text like '%$k72%' or reason like '%$k72%')")|$(q "select count(*) from app.activity_log where command_id = '$(cmd 72003)' and reason = 'Public page turned on'")" = '0|1' ] || fail "0072: key in the Activity log"
j72=$(ppj "$k72")
[ "$(ppj wrongkey)" = null ] || fail "0072: wrong key"
# The page: the latest Season that is not in setup, Teams, the Match with its goals, names gated.
[ "$(q "select ('$j72'::jsonb->'season'->>'number')||'|'||jsonb_array_length('$j72'::jsonb->'teams')||'|'||jsonb_array_length('$j72'::jsonb->'matches')||'|'||jsonb_array_length('$j72'::jsonb->'events')")" = '74|2|1|3' ] || fail "0072: page shape: $j72"
[[ $j72 == *'Adult Aarav'* ]] || fail "0072: an adult does not show by name"
[[ $j72 == *'"#7 PA"'* && $j72 == *'"#10 PB"'* && $j72 != *'Minor Mira'* && $j72 != *'Minor Sunil'* ]] || fail "0072: a minor without consent shows by name: $j72"
[[ $j72 != *2012* && $j72 != *1990* && $j72 != *date_of_birth* && $j72 != *given_by* && $j72 != *Guardian* ]] || fail "0072: personal data in the page: $j72"
# Name consent: needs a guardian name and a confirmed change in a started Season; a non-member, a stranger's Player and anon are refused.
[ "$(snp $A 72004 true null true)|$(snp $A 72005 true "'Guardian Gita'" false)|$(snp $B 72006 true "'Guardian Gita'" true)" = 'guardian_required|confirmation_required|not_authorized' ] || fail "0072: set_name_public refusals"
out=$(as anon "select app.set_name_public('$(cmd 72007)', '$PA', '$PP2', true, 'x', true)" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0072: anon can execute set_name_public: $out"
[ "$(tc $A "set_name_public('$(cmd 72008)', '$PB', '$PP2', true, 'Guardian Gita', true)")" = player_missing ] || fail "0072: another Team's Player"
[ "$(q "select count(*) from app.photo_consent where name_public")" = 0 ] || fail "0072: a refused command wrote"
[ "$(snp $A 72009 true "'Guardian Gita'" true)|$(snp $A 72009 true "'Guardian Gita'" true)" = 'ok|ok' ] || fail "0072: give name consent"
[ "$(q "select name_public::text||':'||name_given_by||':'||consent_given::text||':'||coalesce(given_by, '-') from app.photo_consent where player_id = '$PP2'")" = 'true:Guardian Gita:false:-' ] || fail "0072: consent row"
j72=$(ppj "$k72")
[[ $j72 == *'Minor Mira'* && $j72 != *'"#7 PA"'* && $j72 == *'"#10 PB"'* && $j72 != *'Minor Sunil'* && $j72 != *Guardian* && $j72 != *2012* ]] || fail "0072: after consent: $j72"
# Taking it back hides the name. A Photo consent's guardian going away (erase, or the photo consent withdrawn) takes the name consent with it, and a later re-tick of the photo does not revive it.
[ "$(snp $A 72010 false null true)" = ok ] && [[ $(ppj "$k72") != *'Minor Mira'* && $(ppj "$k72") == *'"#7 PA"'* ]] || fail "0072: name consent taken back"
[ "$(snp $A 72011 true "'Guardian Gita'" true)" = ok ] && q "update app.photo_consent set consent_given = true, given_by = 'Photo Gita' where player_id = '$PP2'" >/dev/null
[[ $(ppj "$k72") == *'Minor Mira'* ]] || fail "0072: a photo consent hid the name"
q "update app.photo_consent set consent_given = false, given_by = null where player_id = '$PP2'" >/dev/null
[ "$(q "select name_public::text||':'||coalesce(name_given_by, '-') from app.photo_consent where player_id = '$PP2'")" = 'false:-' ] || fail "0072: name consent stayed after the photo consent went"
q "update app.photo_consent set consent_given = true, given_by = 'Photo Gita' where player_id = '$PP2'" >/dev/null
[[ $(ppj "$k72") != *'Minor Mira'* && $(ppj "$k72") == *'"#7 PA"'* ]] || fail "0072: a re-ticked photo consent revived the name"
[ "$(snp $A 72014 true null true)" = guardian_required ] || fail "0072: name consent without a guardian"
# Delete personal details (0019) clears given_by the same way.
[ "$(snp $A 72015 true "'Guardian Gita'" true)" = ok ] && q "update app.photo_consent set consent_given = false, given_by = null where player_id = '$PP2'" >/dev/null
[[ $(ppj "$k72") != *'Minor Mira'* ]] || fail "0072: a name stayed after the erase"
# A walkover shows its flag; Fixtures not yet published show no Matches; the page off answers null again; the key stays.
q "update app.match set walkover = true where id = '$PM'" >/dev/null
[ "$(ppj "$k72" | tr -d ' ' | grep -c '"walkover":true')" = 1 ] || fail "0072: walkover flag"
# A withdrawn Team's forfeited Match keeps its score and goals and says forfeit_to (FT-9); nothing is void any more.
q "update app.team set status = 'withdrawn' where id = '$PB'; update app.match set forfeit_to = '$PA' where id = '$PM'" >/dev/null
v72=$(ppj "$k72")
[ "$(q "select (m->>'forfeit_to')||':'||(m->>'hg')||':'||jsonb_array_length('$v72'::jsonb->'events') from jsonb_array_elements('$v72'::jsonb->'matches') m")" = "$PA:2:3" ] && [[ $v72 != *'"void"'* ]] || fail "0072: forfeit Match: $v72"
q "update app.team set status = 'approved' where id = '$PB'; update app.match set forfeit_to = null where id = '$PM'" >/dev/null
q "update app.season set fixtures_published_at = null where id = '$S74'" >/dev/null
[ "$(q "select jsonb_array_length('$(ppj "$k72")'::jsonb->'matches')||'|'||jsonb_array_length('$(ppj "$k72")'::jsonb->'events')")" = '0|0' ] || fail "0072: unpublished Fixtures shown"
[ "$(spp $A 72020 false)|$(ppj "$k72")|$(ppk)|$(spp $A 72021 true)|$(ppk)" = "ok|null|$k72|ok|$k72" ] || fail "0072: turn off and on"

# --- 0073 (FT-6b): live Matches on the public page. The page is on (k72). PM2 (PA v PB) goes live with a running clock; a Match of the page's Season only.
pls() { q "select count(*) from realtime.sent where topic = 'public:$k72'"; }
plp() { q "select payload::text from realtime.sent where topic = 'public:$k72' order by id desc limit 1"; }
plj() { as anon "select coalesce(app.public_live('$1')::text, 'null')"; }
q "update app.season set fixtures_published_at = now() where id = '$S74'" >/dev/null
PM2=7a111111-0000-4000-8000-000000007402
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id) values ('$PM2', '$T15', '$S74', 'league', 'Round 2', 2, '$PA', '$PB')" >/dev/null
# Off: nothing is sent while the page is off, and anon reads null.
[ "$(spp $A 72030 false)" = ok ] || fail "0073: turn off"
n0=$(pls)
q "update app.match set status = 'live', clock = '{\"running\": true, \"anchor_at\": \"2026-12-04T10:00:00Z\", \"elapsed_ms\": 5000, \"period\": 1, \"limit_ms\": 1200000}' where id = '$PM2'" >/dev/null
[ "$(pls)|$(plj $k72)" = "$n0|null" ] || fail "0073: sent or read while the page is off"
# On: the state goes out at once (Match live, clock as the Overlay carries it); a wrong key reads null.
[ "$(spp $A 72031 true)" = ok ] || fail "0073: turn on"
[ "$(pls)" = $((n0 + 1)) ] || fail "0073: turning on did not send the state"
[ "$(q "select (p->'matches'->0->>'id')||':'||(p->'matches'->0->'clock'->>'running')||':'||(p->'matches'->0->'clock'->>'period')||':'||(p->'matches'->0->>'hg')||':'||jsonb_array_length(p->'matches') from (select '$(plp)'::jsonb p) x")" = "$PM2:true:1:0:1" ] || fail "0073: first state: $(plp)"
[ "$(plj $k72)|$(plj nokey)" = "$(plp)|null" ] || fail "0073: public_live differs from the broadcast"
# A goal by a minor without consent: the score and events change, the broadcast shows "#10 PB", never the name.
n1=$(pls)
q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id) values (gen_random_uuid(), '$T15', '$S74', '$PM2', 'goal', 1, 3, now(), '$PB', '$PP3')" >/dev/null
[ "$(pls)" = $((n1 + 1)) ] || fail "0073: a goal sent nothing"
[ "$(q "select (p->'matches'->0->>'ag')||':'||(p->'matches'->0->'events'->0->>'name') from (select '$(plp)'::jsonb p) x")" = '1:#10 PB' ] || fail "0073: goal state: $(plp)"
[[ $(plp) != *'Minor Sunil'* && $(plp) != *2012* && $(plp) != *Guardian* ]] || fail "0073: a minor in the broadcast: $(plp)"
# A consent given shows the name at once; taking it back scrubs it from the next broadcast.
q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id) values (gen_random_uuid(), '$T15', '$S74', '$PM2', 'goal', 1, 4, now(), '$PA', '$PP2')" >/dev/null
[[ $(plp) != *'Minor Mira'* && $(plp) == *'#7 PA'* ]] || fail "0073: Mira before consent: $(plp)"
[ "$(snp $A 72032 true "'Guardian Gita'" true)" = ok ] && [[ $(plp) == *'Minor Mira'* ]] || fail "0073: Mira after consent"
[ "$(snp $A 72033 false null true)" = ok ] && [[ $(plp) != *'Minor Mira'* && $(plp) == *'#7 PA'* ]] || fail "0073: Mira after withdrawal: $(plp)"
# A change that does not show sends nothing; the Match finishing sends the state without it.
n2=$(pls); q "update app.match set kick_off = now() where id = '$PM2'" >/dev/null
[ "$(pls)" = "$n2" ] || fail "0073: an unrelated change sent"
q "update app.match set status = 'finished' where id = '$PM2'" >/dev/null
[ "$(q "select jsonb_array_length('$(plp)'::jsonb->'matches')")" = 0 ] || fail "0073: a finished Match stayed live"
# The channel is private: anon and authenticated may only receive 'public:%', and no client can insert into realtime.messages. Every public send is private.
[ "$(q "select string_agg(cmd, ',' order by cmd) from pg_policies where schemaname = 'realtime' and tablename = 'messages' and policyname = 'public_page_receive'")" = SELECT ] || fail "0073: receive policy"
[ "$(q "select count(*) from pg_policies where schemaname = 'realtime' and tablename = 'messages' and cmd in ('INSERT', 'ALL')")" = 0 ] || fail "0073: an insert policy on realtime.messages"
[ "$(q "select qual like '%public:%' from pg_policies where tablename = 'messages' and policyname = 'public_page_receive'")" = t ] || fail "0073: the receive policy is not limited to public:"
for r in anon authenticated; do
  out=$(as $([ $r = anon ] && echo anon || echo $A) "insert into realtime.messages (topic, payload) values ('public:$k72', '{\"matches\": []}')" 2>&1 || true)
  [[ $out == *"permission denied"* ]] || fail "0073: $r inserted into realtime.messages: $out"
done
[ "$(q "select count(*) from realtime.sent where topic = 'public:$k72' and not private")" = 0 ] || fail "0073: a public send was not private"
# 0074: the Overlay channel is private and receive-only too; every Overlay send (refresh and key rotation) is private.
[ "$(q "select qual like '%overlay:%' from pg_policies where tablename = 'messages' and policyname = 'overlay_receive' and cmd = 'SELECT'")" = t ] || fail "0074: overlay receive policy"
[ "$(q "select count(*) from realtime.sent where topic like 'overlay:%' and not private")|$(q "select count(*) > 0 from realtime.sent where topic like 'overlay:%'")" = '0|t' ] || fail "0074: an Overlay send was not private"
out=$(as anon "insert into realtime.messages (topic, payload) values ('overlay:x', '{}')" 2>&1 || true)
[[ $out == *"permission denied"* ]] || fail "0074: anon inserted into realtime.messages: $out"
# A failure in the refresh never rolls back the scoring write: a constraint that rejects the stored state is caught (a warning), the goal still commits.
q "update app.match set status = 'live' where id = '$PM2'" >/dev/null
q "alter table app.public_page_key add constraint boom check (live = '{}') not valid" >/dev/null
ng=$(q "select count(*) from app.match_event where match_id = '$PM2'"); n3=$(pls)
q "insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id) values (gen_random_uuid(), '$T15', '$S74', '$PM2', 'goal', 1, 6, now(), '$PA', '$PP1')" >/dev/null
[ "$(q "select count(*) from app.match_event where match_id = '$PM2'")|$(pls)" = "$((ng + 1))|$n3" ] || fail "0073: a failing refresh blocked the scoring write or sent"
q "alter table app.public_page_key drop constraint boom" >/dev/null
out=$(as anon "select app.public_live_state('$T15')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0073: anon can execute public_live_state: $out"
[ "$(q "select count(*) from realtime.sent where payload::text like '%$k72%'")" = 0 ] || fail "0073: the key is in a payload"

# --- 0075 (FT-8): a readable name for the public page link. The page is on (k72). T1 holds a name of its own (taken); renaming frees the old name.
spn() { tc "$1" "set_public_page_name('$(cmd "$2")', '$T15', $3)"; }
q "insert into app.public_page_key (tournament_id, name) values ('$T1', 'taken-name')" >/dev/null
[ "$(spn $B 75001 "'my-cup'")|$(spn $A 75002 "'My-Cup'")|$(spn $A 75003 "'my--cup'")|$(spn $A 75004 "'ab'")|$(spn $A 75005 "'-my-cup'")|$(spn $A 75006 "'a1b2c3d4e5f6'")|$(spn $A 75007 "'my_cup'")" = 'not_authorized|name_invalid|name_invalid|name_invalid|name_invalid|name_invalid|name_invalid' ] || fail "0075: refusals"
[ "$(spn $A 75008 "'admin'")|$(spn $A 75009 "'sign-in'")|$(spn $A 75010 "'taken-name'")" = 'name_reserved|name_reserved|name_taken' ] || fail "0075: reserved or taken"
out=$(as anon "select app.set_public_page_name('$(cmd 75011)', '$T15', 'anon-cup')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0075: anon can execute set_public_page_name: $out"
[ "$(q "select coalesce(name, '-') from app.public_page_key where tournament_id = '$T15'")" = - ] || fail "0075: a refused command wrote"
[ "$(spn $A 75012 "'my-cup'")|$(spn $A 75012 "'my-cup'")" = 'ok|ok' ] || fail "0075: set the name"
[ "$(as $A "select app.public_page_link('$T15')->>'name'")|$(ppk)" = "my-cup|$k72" ] || fail "0075: link name"
[ "$(q "select count(*) from app.activity_log where command_id = '$(cmd 75012)' and reason = 'Public page link name set' and after is null")" = 1 ] || fail "0075: name log"
[ "$(ppj my-cup | tr -d ' ' | grep -c "\"key\":\"$k72\"")|$(ppj MY-CUP | tr -d ' ' | grep -c "\"key\":\"$k72\"")|$(ppj "$k72" | tr -d ' ' | grep -c "\"key\":\"$k72\"")" = '1|1|1' ] || fail "0075: resolve by name or key"
[ "$(plj my-cup)" = "$(plj $k72)" ] && [ "$(plj my-cup)" != null ] || fail "0075: live by name"
[ "$(spn $A 75013 "'my-cup'")|$(spn $A 75014 "'my-cup-2'")|$(ppj my-cup)|$(q "insert into app.public_page_key (tournament_id, name) values ('$T14', 'my-cup') returning name")" = 'ok|ok|null|my-cup' ] || fail "0075: renaming did not free the old name"
q "delete from app.public_page_key where tournament_id = '$T14'" >/dev/null
[ "$(spp $A 75015 false)|$(ppj my-cup-2)|$(plj my-cup-2)|$(spp $A 75016 true)" = 'ok|null|null|ok' ] || fail "0075: page off by name"
[ "$(spn $A 75017 null)|$(ppj my-cup-2)|$(as $A "select app.public_page_link('$T15')->>'name' is null")|$(ppk)" = "ok|null|t|$k72" ] || fail "0075: clear the name"
q "delete from app.public_page_key where tournament_id = '$T1'" >/dev/null

# --- 0076 (FT-9): a withdrawn Team stays in the table, last, and its played Matches are 3-0 forfeits. Helpers fwt/fwm/fpl/fms/tg as in 0071.
# S76 (T15, started): one group F1..F4 (F1 v F2 finished 1-3 with goals, F1 v F3 and F1 v F4 scheduled, F2 v F3 2-0, F2 v F4 1-0, F3 v F4 1-0) and a knockout A1 v A2.
S76=21111111-0000-4000-8000-000000007601 S77=21111111-0000-4000-8000-000000007602 S78=21111111-0000-4000-8000-000000007603
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time, structure, group_count, teams_per_group, qualifiers_per_group)
   values ('$S76', '$T15', 76, 'started', 2, 2, 2, 20, false, 'groups_knockout', 2, 4, 2), ('$S78', '$T15', 78, 'started', 2, 2, 2, 20, false, 'groups_knockout', 2, 3, 2);
   insert into app.season (id, tournament_id, number, status, starters, max_bench, periods, period_minutes, extra_time, structure)
   values ('$S77', '$T15', 77, 'started', 2, 2, 2, 20, false, 'league')" >/dev/null
for i in 101 102 103 104 111 112 113; do
  s=$S76; [ $i -gt 110 ] && s=$S77
  q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(fwt $i)', '$T15', '$s', 'Forfeit team $i', 'F$i', 'approved');
     insert into app.player (id, tournament_id, name, date_of_birth) values ('$(fpl $i)', '$T15', 'Forfeit player $i', '2000-01-01');
     insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T15', '$(fwt $i)', '$(fpl $i)', 1)" >/dev/null
done
for i in 121 122 123; do
  q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(fwt $i)', '$T15', '$S78', 'Forfeit team $i', 'F$i', 'approved')" >/dev/null
done
for i in 101 102 103 104; do q "insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T15', '$S76', 1, $((i - 100)), '$(fwt $i)')" >/dev/null; done
for i in 121 122 123; do q "insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T15', '$S78', 1, $((i - 120)), '$(fwt $i)')" >/dev/null; done
fm4() { q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status, hg, ag) values ('$(fwm "$1")', '$T15', '$2', '$3', 'Group', $1, '$(fwt "$4")', '$(fwt "$5")', '${6:-scheduled}', ${7:-null}, ${8:-null})" >/dev/null; }
fm4 101 $S76 group 101 102 finished 1 3; fm4 102 $S76 group 101 103; fm4 103 $S76 group 101 104; fm4 104 $S76 group 102 103 finished 2 0; fm4 105 $S76 group 102 104 finished 1 0; fm4 106 $S76 group 103 104 finished 1 0
fm4 111 $S77 league 111 112 finished 0 2; fm4 112 $S77 league 111 113; fm4 113 $S77 league 112 113
q "select set_config('app.actor', '$A', false);
   insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id) values
   (gen_random_uuid(), '$T15', '$S76', '$(fwm 101)', 'goal', 1, 5, now(), '$(fwt 101)', '$(fpl 101)'),
   (gen_random_uuid(), '$T15', '$S76', '$(fwm 101)', 'goal', 1, 6, now(), '$(fwt 102)', '$(fpl 102)'), (gen_random_uuid(), '$T15', '$S76', '$(fwm 101)', 'goal', 1, 7, now(), '$(fwt 102)', '$(fpl 102)'),
   (gen_random_uuid(), '$T15', '$S76', '$(fwm 101)', 'goal', 1, 8, now(), '$(fwt 102)', '$(fpl 102)')" >/dev/null
ft76() { as $A "select coalesce(string_agg(t.code||':'||s.pts||':'||s.gf||':'||s.ga||':'||(t.status = 'withdrawn'), ' ' order by s.pos), '-') from app.standings('$1') s join app.team t on t.id = s.team_id"; }
fts76() { as $A "select coalesce(string_agg(s.player_id::text||'='||s.goals||'='||(t.status = 'withdrawn'), ',' order by s.player_id), '-') from app.season_top_scorers('$1') s join app.team t on t.id = s.team_id"; }
ffo() { q "select coalesce((select code from app.team where id = forfeit_to), '-')||':'||hg||'-'||ag from app.match where id = '$(fwm "$1")'"; }
[ "$(ft76 $S76)" = 'F102:9:6:1:false F103:3:1:2:false F101:0:1:3:false F104:0:0:2:false' ] || fail "0076: table before: $(ft76 $S76)"
# Fences: anon can't call the new reads; a client can't write forfeit_to.
out=$(as anon "select app.season_top_scorers('$S76')" 2>&1 || true); [[ $out == *"permission denied for function"* ]] || fail "0076: anon can execute season_top_scorers: $out"
out=$(as $A "update app.match set forfeit_to = '$(fwt 102)' where id = '$(fwm 101)'" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "0076: a client writes forfeit_to: $out"
# Withdraw F101 mid-group: its 2 scheduled Fixtures go, its 1-3 loss is a 3-0 forfeit to F102, the goals and the score stay, it is last and not a qualifier.
[ "$(fwdm $A 76001 101)" = 'Withdrawn. 2 Fixtures cancelled, 1 results now 3–0 forfeits, 0 walkovers.' ] || fail "0076: message: $(fwdm $A 76001 101)"
[ "$(fcount $S76)|$(ffo 101)|$(q "select count(*) from app.match_event where match_id = '$(fwm 101)' and kind = 'goal'")|$(q "select version from app.match where id = '$(fwm 101)'")" = '4|F102:1-3|4|2' ] || fail "0076: forfeit state: $(ffo 101)"
[ "$(ft76 $S76)" = 'F102:9:6:0:false F103:3:1:2:false F104:0:0:2:false F101:0:0:3:true' ] || fail "0076: table after: $(ft76 $S76)"
[ "$(fts76 $S76)" = "$(fpl 101)=1=true,$(fpl 102)=3=false" ] || fail "0076: top scorers: $(fts76 $S76)"
# A scheduled knockout A1 v A2 resolves to the next Teams, never to the withdrawn one.
q "insert into app.match (id, tournament_id, season_id, stage, round, label, ord, home_src, away_src) values ('$(fwm 110)', '$T15', '$S76', 'knockout', 'F', 'FF', 110, 'A1', 'A4')" >/dev/null
[ "$(as $A "select coalesce(home_resolved::text, '-')||'|'||coalesce(away_resolved::text, '-') from app.match_sides('$S76') where match_id = '$(fwm 110)'")" = "$(fwt 102)|-" ] || fail "0076: a withdrawn Team filled a position"
# F102 withdraws too: against F101 (also withdrawn) the real 1-3 stands; against F103 (2-0) it is a forfeit to F103; the knockout A1 v A4 loses its A4 and goes to A1 as a walkover.
[ "$(fwdm $A 76002 102)|$(ffo 101)|$(ffo 104)|$(ffo 105)" = 'Withdrawn. 0 Fixtures cancelled, 2 results now 3–0 forfeits, 1 walkovers.|-:1-3|F103:2-0|F104:1-0' ] || fail "0076: two withdrawn: $(fwdm $A 76002 102) $(ffo 101) $(ffo 104) $(ffo 105)"
# A League behaves the same: F112 beat F111 2-0 away... F111 v F112 finished 0-2; F112 withdraws: F111 gets 3-0; the Fixture F112 v F113 goes.
[ "$(fwdm $A 76003 112)|$(ffo 111)|$(ft76 $S77)" = 'Withdrawn. 1 Fixtures cancelled, 1 results now 3–0 forfeits, 0 walkovers.|F111:0-2|F111:3:3:0:false F113:0:0:0:false F112:0:0:3:true' ] || fail "0076: League: $(fwdm $A 76003 112) $(ffo 111) $(ft76 $S77)"
# downstream_started: group A of S78 is done (F121 beat F122 and F123, F122 beat F123); a live Match froze A2 = F122. F121 withdrawing would make F123 A2: refused, nothing changes.
fm4 121 $S78 group 121 122 finished 1 0; fm4 122 $S78 group 121 123 finished 1 0; fm4 123 $S78 group 122 123 finished 1 0
q "insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(fwt 124)', '$T15', '$S78', 'Forfeit team 124', 'F124', 'approved');
   insert into app.match (id, tournament_id, season_id, stage, round, label, ord, home_src, away_team_id) values ('$(fwm 130)', '$T15', '$S78', 'knockout', 'SF', 'SF9', 130, 'A2', '$(fwt 124)');
   update app.match set status = 'live' where id = '$(fwm 130)'" >/dev/null
[ "$(fwd $A 76004 121)|$(q "select status from app.team where id = '$(fwt 121)'")|$(ffo 121)|$(q "select version from app.match where id = '$(fwm 121)'")" = 'downstream_started|approved|-:1-0|1' ] || fail "0076: downstream_started: $(fwd $A 76004 121) $(ffo 121)"
# Backfill: a Team left void by 0071 gets its forfeits when 0076 runs again; the flag is cleared.
q "update app.team set status = 'withdrawn', results_void = true where id = '$(fwt 113)'" >/dev/null
q "insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id, status, hg, ag) values ('$(fwm 114)', '$T15', '$S77', 'league', 'Group', 114, '$(fwt 111)', '$(fwt 113)', 'finished', 4, 1)" >/dev/null
psql < "$dir/0076_withdrawn_forfeits.sql" >/dev/null || fail "0076: re-run failed"
psql < "$dir/0083_team_logo_contact.sql" >/dev/null || fail "0083: re-run failed"  # 0076 re-created public_page without the logos
psql < "$dir/0084_deleted_team_logos.sql" >/dev/null || fail "0084: re-run failed"
psql < "$dir/0085_matchday_team_updates.sql" >/dev/null || fail "0085: re-run failed"
psql < "$dir/0086_document_number_only.sql" >/dev/null || fail "0086: re-run failed"
[ "$(ffo 114)|$(q "select results_void from app.team where id = '$(fwt 113)'")|$(ffo 111)" = 'F111:4-1|f|F111:0-2' ] || fail "0076: backfill: $(ffo 114)"

# --- 0080 (FT-12): Teams register themselves from the Season's open link. A organises T80 (S80 in registration, deadline 2099); B is not a member;
# GA1 and GA2 are anonymous sessions. apt <who> <cmd> <key> <n> <name> <phone>: the Team id, link id and token ("apply<n>") follow n.
T80=11111111-0000-4000-8000-000000008001 S80=21111111-0000-4000-8000-000000008001
GA1=f1111111-0000-4000-8000-000000008001 GA2=f1111111-0000-4000-8000-000000008002
q "insert into auth.users (id, is_anonymous) values ('$GA1', true), ('$GA2', true)" >/dev/null
[ "$(create $A 80000 $T80 $S80 'Apply Cup' | grep -c '"ok": true')" = 1 ] || fail "0080: fixture tournament"
q "update app.season set status = 'registration', registration_deadline = '2099-11-20' where id = '$S80'" >/dev/null
sal() { tc "$1" "set_apply_link('$(cmd "$2")', '$S80', $3)"; }
akey() { q "select coalesce((select key from app.apply_key where season_id = '$S80'), '-')"; }
ainfo() { as anon "select coalesce(app.apply_info('$1')::text, 'null')"; }
atid() { printf '7c111111-0000-4000-8000-%012d' "$1"; }
apt() { tc "$1" "apply_team('$(cmd "$2")', '$3', '$(atid "$4")', '$5', '$6', '$(printf '7d111111-0000-4000-8000-%012d' "$4")', '$(hash "apply$4")')"; }
ateams() { q "select count(*) from app.team where season_id = '$S80'"; }
# Off by default: no key; a non-member and an anonymous session can't turn it on or read it; nobody applies.
[ "$(akey)|$(ainfo nokey)|$(as $A "select app.apply_link('$S80')")|$(as $B "select coalesce(app.apply_link('$S80')::text, 'null')")" = '-|null|{"key": null, "enabled": false}|null' ] || fail "0080: not off by default"
[ "$(sal $B 80001 true)|$(sal $GA1 80002 true)|$(akey)" = 'not_authorized|not_authorized|-' ] || fail "0080: a non-member or an anonymous session turned the link on"
# On: a 12-hex key the Organiser reads; logged by hand without the key; anon reads the Season's name, number, deadline and open.
[ "$(sal $A 80003 true)" = ok ] || fail "0080: turn on"
k80=$(akey); [[ $k80 =~ ^[0-9a-f]{12}$ ]] || fail "0080: key $k80"
[ "$(as $A "select app.apply_link('$S80')")" = "{\"key\": \"$k80\", \"enabled\": true}" ] || fail "0080: the Organiser does not read the key"
[ "$(q "select count(*) filter (where reason = 'Team sign-up link turned on' and command_id = '$(cmd 80003)') || '/' || count(*) filter (where strpos(coalesce(before, '{}')::text || coalesce(after, '{}')::text, '$k80') > 0) from app.activity_log where tournament_id = '$T80'")" = 1/0 ] || fail "0080: turning on not logged, or the key is in the log"
[ "$(ainfo $k80)" = '{"open": true, "season": 1, "deadline": "2099-11-20", "tournament": "Apply Cup"}' ] || fail "0080: apply_info $(ainfo $k80)"
for who in anon $A $B; do
  out=$(as $who "select count(*) from app.apply_key" 2>&1 || true); [[ $out == *"permission denied"* ]] || fail "0080: $who reads apply_key: $out"
done
# An anonymous session applies: an invited Team with its code, phone and link; the phone is logged by name only; a repeat changes nothing;
# the applicant's token opens the Team.
[ "$(apt $GA1 80010 $k80 1 '  14 Star Youth Club ' '9800000001')|$(apt $GA1 80010 $k80 1 '14 Star Youth Club' '9800000001')|$(ateams)" = 'ok|ok|1' ] || fail "0080: apply"
[ "$(q "select name || '|' || code || '|' || status || '|' || applied_contact from app.team where id = '$(atid 1)'")|$(q "select created_by from app.registration_link where team_id = '$(atid 1)' and revoked_at is null and token_hash = '$(hash apply1)'")" \
  = "14 Star Youth Club|14SYC|invited|9800000001|$GA1" ] || fail "0080: the applied Team's row or link"
[ "$(q "select count(*) from app.activity_log where table_name = 'team' and row_id = '$(atid 1)' and actor = '$GA1' and after->>'applied_contact' = 'applied_contact'")|$(q "select count(*) from app.activity_log where strpos(after::text, '9800000001') > 0")" = 1\|0 ] || fail "0080: the phone number is in the log"
[ "$(rd $GA1 80011 apply1)|$(as $GA1 "select string_agg(id::text, ',') from app.team")" = "ok|$(atid 1)" ] || fail "0080: the applicant's token does not open the Team"
# Refusals write nothing: wrong key, bad name, bad phone, bad token, a name already there (any case), an Organiser's session, anon.
[ "$(apt $GA2 80012 nokey 9 'Late FC' '9800000002')|$(apt $GA2 80013 $k80 9 ' ' '9800000002')|$(apt $GA2 80014 $k80 9 'Late FC' 'call me')|$(apt $GA2 80019 $k80 9 'Late FC' '1-----')|$(apt $GA2 80015 $k80 9 '14 STAR youth club' '9800000002')|$(apt $A 80016 $k80 9 'Late FC' '9800000002')" \
  = 'link_dead|name_invalid|contact_invalid|contact_invalid|team_name_taken|not_authorized' ] || fail "0080: refusals"
[ "$(tc $GA2 "apply_team('$(cmd 80017)', '$k80', '$(atid 9)', 'Late FC', '9800000002', '$(atid 9)', 'nothex')")|$(ateams)" = 'token_invalid|1' ] || fail "0080: bad token, or a refusal wrote"
out=$(as anon "select app.apply_team('$(cmd 80018)', '$k80', '$(atid 9)', 'Late FC', '9800000002', '$(atid 9)', '$(hash x)')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "0080: anon can apply without a session: $out"
# Codes: a taken code ends in a number; a name with no Latin letters gets TM. The fourth Team from one session is refused.
[ "$(apt $GA1 80020 $k80 2 '14 Star Yak Club' '+977 9800000001')|$(apt $GA1 80021 $k80 3 'तम्घास युवा' '9800000001')|$(apt $GA1 80022 $k80 4 'Fourth FC' '9800000001')" = 'ok|ok|apply_limit' ] || fail "0080: codes or the per-session limit"
[ "$(q "select string_agg(code, ',' order by created_at, code) from app.team where season_id = '$S80'")" = 14SYC,14SY2,TM ] || fail "0080: codes $(q "select string_agg(code, ',') from app.team where season_id = '$S80'")"
# Forty self-registered Teams still invited: full, until the Organiser reviews or deletes some.
q "insert into app.team (id, tournament_id, season_id, name, code, applied_contact) select gen_random_uuid(), '$T80', '$S80', 'Fill ' || i, 'F' || i, '9800000000' from generate_series(1, 37) i" >/dev/null
[ "$(apt $GA2 80030 $k80 5 'Late FC' '9800000002')" = apply_full ] || fail "0080: 41st waiting Team accepted"
q "delete from app.team where season_id = '$S80' and name like 'Fill %'" >/dev/null
# The deadline day over (Asia/Kathmandu), the link off, or the Season started: closed.
q "update app.season set registration_deadline = '2020-01-01' where id = '$S80'" >/dev/null
[ "$(apt $GA2 80031 $k80 5 'Late FC' '9800000002')|$(ainfo $k80)" = 'registration_closed|{"open": false, "season": 1, "deadline": "2020-01-01", "tournament": "Apply Cup"}' ] || fail "0080: open after the deadline"
q "update app.season set registration_deadline = '2099-11-20' where id = '$S80'" >/dev/null
[ "$(sal $A 80032 false)|$(apt $GA2 80033 $k80 5 'Late FC' '9800000002')|$(ainfo $k80)|$(akey)" = "ok|link_dead|null|$k80" ] || fail "0080: the link off"
[ "$(sal $A 80034 true)|$(apt $GA2 80035 $k80 5 'Late FC' '9800000002')|$(akey)" = "ok|ok|$k80" ] || fail "0080: the link on again keeps its key"
q "update app.season set status = 'started' where id = '$S80'" >/dev/null
[ "$(apt $GA2 80036 $k80 6 'Later FC' '9800000002')|$(sal $A 80037 false)|$(q "select app.apply_info('$k80')->>'open'")|$(ateams)" = 'season_started|season_started|false|4' ] || fail "0080: a started Season"

# --- 0081 (FT-13): a Match's own settings over the Season's. S81 of T15 (started, 2 x 20, half-time 15, extra time 2 x 5; A organises, D9 scores):
# group Matches G1 G2 G3 of one round, semi-finals F1 F2 F3, and F4 of another round. S82 has no extra time (H1) and is in registration.
S81=21111111-0000-4000-8000-000000008101 S82=21111111-0000-4000-8000-000000008102
f81() { printf '51111111-0000-4000-8000-0000000081%02d' "$1"; }
t81() { printf '41111111-0000-4000-8000-0000000081%02d' "$1"; }
q "insert into app.season (id, tournament_id, number, status, starters, max_bench, format_preset, periods, period_minutes, clock, half_time_minutes, extra_time, extra_time_periods, extra_time_minutes, shootout) values
  ('$S81', '$T15', 81, 'started', 2, 2, 'custom', 2, 20, 'stopped', 15, true, 2, 5, true), ('$S82', '$T15', 82, 'registration', 2, 2, 'custom', 2, 20, 'stopped', 15, false, 2, 5, true);
insert into app.team (id, tournament_id, season_id, name, code, kit_colour, status) values
  ('$(t81 1)', '$T15', '$S81', 'Set A', 'STA', '#ff0000', 'approved'), ('$(t81 2)', '$T15', '$S81', 'Set B', 'STB', '#0000ff', 'approved'),
  ('$(t81 3)', '$T15', '$S82', 'Set C', 'STC', '#ff0000', 'approved'), ('$(t81 4)', '$T15', '$S82', 'Set D', 'STD', '#0000ff', 'approved');
insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id) values
  ('$(f81 1)', '$T15', '$S81', 'group', 'Group A', 1, '$(t81 1)', '$(t81 2)'), ('$(f81 2)', '$T15', '$S81', 'group', 'Group A', 2, '$(t81 1)', '$(t81 2)'),
  ('$(f81 3)', '$T15', '$S81', 'group', 'Group B', 3, '$(t81 1)', '$(t81 2)'),
  ('$(f81 11)', '$T15', '$S81', 'knockout', 'Semi-final', 4, '$(t81 1)', '$(t81 2)'), ('$(f81 12)', '$T15', '$S81', 'knockout', 'Semi-final', 5, '$(t81 1)', '$(t81 2)'),
  ('$(f81 13)', '$T15', '$S81', 'knockout', 'Semi-final', 6, '$(t81 1)', '$(t81 2)'), ('$(f81 14)', '$T15', '$S81', 'knockout', 'Final', 7, '$(t81 1)', '$(t81 2)'),
  ('$(f81 21)', '$T15', '$S82', 'knockout', 'Final', 1, '$(t81 3)', '$(t81 4)');
insert into app.match_lineup (tournament_id, season_id, match_id, team_id, side, starters, kit_colour)
  select '$T15', m.season_id, m.id, t.team, t.side, '{}', '#ff0000' from app.match m join lateral (values (m.home_team_id, 'home'), (m.away_team_id, 'away')) t (team, side) on true
  where m.season_id in ('$S81', '$S82');
insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values
  ('$T15', '$S81', '$D9', 'Settings phone', 'approved', repeat('0', 64), now() + interval '1 hour'), ('$T15', '$S82', '$D9', 'Settings phone', 'approved', repeat('0', 64), now() + interval '1 hour');
update app.match set scoring_device = '$D9' where season_id in ('$S81', '$S82')" >/dev/null
# smf <user> <match> <settings> [whole] [confirmed] [version]; sf81 <match>: settings and version; ck81 <command> <match>
s81() { q "select season_id from app.match where id = '$1'"; }
smf() { tc "$1" "set_match_format(gen_random_uuid(), '$(s81 "$2")', '$2', ${6:-$(mver "$2")}, $([ "$3" = null ] && echo null || echo "'$3'::jsonb"), ${4:-false}, ${5:-true})"; }
sf81() { q "select coalesce(settings::text, 'null') from app.match where id = '$1'"; }
ck81() { tc $D9 "$1(gen_random_uuid(), '$(s81 "$2")', '$2', $(mver "$2"))"; }
rules81() { as $D9 "select concat_ws('|', j->'rules'->>'periods', j->'rules'->>'period_lengths', j->'rules'->>'extra_time_periods', j->'rules'->>'extra_time_minutes') from (select app.console_match('$1') j) x"; }
# Who may: an Organiser, confirmed once started; before the start with no confirmation. Clients can't call the resolver.
[ "$(smf $A $(f81 1) '{"half_time_minutes": 5}' false false)|$(smf $B $(f81 1) '{"half_time_minutes": 5}')|$(smf $D9 $(f81 1) '{"half_time_minutes": 5}')" = 'confirmation_required|not_authorized|not_authorized' ] || fail "0081: who may change"
out=$(as anon "select app.set_match_format(gen_random_uuid(), '$S81', '$(f81 1)', 1, null)" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "0081: anon can execute set_match_format: $out"
out=$(as $A "select app.match_rules(m) from app.match m where m.id = '$(f81 1)'" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "0081: a client can execute match_rules: $out"
# Refusals change nothing: out of range, wrong type, unknown key, list of another size, extra time on a group Match, not an object.
for bad in '{"periods": 0}' '{"periods": 5}' '{"period_minutes": 0}' '{"period_minutes": 61}' '{"period_lengths": [61, 20]}' '{"periods": 2, "period_lengths": [10, 10, 10]}' '{"period_lengths": [10, 10, 10]}' \
  '{"periods": 1, "period_lengths": []}' '{"period_lengths": [10, "x"]}' '{"period_lengths": 10}' '{"half_time_minutes": 31}' '{"half_time_minutes": 1.5}' '{"half_time_minutes": 5.0}' '{"half_time_minutes": "5"}' '{"half_time_minutes": null}' '{"clock": "running"}' '[1]' '5' \
  '{"extra_time": false}' '{"extra_time_minutes": 5}' '{"extra_time_periods": 1}'; do
  [ "$(smf $A $(f81 1) "$bad")" = settings_invalid ] || fail "0081: accepted on a group Match: $bad"
done
for bad in '{"extra_time": "yes"}' '{"extra_time_periods": 3}' '{"extra_time_minutes": 31}' '{"extra_time_minutes": 0}'; do
  [ "$(smf $A $(f81 11) "$bad")" = settings_invalid ] || fail "0081: accepted on a knockout: $bad"
done
[ "$(smf $A $(f81 1) '{"half_time_minutes": 5}' false true 9)|$(tc $A "set_match_format(gen_random_uuid(), '$S82', '$(f81 1)', 1, null, false, true)")" = 'version_conflict|match_missing' ] || fail "0081: stale version or another Season's Match"
[ "$(q "select count(*) from app.match where season_id = '$S81' and (settings is not null or version <> 1)")" = 0 ] || fail "0081: a refused change wrote"
# A shorter Match: only the differences are kept, its clock limit is 15 min, the next Match keeps 20. The change is logged; a repeat answers alike.
r1=$(as $A "select app.set_match_format('$(cmd 81001)', '$S81', '$(f81 1)', 1, '{\"periods\": 2, \"period_lengths\": [15, 15], \"half_time_minutes\": 15}', false, true)")
r2=$(as $A "select app.set_match_format('$(cmd 81001)', '$S81', '$(f81 1)', 1, '{\"periods\": 2, \"period_lengths\": [15, 15], \"half_time_minutes\": 15}', false, true)")
[ "$r1" = "$r2" ] && [ "$(q "select version || '|' || (settings = '{\"periods\": 2, \"period_minutes\": 15, \"period_lengths\": [15, 15]}') from app.match where id = '$(f81 1)'")" = '2|true' ] || fail "0081: shorter Match $r1 / $(sf81 $(f81 1))"
[ "$(q "select count(*) from app.activity_log where command_id = '$(cmd 81001)' and row_id = '$(f81 1)' and after ? 'settings'")" = 1 ] || fail "0081: not logged"
[ "$(rules81 $(f81 1))|$(rules81 $(f81 2))" = '2|[15, 15]|0|5|2|[20, 20]|0|5' ] || fail "0081: console rules $(rules81 $(f81 1))"
[ "$(ck81 start_clock $(f81 1))|$(ck81 start_clock $(f81 2))|$(lim $(f81 1))|$(lim $(f81 2))" = 'ok|ok|900000:false:0|1200000:false:0' ] || fail "0081: limits $(lim $(f81 1)) $(lim $(f81 2))"
# After kick-off, live or finished: locked, whatever the version.
[ "$(smf $A $(f81 1) null)|$(smf $A $(f81 1) null false true 1)|$(sf81 $(f81 1) | grep -c 15)" = 'match_started|match_started|1' ] || fail "0081: changed after kick-off"
[ "$(ck81 end_match $(f81 1))|$(smf $A $(f81 1) null)" = 'ok|match_started' ] || fail "0081: changed after the end"
# One period: a single next_period can't start a second one.
[ "$(smf $A $(f81 3) '{"periods": 1, "period_minutes": 30}')|$(ck81 start_clock $(f81 3))|$(lim $(f81 3))|$(ck81 next_period $(f81 3))" = 'ok|ok|1800000:false:0|clock_invalid' ] || fail "0081: one period"
# Values equal to the Season's, and extra-time lengths with no extra time, are not kept; null goes back to the Season's.
[ "$(smf $A $(f81 14) '{"periods": 2, "period_minutes": 20, "half_time_minutes": 15, "extra_time": true, "extra_time_periods": 2, "extra_time_minutes": 5}')|$(sf81 $(f81 14))" = 'ok|null' ] || fail "0081: same as the Season"
[ "$(smf $A $(f81 14) '{"extra_time": false, "extra_time_minutes": 9}')|$(sf81 $(f81 14))|$(smf $A $(f81 14) null)|$(sf81 $(f81 14))" = 'ok|{"extra_time": false}|ok|null' ] || fail "0081: reset"
[ "$(smf $A $(f81 14) '{"extra_time_periods": 1, "extra_time_minutes": 10}')|$(rules81 $(f81 14))" = 'ok|2|[20, 20]|1|10' ] || fail "0081: extra time of its own $(rules81 $(f81 14))"
# Whole round, one Match live: the two scheduled ones change (one version each), the live one and the Final do not.
[ "$(ck81 start_clock $(f81 13))" = ok ] || fail "0081: F3 start"
v13=$(mver $(f81 13)) v14=$(mver $(f81 14)) f14=$(sf81 $(f81 14))
[ "$(smf $A $(f81 11) '{"extra_time": false}' true)" = ok ] || fail "0081: whole round"
[ "$(sf81 $(f81 11))|$(sf81 $(f81 12))|$(sf81 $(f81 13))|$(mver $(f81 11))|$(mver $(f81 12))" = '{"extra_time": false}|{"extra_time": false}|null|2|2' ] || fail "0081: whole round result"
[ "$(mver $(f81 13))|$(mver $(f81 14))|$(sf81 $(f81 14))" = "$v13|$v14|$f14" ] || fail "0081: whole round touched another Match"
# Straight to penalties: level at full time there is no extra period, the end asks for the shootout; the live Match with the Season's settings still needs extra time.
[ "$(ck81 start_clock $(f81 11))|$(ck81 next_period $(f81 11))|$(ck81 next_period $(f81 11))|$(ck81 next_period $(f81 11))|$(ck81 end_match $(f81 11))" = 'ok|ok|ok|clock_invalid|shootout_needed' ] || fail "0081: straight to penalties"
[ "$(ck81 next_period $(f81 13))|$(ck81 next_period $(f81 13))|$(ck81 end_match $(f81 13))" = 'ok|ok|extra_time_needed' ] || fail "0081: the Season's extra time"
[ "$(tc $D9 "end_match(gen_random_uuid(), '$S81', '$(f81 11)', $(mver $(f81 11)), now(), 3, 2)")" = ok ] || fail "0081: shootout"
# Extra time only here (the Season has none); in registration nothing needs confirming.
[ "$(smf $A $(f81 21) '{"extra_time": true, "extra_time_periods": 2, "extra_time_minutes": 5}' false false)|$(sf81 $(f81 21))" = 'ok|{"extra_time": true}' ] || fail "0081: extra time only here"
q "update app.season set status = 'started' where id = '$S82'" >/dev/null
[ "$(ck81 start_clock $(f81 21))|$(ck81 next_period $(f81 21))|$(ck81 next_period $(f81 21))|$(ck81 end_match $(f81 21))|$(ck81 next_period $(f81 21))|$(lim $(f81 21))" = 'ok|ok|ok|extra_time_needed|ok|300000:false:0' ] || fail "0081: extra time only here, played $(lim $(f81 21))"
# A Match without its own settings follows a later change to the Season; one with its own periods keeps them.
[ "$(smf $A $(f81 12) '{"periods": 3, "period_minutes": 10}')" = ok ] || fail "0081: three periods"
q "update app.season set period_minutes = 25, half_time_minutes = 10, extra_time_minutes = 7 where id = '$S81'" >/dev/null
[ "$(rules81 $(f81 12))|$(rules81 $(f81 2))" = '3|[10, 10, 10]|2|7|2|[25, 25]|0|7' ] || fail "0081: following the Season $(rules81 $(f81 12)) $(rules81 $(f81 2))"
# The Overlay names periods by the Match's own number of them.
prev81=$(q "select on_air_match_id from app.live_state where tournament_id = '$T15'")
q "insert into app.entitlement (season_id, kind, source) values ('$S81', 'paid_season', 'complimentary')" >/dev/null
q "insert into app.live_state (tournament_id, on_air_match_id) values ('$T15', '$(f81 12)') on conflict (tournament_id) do update set on_air_match_id = excluded.on_air_match_id; select app.overlay_refresh('$T15')" >/dev/null
[ "$(q "select state#>>'{match,id}' || '|' || (state#>>'{match,periods}') from app.overlay_state where tournament_id = '$T15'")" = "$(f81 12)|3" ] || fail "0081: Overlay periods: $(q "select state->'match' from app.overlay_state where tournament_id = '$T15'")"
q "update app.live_state set on_air_match_id = $([ -n "$prev81" ] && echo "'$prev81'" || echo null) where tournament_id = '$T15'" >/dev/null
rm_ent $S81
# A finished Season is locked.
q "update app.season set status = 'finished' where id = '$S81'" >/dev/null
[ "$(smf $A $(f81 12) null)" = season_finished ] || fail "0081: changed in a finished Season"

# --- 0082 (FT-16): delete a Team with everything in it, and reset a Season. T82 (A organises, B does not): S820 finished (R0 with Old, who also
# plays in S82), S82 in registration: R1 (Old, Kid and a Staff member), R2 (Kid too, and Two), R3 empty; Draw, published Fixtures.
T82=11111111-0000-4000-8000-000000000082 S820=21111111-0000-4000-8000-000000008200 S82R=21111111-0000-4000-8000-000000008201
t82() { printf '41111111-0000-4000-8000-0000000082%02d' "$1"; }
p82() { printf '71111111-0000-4000-8000-0000000082%02d' "$1"; }
m82() { printf '51111111-0000-4000-8000-0000000082%02d' "$1"; }
seed82() {
  q "insert into app.team (id, tournament_id, season_id, name, code, status, returning_from) values ('$(t82 1)', '$T82', '$S82R', 'Wipe One', 'WPA', 'approved', '$(t82 0)'),
    ('$(t82 2)', '$T82', '$S82R', 'Wipe Two', 'WPB', 'approved', null), ('$(t82 3)', '$T82', '$S82R', 'Wipe Three', 'WPC', 'approved', null);
  insert into app.player (id, tournament_id, name, date_of_birth, photo_path, is_cutout) values ('$(p82 1)', '$T82', 'Kid', '2012-03-04', '$T82/$(t82 1)/$(p82 1)/$(m82 91).webp', true),
    ('$(p82 2)', '$T82', 'Two', '2001-03-04', null, null);
  insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T82', '$(t82 1)', '$(p82 0)', 1), ('$T82', '$(t82 1)', '$(p82 1)', 2),
    ('$T82', '$(t82 2)', '$(p82 1)', 2), ('$T82', '$(t82 2)', '$(p82 2)', 3);
  insert into app.staff (id, tournament_id, team_id, name, role, photo_path, is_cutout) values ('$(m82 81)', '$T82', '$(t82 1)', 'Boss', 'manager', '$T82/$(t82 1)/$(m82 81)/$(m82 92).webp', false);
  insert into app.photo_consent (tournament_id, player_id, season_id, consent_given, given_by) select '$T82', x, '$S82R', true, 'Parent 82' from unnest('{$(p82 0),$(p82 1),$(p82 2)}'::uuid[]) x;
  insert into app.eligibility_record (id, tournament_id, player_id, season_id, document_type, document_number, scan_path, scan_name) values
    ('$(m82 71)', '$T82', '$(p82 0)', '$S82R', 'citizenship', 'DOC-82-0', '$T82/$(t82 1)/$(p82 0)/$(m82 93).webp', 'a.webp'),
    ('$(m82 72)', '$T82', '$(p82 1)', '$S82R', 'birth_certificate', 'DOC-82-1', null, null);
  insert into app.terms_acceptance (tournament_id, team_id, season_id, signer_name, terms, signature_path) values ('$T82', '$(t82 1)', '$S82R', 'Signer', 'x', '$T82/$(t82 1)/$(m82 94).png');
  insert into app.registration_link (id, tournament_id, team_id, token_hash, created_by) values ('$(m82 61)', '$T82', '$(t82 1)', '$(hash "w82$1")', '$A');
  insert into app.registration_grant (id, link_id, team_id, season_id, tournament_id) values ('$(m82 62)', '$(m82 61)', '$(t82 1)', '$S82R', '$T82');
  insert into storage.objects (bucket_id, name) values ('player-photos', '$T82/$(t82 1)/$(p82 1)/$(m82 91).webp'), ('player-photos', '$T82/$(t82 1)/$(m82 81)/$(m82 92).webp'),
    ('eligibility-scans', '$T82/$(t82 1)/$(p82 0)/$(m82 93).webp'), ('registration-signatures', '$T82/$(t82 1)/$(m82 94).png');
  insert into app.draw_slot (id, tournament_id, season_id, grp, pos, team_id) values (gen_random_uuid(), '$T82', '$S82R', 0, 1, '$(t82 1)'), (gen_random_uuid(), '$T82', '$S82R', 0, 2, '$(t82 2)');
  insert into app.match (id, tournament_id, season_id, stage, round, ord, home_team_id, away_team_id) values ('$(m82 1)', '$T82', '$S82R', 'group', 'Group A', 1, '$(t82 1)', '$(t82 2)'),
    ('$(m82 2)', '$T82', '$S82R', 'group', 'Group A', 2, '$(t82 2)', '$(t82 1)');
  update app.season set fixtures_published_at = now() where id = '$S82R'" >/dev/null
}
# teams/players/entries/staff/consents/documents/terms/links/grants/slots/matches of the Tournament
n82() { q "select concat_ws('/', $(for t in team player squad_entry staff photo_consent eligibility_record terms_acceptance registration_link registration_grant draw_slot match; do echo "(select count(*) from app.$t where tournament_id = '$T82'),"; done | sed '$ s/,$//'))"; }
files82() { q "select coalesce(string_agg(bucket_id || ':' || right(split_part(name, '.', 1), 2), ',' order by bucket_id, name), 'none') from app.file_to_delete where name like '$T82/%'"; }
dt82() { tc "$1" "delete_team('$(cmd "$2")', '$3')"; }
rs82() { tc "$1" "reset_season('$(cmd "$2")', '${4:-$S82R}', '$3')"; }
q "insert into app.tournament (id, name) values ('$T82', 'Wipe Cup');
insert into auth.users (id, email, email_confirmed_at, is_anonymous) values ('$(m82 62)', null, null, true);
insert into app.organiser_membership (tournament_id, user_id) values ('$T82', '$A');
insert into app.season (id, tournament_id, number, status, rules, structure) values ('$S820', '$T82', 1, 'finished', 'Old rules', 'league'), ('$S82R', '$T82', 2, 'registration', 'Keep me', 'groups_knockout');
insert into app.sponsor (id, tournament_id, season_id, logo_path, caption, sort) values ('$(m82 51)', '$T82', '$S82R', '$T82/s.webp', 'Kept Sponsor', 1);
insert into app.team (id, tournament_id, season_id, name, code, status) values ('$(t82 0)', '$T82', '$S820', 'Wipe One', 'WPA', 'approved');
insert into app.player (id, tournament_id, name, date_of_birth) values ('$(p82 0)', '$T82', 'Old', '1999-01-02');
insert into app.squad_entry (tournament_id, team_id, player_id, shirt_number) values ('$T82', '$(t82 0)', '$(p82 0)', 1);
insert into app.photo_consent (tournament_id, player_id, season_id, consent_given, given_by) values ('$T82', '$(p82 0)', '$S820', true, 'Old himself')" >/dev/null
base82=$(n82)
[ "$base82" = 1/1/1/0/1/0/0/0/0/0/0 ] || fail "0082: base $base82"
seed82 1
full82=$(n82)
# Not an Organiser, another Tournament's Organiser, a Team manager, anon: nothing happens. Nobody calls the helper; only the job lists signatures.
[ "$(dt82 $B 82001 $(t82 1))|$(rs82 $B 82002 'Wipe Cup')|$(rs82 $(m82 62) 82003 'Wipe Cup')|$(dt82 $(m82 62) 82004 $(t82 1))" = 'not_authorized|not_authorized|not_authorized|not_authorized' ] || fail "0082: who may"
out=$(as anon "select app.reset_season('$(cmd 82005)', '$S82R', 'Wipe Cup')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "0082: anon can reset: $out"
for f in "wipe_teams('$S82R', '{}')" "signatures_to_delete()"; do
  out=$(as $A "select app.$f" 2>&1 || true)
  [[ $out == *"permission denied for function"* ]] || fail "0082: a client can execute $f: $out"
done
[ "$(rs82 $A 82006 'Wipe Cu')|$(rs82 $A 82007 '')|$(rs82 $A 82008 'Wipe Cup' $S820)|$(tc $A "reset_season('$(cmd 82009)', '$S82R', null)")" = 'name_mismatch|name_mismatch|season_finished|name_mismatch' ] || fail "0082: refusals"
[ "$(n82)|$(files82)" = "$full82|none" ] || fail "0082: a refused command wrote"
# Delete the empty Team: the Draw and the Fixtures stay.
[ "$(dt82 $A 82010 $(t82 3))|$(q "select count(*) from app.match where season_id = '$S82R'")|$(q "select fixtures_published_at is not null from app.season where id = '$S82R'")" = 'ok|2|t' ] || fail "0082: an empty Team cleared the Fixtures"
# Delete R1: Old keeps Season 1 (with its consent), Kid stays in R2 with the consent and document; its files go; a stored conflict answer loses its copy.
q "insert into app.command_result (actor, command_id, result) values ('$A', '$(cmd 82011)', '{\"conflict\": {\"current\": {\"document_number\": \"DOC-82-0\"}}}'),
  ('$A', '$(cmd 82012)', '{\"conflict\": {\"current\": {\"document_number\": \"DOC-82-1\"}}}')" >/dev/null
[ "$(dt82 $A 82013 $(t82 1))|$(dt82 $A 82013 $(t82 1))" = 'ok|ok' ] || fail "0082: delete a full Team, twice"
[ "$(n82)" = 2/3/3/0/3/1/0/0/0/1/0 ] || fail "0082: left after the delete: $(n82)"
[ "$(q "select given_by from app.photo_consent where player_id = '$(p82 0)'")|$(q "select document_number from app.eligibility_record where tournament_id = '$T82'")" = 'Old himself|DOC-82-1' ] || fail "0082: shared Players"
# The photo Kid still uses stays; the Staff photo, the scan and the signature are queued.
[ "$(files82)" = 'eligibility-scans:93,player-photos:92,registration-signatures:94' ] || fail "0082: files $(files82)"
[ "$(svc "select app.signatures_to_delete()")" = "$T82/$(t82 1)/$(m82 94).png" ] || fail "0082: the job's signatures"
[ "$(q "select string_agg((result #> '{conflict,current}' is null)::text, ',' order by command_id) from app.command_result where command_id in ('$(cmd 82011)', '$(cmd 82012)')")" = 'true,false' ] || fail "0082: stored answers"
[ "$(q "select (fixtures_published_at is null) || '|' || status from app.season where id = '$S82R'")" = 'true|registration' ] || fail "0082: Fixtures not unpublished"
[ "$(q "select count(*) from app.activity_log where command_id = '$(cmd 82013)' and actor = '$A' and table_name = 'team' and op = 'delete'")" = 1 ] || fail "0082: delete not logged"
[ "$(q "select count(*) from app.activity_log where tournament_id = '$T82' and (coalesce(before::text, '') || coalesce(after::text, '')) ~ 'DOC-82|Parent 82|2012-03-04|Signer'")" = 0 ] || fail "0082: personal values in the log"
# Reset in registration; the Team codes are free again (seeded anew), then in a started Season with results, on air.
[ "$(rs82 $A 82014 ' wipe cup ')|$(n82)" = "ok|$base82" ] || fail "0082: reset in registration: $(n82)"
q "delete from storage.objects where name like '$T82/%'; delete from app.file_to_delete where name like '$T82/%'" >/dev/null
seed82 2
q "update app.season set status = 'started' where id = '$S82R';
insert into app.scorer_device (tournament_id, season_id, user_id, label, status, number_hash, expires_at) values ('$T82', '$S82R', '$D9', 'Kept phone', 'approved', repeat('0', 64), now() + interval '1 hour');
insert into app.entitlement (season_id, kind, source) values ('$S82R', 'paid_season', 'complimentary');
update app.match set status = 'live', scoring_device = '$D9' where id = '$(m82 1)';
insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id) values ('$(m82 41)', '$T82', '$S82R', '$(m82 1)', 'goal', 1, 3, now(), '$(t82 1)', '$(p82 1)');
insert into app.match_lineup (tournament_id, season_id, match_id, team_id, side, starters, kit_colour) values ('$T82', '$S82R', '$(m82 1)', '$(t82 1)', 'home', '{$(p82 1)}', '#ff0000');
insert into app.takeover_request (tournament_id, season_id, match_id, user_id, label, expires_at) values ('$T82', '$S82R', '$(m82 1)', '$D9', 'x', now());
insert into app.tiebreak_shootout (id, tournament_id, season_id, winner_team_id, loser_team_id) values ('$(m82 42)', '$T82', '$S82R', '$(t82 1)', '$(t82 2)');
insert into app.season_awards (tournament_id, season_id, award, player_id) values ('$T82', '$S82R', 'player_of_tournament', '$(p82 1)');
insert into app.live_state (tournament_id, on_air_match_id) values ('$T82', '$(m82 1)');
update app.match set mom_player_id = '$(p82 1)', status = 'finished' where id = '$(m82 1)'" >/dev/null
[ "$(dt82 $A 82015 $(t82 1))|$(tc $A "withdraw_team('$(cmd 82016)', '$(t82 3)')")|$(dt82 $A 82017 $(t82 3))" = 'season_started|ok|season_started' ] || fail "0082: a started Season's Team, withdrawn or not"
[ "$(q "select state #>> '{match,id}' from app.overlay_state where tournament_id = '$T82'")" = "$(m82 1)" ] || fail "0082: not on air before the reset"
[ "$(rs82 $A 82018 'Wipe Cup')|$(rs82 $A 82018 'Wipe Cup')|$(n82)" = "ok|ok|$base82" ] || fail "0082: reset a started Season: $(n82)"
[ "$(q "select (state ->> 'match') is null from app.overlay_state where tournament_id = '$T82'")" = t ] || fail "0082: the Overlay still shows the Match"
[ "$(q "select (select count(*) from app.match_event where season_id = '$S82R') || '/' || (select count(*) from app.season_awards where season_id = '$S82R') || '/' || (select count(*) from app.tiebreak_shootout where season_id = '$S82R') || '/' || (select count(*) from app.takeover_request where season_id = '$S82R')")" = 0/0/0/0 ] || fail "0082: results left"
[ "$(files82)" = 'eligibility-scans:93,player-photos:92,player-photos:91,registration-signatures:94' ] || fail "0082: reset files $(files82)"
# What stays: rules, Sponsor, Organiser, phone, paid tier, Season 1; the Overlay is off the Match; the log says who did it.
[ "$(q "select concat_ws('|', s.status, s.rules, s.structure, s.fixtures_published_at is null, (select caption from app.sponsor where season_id = s.id), (select count(*) from app.organiser_membership where tournament_id = '$T82'),
  (select status from app.scorer_device where season_id = s.id), (select count(*) from app.entitlement where season_id = s.id), (select status from app.season where id = '$S820'), (select on_air_match_id is null from app.live_state where tournament_id = '$T82'))
  from app.season s where s.id = '$S82R'")" = 'registration|Keep me|groups_knockout|t|Kept Sponsor|1|approved|1|finished|t' ] || fail "0082: something kept was changed"
[ "$(q "select count(*) from app.activity_log where command_id = '$(cmd 82018)' and actor = '$A' and table_name = 'season' and before->>'status' = 'started' and after->>'status' = 'registration'")" = 1 ] || fail "0082: reset not logged"
# Only the command may take a Season back, and only its own.
q "update app.season set status = 'started' where id = '$S82R'" >/dev/null
! q "update app.season set status = 'registration' where id = '$S82R'" >/dev/null 2>&1 || fail "0082: started -> registration by hand"
! q "select set_config('app.reset_season', '$S820', false); update app.season set status = 'registration' where id = '$S82R'" >/dev/null 2>&1 || fail "0082: another Season's reset opened this one"
# In setup it stays in setup.
q "insert into app.season (id, tournament_id, number) values ('$(m82 99)', '$T82', 3); insert into app.team (id, tournament_id, season_id, name, code) values ('$(t82 9)', '$T82', '$(m82 99)', 'Early', 'ERL')" >/dev/null
[ "$(rs82 $A 82019 'Wipe Cup' $(m82 99))|$(q "select status || (select count(*) from app.team where season_id = '$(m82 99)') from app.season where id = '$(m82 99)'")" = 'ok|setup0' ] || fail "0082: reset in setup"

# --- 0083 (FT-17): a Team's logo and contact. T83 (A organises, B does not): S83 in registration with an open sign-up link; GL1 and GL2 are anonymous sessions.
T83=11111111-0000-4000-8000-000000000083 S83=21111111-0000-4000-8000-000000008300
GL1=f1111111-0000-4000-8000-000000008301 GL2=f1111111-0000-4000-8000-000000008302
t83() { printf '7e111111-0000-4000-8000-%012d' "$1"; }
l83() { echo "$T83/$(t83 "$1")/7f111111-0000-4000-8000-$(printf %012d "$2").${3:-webp}"; }
# ap83 <who> <cmd> <n> <name> <phone or null> <email or null>; pr83 <who> <cmd> <n> <args>; row83 <n>
ap83() { tc "$1" "apply_team('$(cmd "$2")', '$k83', '$(t83 "$3")', '$4', $5, '$(t83 "$3")', '$(hash "logo$3")', $6)"; }
pr83() { tc "$1" "set_team_profile('$(cmd "$2")', '$(t83 "$3")', $4)"; }
row83() { q "select concat_ws('|', coalesce(right(logo_path, 6), '-'), coalesce(contact_phone, '-'), coalesce(contact_email, '-'), coalesce(applied_contact, '-')) from app.team where id = '$(t83 "$1")'"; }
up83() { as "$1" "insert into storage.objects (bucket_id, name) values ('team-logos', '$2')" 2>&1 | grep -c 'row-level security' || true; }
q "insert into auth.users (id, is_anonymous) values ('$GL1', true), ('$GL2', true);
insert into app.tournament (id, name) values ('$T83', 'Logo Cup'); insert into app.organiser_membership (tournament_id, user_id) values ('$T83', '$A');
insert into app.season (id, tournament_id, number, status) values ('$S83', '$T83', 1, 'registration')" >/dev/null
[ "$(tc $A "set_apply_link('$(cmd 83000)', '$S83', true)")" = ok ] || fail "0083: sign-up link"
k83=$(q "select key from app.apply_key where season_id = '$S83'")
# Signing up: a phone number, an email or both; neither, or a bad one, is refused and writes nothing.
[ "$(ap83 $GL1 83001 1 'No Contact' null null)|$(ap83 $GL1 83002 1 'No Contact' "' '" "''")|$(ap83 $GL1 83003 1 'Bad' null "'a@b'")|$(ap83 $GL1 83004 1 'Bad' "'98'" "'a@b.np'")|$(q "select count(*) from app.team where season_id = '$S83'")" \
  = 'contact_required|contact_required|contact_email_invalid|contact_invalid|0' ] || fail "0083: sign-up refusals"
[ "$(ap83 $GL1 83005 1 'Phone FC' "'9800000083'" null)|$(ap83 $GL1 83006 2 'Email FC' null "' m83@x.test '")|$(ap83 $GL2 83007 3 'Both FC' "'9800000084'" "'n83@x.test'")" = 'ok|ok|ok' ] || fail "0083: sign-up"
[ "$(row83 1) $(row83 2) $(row83 3)" = '-|9800000083|-|9800000083 -|-|m83@x.test|m83@x.test -|9800000084|n83@x.test|9800000084' ] || fail "0083: contacts $(row83 1) $(row83 2) $(row83 3)"
# The app before 0083 calls with the seven arguments it knows.
[ "$(tc $GL2 "apply_team(command_id => '$(cmd 83008)', key => '$k83', team_id => '$(t83 4)', name => 'Old App', contact => '9800000085', link_id => '$(t83 4)', token_hash => '$(hash logo4)')")" = ok ] || fail "0083: the older app's sign-up"
[ "$(tc $GL1 "redeem_registration_link('$(cmd 83009)', 'logo1')")|$(tc $GL2 "redeem_registration_link('$(cmd 83010)', 'logo3')")" = 'ok|ok' ] || fail "0083: redeem"
# Upload: the manager into their own Team's folder, an Organiser into any; not another Team's, another kind of name, or a non-member; at most 20.
[ "$(up83 $GL1 "$(l83 1 1)")|$(up83 $A "$(l83 1 2)")|$(up83 $GL1 "$(l83 3 1)")|$(up83 $GL1 "$(l83 1 3 svg)")|$(up83 $GL1 "$T83/x.webp")|$(up83 $B "$(l83 1 4)")" = '0|0|1|1|1|1' ] || fail "0083: who uploads"
q "insert into storage.objects (bucket_id, name) select 'team-logos', '$T83/$(t83 1)/fill' || i from generate_series(1, 18) i" >/dev/null
[ "$(up83 $GL1 "$(l83 1 5)")" = 1 ] || fail "0083: a 21st logo"
q "delete from storage.objects where bucket_id = 'team-logos' and name like '%/fill%'" >/dev/null
[ "$(q "select public::text || file_size_limit from storage.buckets where id = 'team-logos'")" = true1048576 ] || fail "0083: bucket"
# The profile: the logo must be uploaded and in the Team's folder; each field on its own; the last contact stays; a repeat answers alike.
[ "$(pr83 $GL1 83011 1 "logo_path => '$(l83 1 1)'")|$(pr83 $GL1 83011 1 "logo_path => '$(l83 1 1)'")|$(pr83 $GL1 83012 1 "logo_path => '$(l83 1 9)'")|$(pr83 $GL1 83013 1 "logo_path => '$(l83 3 1)'")" = 'ok|ok|logo_invalid|logo_invalid' ] || fail "0083: logo"
[ "$(pr83 $GL1 83014 1 "phone => ''")|$(pr83 $GL1 83015 1 "email => 'me@x.test'")|$(pr83 $GL1 83016 1 "phone => ''")|$(pr83 $GL1 83017 1 "email => ''")|$(pr83 $GL1 83018 1 "phone => 'x'")|$(pr83 $GL1 83019 1 "email => 'x'")" \
  = 'contact_required|ok|ok|contact_required|contact_invalid|contact_email_invalid' ] || fail "0083: contact"
[ "$(row83 1)" = '1.webp|-|me@x.test|me@x.test' ] || fail "0083: profile row $(row83 1)"
[ "$(pr83 $GL1 83020 3 "phone => '9811111111'")|$(pr83 $B 83021 1 "phone => '9811111111'")|$(pr83 $A 83022 1 "phone => '9811111111'")" = 'not_authorized|not_authorized|ok' ] || fail "0083: who edits"
out=$(as anon "select app.set_team_profile('$(cmd 83023)', '$(t83 1)', phone => '1234567')" 2>&1 || true)
[[ $out == *"permission denied for function"* ]] || fail "0083: anon edits: $out"
[ "$(q "select count(*) from app.activity_log where tournament_id = '$T83' and (coalesce(before::text, '') || coalesce(after::text, '')) ~ '98000000|981111|@x.test'")" = 0 ] || fail "0083: a contact in the log"
[ "$(q "select count(*) from app.activity_log where command_id = '$(cmd 83011)' and after ->> 'logo_path' = '$(l83 1 1)'")" = 1 ] || fail "0083: the logo change is not logged"
# An Organiser sends a paper Team without either.
q "insert into app.team (id, tournament_id, season_id, name, code) values ('$(t83 5)', '$T83', '$S83', 'Paper', 'PPR')" >/dev/null
[ "$(tc $A "submit_team('$(cmd 83024)', '$(t83 5)')")|$(tc $GL2 "submit_team('$(cmd 83025)', '$(t83 3)')")" = 'ok|logo_missing' ] || fail "0083: paper Team"
# The public page gives the logo, never a contact. The job takes only unused logos over a day old.
q "update app.team set status = 'approved' where id = '$(t83 1)'; insert into app.public_page_key (tournament_id, enabled) values ('$T83', true) on conflict (tournament_id) do update set enabled = true" >/dev/null
pub=$(as anon "select app.public_page((select '$(q "select key from app.public_page_key where tournament_id = '$T83'")'))")
[[ $pub == *"$(l83 1 1)"* && $pub != *9811111111* && $pub != *x.test* ]] || fail "0083: public page $pub"
[ "$(svc "select count(*) from app.logos_to_delete()")" = 0 ] || fail "0083: a new logo is deleted"
q "update storage.objects set created_at = now() - interval '2 days' where bucket_id = 'team-logos'" >/dev/null
[ "$(svc "select app.logos_to_delete()")" = "$(l83 1 2)" ] || fail "0083: unused logos"
# 0084: a deleted Team's logo goes on the next run, however new; a logo another Team still uses stays.
q "insert into storage.objects (bucket_id, name) values ('team-logos', '$(l83 2 1)'), ('team-logos', '$(l83 2 2)'); update app.team set logo_path = '$(l83 2 1)' where id = '$(t83 2)'; update app.team set logo_path = '$(l83 2 2)' where id = '$(t83 3)'" >/dev/null
[ "$(svc "select app.logos_to_delete()")" = "$(l83 1 2)" ] || fail "0084: a Team's own logo is listed"
[ "$(tc $A "delete_team('$(cmd 84001)', '$(t83 2)')")|$(svc "select string_agg(x, ',' order by x) from app.logos_to_delete() x")" = "ok|$(l83 1 2),$(l83 2 1)" ] || fail "0084: a deleted Team's logo"
# A returning Team brings its logo and contacts.
q "update app.season set status = 'started' where id = '$S83'" >/dev/null
# 0085: after the start an Organiser still adds a logo and a contact, and checks a late document; name, code and a Registration link stay closed.
P85=9f111111-0000-4000-8000-000000008501 R85=bf111111-0000-4000-8000-000000008501
[ "$(up83 $A "$(l83 5 1)")|$(pr83 $A 85001 5 "logo_path => '$(l83 5 1)', phone => '9822222222'")|$(row83 5)" = '0|ok|1.webp|9822222222|-|-' ] || fail "0085: logo after the start $(row83 5)"
[ "$(pr83 $GL2 85002 3 "phone => '9833333333'")|$(pr83 $B 85003 5 "phone => '9833333333'")|$(tc $A "edit_team('$(cmd 85004)', '$(t83 5)', $(ver "$(t83 5)"), name => 'Late')")" = 'season_started|not_authorized|season_started' ] || fail "0085: who edits after the start"
[ "$(tc $A "add_player('$(cmd 85005)', '$(t83 5)', '$P85', 'Late Rana', 9, '$grown', false, confirmed => true)")|$(tc $A "add_eligibility('$(cmd 85006)', '$(t83 5)', '$P85', '$R85', 'emis', '85', confirmed => true)")" = 'ok|ok' ] || fail "0085: a late Player and document"
[ "$(vf $B 85007 "$(t83 5)" $P85 1)|$(vf $GL2 85008 "$(t83 5)" $P85 1)|$(vf $A 85009 "$(t83 5)" $P85 1)|$(q "select verified_by from app.eligibility_record where id = '$R85'")" = "not_authorized|not_authorized|ok|$A" ] || fail "0085: verify after the start"
q "update app.season set status = 'finished' where id = '$S83'" >/dev/null
[ "$(pr83 $A 85010 5 "phone => '9844444444'")|$(vf $A 85011 "$(t83 5)" $P85 2)" = 'season_finished|season_finished' ] || fail "0085: a finished Season"
q "
insert into app.season (id, tournament_id, number, status) values ('$(t83 90)', '$T83', 2, 'registration')" >/dev/null
[ "$(tc $A "add_returning_teams('$(cmd 83030)', '$(t83 90)', '[{\"from_team_id\": \"$(t83 1)\", \"team_id\": \"$(t83 91)\", \"link_id\": \"$(t83 91)\", \"token_hash\": \"$(hash logo91)\"}]')")|$(row83 91)" = 'ok|1.webp|9811111111|me@x.test|-' ] || fail "0083: returning Team $(row83 91)"

# --- Season 1 verified (Story 6.6): supabase/verify_season1.mjs compares the copy with the legacy tables (tables included, as league.js orders them).
# It runs from a throwaway postgres container on this container's network. The alterations go to clones of the database, so the real copy is never touched.
all_sums() { { legacy_sums; for t in $(psql -c "select tablename from pg_tables where schemaname = 'app' order by 1"); do
  echo "app.$t $(psql -c "select count(*) || ' ' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') from app.$t x")"; done; }; }
sums_before=$(all_sums)
verify() {  # verify <database> -> output and exit code in $vout / $vcode
  vcode=0
  vout=$(TSL_DB_URL=postgresql://postgres@127.0.0.1/$1 TSL_DOCKER_ARGS="--network container:$name" TSL_PSQL_IMAGE=postgres:17-alpine node "$dir/../verify_season1.mjs" 2>&1) || vcode=$?
}
clone() { psql -c "create database $1 template postgres" >/dev/null; }  # alter it with: docker exec -i ... psql -d $1
cpsql() { local d=$1; shift; docker exec -i -e PGOPTIONS=-cclient_min_messages=warning "$name" psql -h 127.0.0.1 -U postgres -d "$d" -v ON_ERROR_STOP=1 -qAt "$@"; }
verify postgres
[ $vcode = 0 ] && [[ $vout == *$'\nok' ]] || fail "verify: clean run (exit $vcode): $vout"
[[ $vout == *"no recorded scorer"* && $vout == *"kick-off is not compared"* ]] || fail "verify: expected notes missing: $vout"
# A goal minute changed: the exact line, exit 1.
clone tslalt
pick=$(q "select m.ord || '|' || h.code || '|' || a.code || '|' || e.minute || '|' || e.id from app.match_event e join app.match m on m.id = e.match_id join app.team h on h.id = m.home_team_id
  join app.team a on a.id = m.away_team_id where m.season_id = '$TSLS' and e.kind = 'goal' and e.player_id is not null and e.minute <> 2 order by e.id limit 1")
IFS='|' read -r pn ph pa pmin pid <<<"$pick"
cpsql tslalt -c "set session_replication_role = replica; update app.match_event set minute = 2 where id = '$pid'" >/dev/null
verify tslalt
[ $vcode = 1 ] || fail "verify: changed minute did not exit 1 (exit $vcode): $vout"
[[ $vout == *"Match $pn ($ph v $pa): goal minute: legacy $pmin, app 2"* ]] || fail "verify: changed minute line missing: $vout"
[[ $vout != *$'\nok' ]] || fail "verify: changed minute printed ok"
psql -c "drop database tslalt with (force)" >/dev/null
# An extra goal (the trigger moves the score): goal and score lines.
clone tslalt
cpsql tslalt -c "select set_config('app.actor', '5ea50001-0000-4000-8000-000000000001', false), set_config('app.command_id', gen_random_uuid()::text, false);
  insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id, own_goal)
  select gen_random_uuid(), tournament_id, season_id, match_id, kind, period, 59, now(), team_id, player_id, own_goal from app.match_event where season_id = '$TSLS' and kind = 'goal' and player_id is not null order by id limit 1" >/dev/null
verify tslalt
[ $vcode = 1 ] || fail "verify: extra goal did not exit 1 (exit $vcode): $vout"
[[ $vout == *": goal: legacy none, app "* && $vout == *": score: legacy "* ]] || fail "verify: extra goal lines missing: $vout"
psql -c "drop database tslalt with (force)" >/dev/null
# A group Match result changed: table rows differ.
clone tslalt
cpsql tslalt -c "set session_replication_role = replica; update app.match set hg = hg + 3 where id = (select id from app.match where season_id = '$TSLS' and stage = 'group' order by ord limit 1)" >/dev/null
verify tslalt
[ $vcode = 1 ] || fail "verify: changed result did not exit 1 (exit $vcode): $vout"
[[ $vout == *"Group "*", "*": GF: legacy "* && $vout == *": GA: legacy "* ]] || fail "verify: table row lines missing: $vout"
psql -c "drop database tslalt with (force)" >/dev/null
# No copy in the database.
clone tslalt
cpsql tslalt -c "set session_replication_role = replica; delete from app.season where id = '$TSLS'" >/dev/null
verify tslalt
[ $vcode = 1 ] && [[ $vout == *"Season 1 copy not found"* ]] || fail "verify: not copied (exit $vcode): $vout"
psql -c "drop database tslalt with (force)" >/dev/null
# A bad connection string: exit 2, and the string is not printed.
vcode=0
vout=$(TSL_DB_URL=postgresql://postgres:secretpw@127.0.0.1/nodb TSL_DOCKER_ARGS="--network container:$name" TSL_PSQL_IMAGE=postgres:17-alpine node "$dir/../verify_season1.mjs" 2>&1) || vcode=$?
[ $vcode = 2 ] && [[ $vout != *secretpw* ]] || fail "verify: bad URL (exit $vcode): $vout"
vcode=0
vout=$(env -u TSL_DB_URL node "$dir/../verify_season1.mjs" 2>&1) || vcode=$?
[ $vcode = 2 ] || fail "verify: missing URL (exit $vcode): $vout"
# Nothing was written: legacy and app row counts and checksums are unchanged.
[ "$(all_sums)" = "$sums_before" ] || fail "verify: a row changed while verifying"

echo ok
