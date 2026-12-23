-- 0063_template_designs.sql: a custom Template stored as a design (TB-1).
-- app.platform_admin (user_id pk): the people who may save designs. No client policy, no client grant; the founder adds themselves in the SQL Editor (see the README).
-- app.is_platform_admin(): true for the signed-in user when listed there.
-- app.template_design (key pk matching ^[a-z0-9][a-z0-9_-]{0,39}$, name 1 to 60 characters, layout jsonb, background_path text null, version, updated_at):
--   RLS on, no client policy or grant, every change in the Activity log (no Tournament; id is a generated column as the log needs one).
-- app.template_layout_valid(layout): the exact shape and ranges the app also checks (domain/templateDesign.ts):
--   {version: 1, background: {fill: primary|secondary|navy|white, image: boolean, dim: 0 to 80},
--    blocks: {logo, tournament, round, home, away, score, goals, when, sponsors}}, each block {x, y, w, visible} in % of the 1080x1350 canvas
--   (x, y 0 to 100; w 5 to 100; x + w at most 100); tournament, round, score, goals and when also carry align: left|center|right.
-- app.save_template_design(command_id, key, name, layout, background_path, expected_version): platform admins only (else not_authorized), layout_invalid / key_invalid /
--   name_invalid for a bad design, a stale expected_version writes nothing and returns the conflict envelope (as 0050 save_layout); expected_version 0 creates.
-- app.template_designs(): platform admins get every design [{key, name, layout, background_path, version}]; everyone else [].
-- app.template_design_for(tournament_id): a member of the Tournament whose custom_template is delivered gets {layout, background_path} of the design under its
--   template_key, else null (also for non-members and for a key with no design).
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

create table if not exists app.platform_admin (user_id uuid primary key references auth.users (id) on delete cascade);
alter table app.platform_admin enable row level security;
revoke all on app.platform_admin from public, anon, authenticated;

create or replace function app.is_platform_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from app.platform_admin a where a.user_id = auth.uid())
$$;

create table if not exists app.template_design (
  key text primary key check (key ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  id uuid not null unique default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 60),
  layout jsonb not null,
  background_path text check (background_path is null or (char_length(background_path) <= 200 and background_path ~ '^[A-Za-z0-9_./-]+$' and background_path !~ '(^/|\.\.)')),
  version int not null default 1,
  updated_at timestamptz not null default now()
);
create or replace trigger log_change after insert or update or delete on app.template_design
  for each row execute function app.log_change('tournament_id', '{}');
alter table app.template_design enable row level security;
revoke all on app.template_design from public, anon, authenticated;

create or replace function app.template_layout_valid(l jsonb) returns boolean
language plpgsql immutable security definer set search_path = '' as $$
declare
  k text;
  v jsonb;
  n text;
  keys text[];
begin
  -- Type checks first, each in its own IF: jsonb_object_keys errors on a non-object, and SQL doesn't promise OR short-circuits.
  if jsonb_typeof(l) is distinct from 'object' then return false; end if;
  if (select array_agg(x order by x) from jsonb_object_keys(l) x) is distinct from array['background', 'blocks', 'version'] then return false; end if;
  if l -> 'version' is distinct from '1'::jsonb then return false; end if;
  v := l -> 'background';
  if jsonb_typeof(v) is distinct from 'object' then return false; end if;
  if (select array_agg(x order by x) from jsonb_object_keys(v) x) is distinct from array['dim', 'fill', 'image'] then return false; end if;
  if jsonb_typeof(v -> 'fill') is distinct from 'string' or (v ->> 'fill') <> all (array['primary', 'secondary', 'navy', 'white']) then return false; end if;
  if jsonb_typeof(v -> 'image') is distinct from 'boolean' or jsonb_typeof(v -> 'dim') is distinct from 'number' then return false; end if;
  if (v ->> 'dim')::numeric < 0 or (v ->> 'dim')::numeric > 80 then return false; end if;
  if jsonb_typeof(l -> 'blocks') is distinct from 'object' then return false; end if;
  if (select array_agg(x order by x) from jsonb_object_keys(l -> 'blocks') x) is distinct from array['away', 'goals', 'home', 'logo', 'round', 'score', 'sponsors', 'tournament', 'when'] then
    return false;
  end if;
  for k, v in select * from jsonb_each(l -> 'blocks') loop
    keys := case when k in ('tournament', 'round', 'score', 'goals', 'when') then array['align', 'visible', 'w', 'x', 'y'] else array['visible', 'w', 'x', 'y'] end;
    if jsonb_typeof(v) is distinct from 'object' then return false; end if;
    if (select array_agg(x order by x) from jsonb_object_keys(v) x) is distinct from keys then return false; end if;
    if jsonb_typeof(v -> 'visible') is distinct from 'boolean' then return false; end if;
    if 'align' = any (keys) and (jsonb_typeof(v -> 'align') is distinct from 'string' or (v ->> 'align') <> all (array['left', 'center', 'right'])) then return false; end if;
    foreach n in array array['x', 'y', 'w'] loop
      if jsonb_typeof(v -> n) is distinct from 'number' then return false; end if;
      if (v ->> n)::numeric < (case when n = 'w' then 5 else 0 end) or (v ->> n)::numeric > 100 then return false; end if;
    end loop;
    if (v ->> 'x')::numeric + (v ->> 'w')::numeric > 100 then return false; end if;
  end loop;
  return true;
end $$;

create or replace function app.save_template_design(command_id uuid, key text, name text, layout jsonb, background_path text, expected_version int)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'save_template_design', '{}'::jsonb);
  r jsonb;
  cur app.template_design;
  who text;
  who_at timestamptz;
begin
  -- authorize knows no platform action: for a verified account it says not_authorized, which the platform list overrides.
  if denied is null or denied = 'not_authorized' then
    denied := case when app.is_platform_admin() then null else 'not_authorized' end;
  end if;
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  -- Two first saves (no row to lock) wait for each other, so only one sees version 0.
  perform pg_advisory_xact_lock(hashtext('template_design:' || coalesce(key, '')));
  select * into cur from app.template_design x where x.key = key for update;
  if key is null or key !~ '^[a-z0-9][a-z0-9_-]{0,39}$' then
    r := jsonb_build_object('ok', false, 'code', 'key_invalid', 'message', 'That key is not valid.');
  elsif name is null or char_length(name) not between 1 and 60 then
    r := jsonb_build_object('ok', false, 'code', 'name_invalid', 'message', 'The name needs 1 to 60 characters.');
  elsif layout is null or not app.template_layout_valid(layout)
    or (background_path is not null and (char_length(background_path) > 200 or background_path !~ '^[A-Za-z0-9_./-]+$' or background_path ~ '(^/|\.\.)')) then
    r := jsonb_build_object('ok', false, 'code', 'layout_invalid', 'message', 'That design is not valid.');
  elsif coalesce(cur.version, 0) is distinct from expected_version then
    select coalesce(split_part(u.email, '@', 1), ''), g.at into who, who_at
    from app.activity_log g left join auth.users u on u.id = g.actor
    where g.table_name = 'template_design' and g.row_id = cur.id order by g.id desc limit 1;
    r := jsonb_build_object('ok', false, 'code', 'version_conflict', 'message', 'Someone else changed this first.',
      'conflict', jsonb_build_object('current_version', coalesce(cur.version, 0),
        'current', jsonb_build_object('name', cur.name, 'layout', cur.layout, 'background_path', cur.background_path),
        'changed_by', coalesce(who, ''), 'changed_at', coalesce(who_at, now())));
  else
    insert into app.template_design as x (key, name, layout, background_path) values (key, name, layout, background_path)
    on conflict on constraint template_design_pkey do update
      set name = excluded.name, layout = excluded.layout, background_path = excluded.background_path, version = x.version + 1, updated_at = now();
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Design saved.', 'version', coalesce(cur.version, 0) + 1);
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

create or replace function app.template_designs() returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when app.is_platform_admin() then coalesce((select jsonb_agg(jsonb_build_object('key', d.key, 'name', d.name, 'layout', d.layout,
    'background_path', d.background_path, 'version', d.version) order by d.key) from app.template_design d), '[]'::jsonb) else '[]'::jsonb end
$$;

create or replace function app.template_design_for(p_tournament_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('layout', d.layout, 'background_path', d.background_path)
  from app.custom_template c join app.template_design d on d.key = c.template_key
  where c.tournament_id = p_tournament_id and c.status = 'delivered' and app.is_member(p_tournament_id)
$$;

revoke all on function app.is_platform_admin(), app.template_layout_valid(jsonb), app.save_template_design(uuid, text, text, jsonb, text, int),
  app.template_designs(), app.template_design_for(uuid) from public, anon, authenticated;
grant execute on function app.save_template_design(uuid, text, text, jsonb, text, int), app.template_designs(), app.template_design_for(uuid) to authenticated;
