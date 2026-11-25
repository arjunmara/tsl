-- 0046_overlay_state.sql: the Overlay link and its public-safe state (Story 7.1, FR-40, AD-27).
-- app.entitlement: what a Season has paid for (kind paid_season). Until Epic 8 the founder inserts `complimentary` rows in the SQL
--   Editor (see the README); no client role can write it, and each grant shows in the Activity log as "Complimentary grant".
-- app.overlay_state: one row per Tournament, made with the Tournament: a server-generated key (the Overlay link carries it, about 244 random
--   bits) and `state`, the only thing the stream sees. Triggers rewrite it in the same transaction as any change that shows on it, and
--   broadcast it on the public channel 'overlay:<key>'. While the gate Season (the On-air Match's Season, else the Tournament's latest)
--   has no paid_season row, state is {}. No client role can read or write the table: anon reads one row through app.overlay_by_key(key)
--   (wrong key: null; nothing lists rows or keys); an Organiser gets the key through app.overlay_link(tournament).
-- app.season_allows(season, 'overlay') is the one place the Paid gate is decided (null = paid, else not_paid).
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

-- Entitlement ------------------------------------------------------------------------------------
create table if not exists app.entitlement (
  id uuid primary key default gen_random_uuid(),
  tournament_id uuid not null references app.tournament (id),
  season_id uuid not null references app.season (id),
  kind text not null check (kind in ('paid_season')),
  granted_at timestamptz not null default now(),
  source text not null check (source in ('payment', 'complimentary')),
  version int not null default 1,
  unique (season_id, kind)
);

create or replace function app.entitlement_tournament() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  select s.tournament_id into new.tournament_id from app.season s where s.id = new.season_id;
  return new;
end $$;
create or replace trigger entitlement_tournament before insert or update on app.entitlement
  for each row execute function app.entitlement_tournament();

create or replace trigger log_change after insert or update or delete on app.entitlement
  for each row execute function app.log_change('tournament_id', '{}');

alter table app.entitlement enable row level security;
drop policy if exists member_read on app.entitlement;
create policy member_read on app.entitlement for select to authenticated using (app.is_member(tournament_id));
revoke all on app.entitlement from public, anon, authenticated;
grant select on app.entitlement to authenticated;

-- The Activity log names a grant made in the SQL Editor (no actor) "Complimentary grant". Same view as 0026 with one branch.
create or replace view app.activity_view with (security_invoker = true) as
select l.id, l.tournament_id, l.at, l.actor, l.command_id,
  case when l.actor is null and l.table_name = 'entitlement' and app.is_member(l.tournament_id) then 'Complimentary grant'
    else app.actor_name(l.tournament_id, l.actor) end as who,
  l.table_name, l.row_id, l.op,
  l.before, l.after, l.reason, tm.team_id,
  case when l.table_name = 'match' then array_remove(array[(c.j ->> 'home_team_id')::uuid, (c.j ->> 'away_team_id')::uuid], null)
    when tm.team_id is not null then array[tm.team_id] else '{}'::uuid[] end as team_ids,
  case when l.table_name = 'match' then l.row_id end as match_id,
  case when l.table_name = 'season' then l.row_id
    else coalesce((c.j ->> 'season_id')::uuid, (select t.season_id from app.team t where t.id = tm.team_id)) end as season_id
from app.activity_log l
cross join lateral (select coalesce(l.after, l.before) as j) c
cross join lateral (select case
  when l.table_name = 'team' then l.row_id
  when l.table_name in ('squad_entry', 'staff', 'draw_slot') then (c.j ->> 'team_id')::uuid
  when l.table_name in ('player', 'eligibility_record', 'photo_consent') then coalesce(
    (select (coalesce(g.after, g.before) ->> 'team_id')::uuid from app.activity_log g
      where g.command_id = l.command_id and g.table_name = 'squad_entry' limit 1),
    (select e.team_id from app.squad_entry e
      where e.player_id = case when l.table_name = 'player' then l.row_id else (c.j ->> 'player_id')::uuid end
      order by e.created_at desc limit 1))
  end as team_id) tm;
revoke all on app.activity_view from public, anon, authenticated;
grant select on app.activity_view to authenticated;

-- The Paid gate: as in 0025, with the `overlay` action decided by the Season's entitlement alone.
create or replace function app.season_allows(p_season_id uuid, p_action text, p_team_id uuid, p_confirmed boolean) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  s text;
  need boolean;
  closes timestamptz;
  entered timestamptz;
begin
  select status into s from app.season where id = p_season_id;
  if s is null then return 'not_found'; end if;
  if p_action = 'overlay' then
    return case when exists (select 1 from app.entitlement e where e.season_id = p_season_id and e.kind = 'paid_season') then null else 'not_paid' end;
  end if;
  select a.confirm into need from app.season_action a where a.action = p_action and a.status = s;
  if not found then return 'season_' || s; end if;
  if need then
    if p_team_id is not null then return 'season_' || s; end if;
    if not coalesce(p_confirmed, false) then return 'confirmation_required'; end if;
  end if;
  if p_team_id is null then return null; end if;
  closes := app.link_closes_at(p_team_id);
  if closes is null then return null; end if;
  begin
    entered := (nullif(current_setting('request.headers', true), '')::json ->> 'x-entered-at')::timestamptz;
  exception when others then
    entered := null;
  end;
  entered := least(coalesce(entered, now()), now());
  if entered < closes and now() < closes + app.grace_window() then return null; end if;
  return 'registration_closed';
end $$;
revoke all on function app.season_allows(uuid, text, uuid, boolean) from public, anon, authenticated;

-- Overlay state -----------------------------------------------------------------------------------
create table if not exists app.overlay_state (
  tournament_id uuid primary key references app.tournament (id) on delete cascade,
  key text not null unique default translate(rtrim(encode(decode(
    replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '='), '+/', '-_'),
  state jsonb not null default '{}',
  updated_at timestamptz not null default now()
);
alter table app.overlay_state enable row level security;
revoke all on app.overlay_state from public, anon, authenticated;

-- Rewrites one Tournament's row and, when it changed, broadcasts it. A failing broadcast never blocks the change that caused it.
create or replace function app.overlay_refresh(p_tournament_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  o app.overlay_state;
  ls app.live_state;
  sid uuid;
  m app.match;
  r record;
  hc app.team;
  ac app.team;
  c jsonb;
  per int;
  sc record;
  st jsonb := '{}';
  mt jsonb;
  nf jsonb;
  sp jsonb;
begin
  select * into o from app.overlay_state x where x.tournament_id = p_tournament_id for update;
  if not found then return; end if;
  select * into ls from app.live_state x where x.tournament_id = p_tournament_id;
  select x.season_id into sid from app.match x where x.id = ls.on_air_match_id;
  if sid is null then
    select x.id into sid from app.season x where x.tournament_id = p_tournament_id order by x.number desc limit 1;
  end if;
  if sid is not null and app.season_allows(sid, 'overlay') is null then
    select * into m from app.match x where x.id = ls.on_air_match_id and x.season_id = sid;
    select x.home_team_id as h, x.away_team_id as a into r from app.match_resolve(sid) x where x.match_id = m.id;
    if m.id is not null and r.h is not null and r.a is not null then
      select * into hc from app.team t where t.id = r.h;
      select * into ac from app.team t where t.id = r.a;
      select * into sc from app.match_score(m.id);
      c := coalesce(m.clock, '{"running": false, "anchor_at": null, "elapsed_ms": 0, "period": 0}');
      per := coalesce((c ->> 'period')::int, 0);
      mt := jsonb_build_object(
        'id', m.id,
        'home', jsonb_build_object('code', hc.code, 'kit', coalesce(
          (select l.kit_colour from app.match_lineup l where l.match_id = m.id and l.team_id = hc.id), hc.kit_colour)),
        'away', jsonb_build_object('code', ac.code, 'kit', coalesce(
          (select l.kit_colour from app.match_lineup l where l.match_id = m.id and l.team_id = ac.id), ac.kit_colour)),
        'score', jsonb_build_object('home', sc.hg, 'away', sc.ag),
        'clock', jsonb_build_object('running', coalesce((c ->> 'running')::boolean, false), 'anchor_at', c -> 'anchor_at',
          'elapsed_ms', coalesce((c ->> 'elapsed_ms')::int, 0), 'period', per),
        'period', per,
        'fouls', jsonb_build_object(
          'home', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'foul' and e.deleted_at is null and e.period = per and e.team_id = hc.id),
          'away', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'foul' and e.deleted_at is null and e.period = per and e.team_id = ac.id)),
        'timeouts', jsonb_build_object(
          'home', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'timeout' and e.deleted_at is null and e.period = per and e.team_id = hc.id),
          'away', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'timeout' and e.deleted_at is null and e.period = per and e.team_id = ac.id)));
    end if;
    -- The next unplayed Match of the Season: Team codes, or the label ("A1") while a side is unknown.
    select jsonb_build_object('home', coalesce(th.code, x.home_src), 'away', coalesce(ta.code, x.away_src), 'kickoff_at', mm.kick_off) into nf
    from app.match mm join app.match_resolve(sid) x on x.match_id = mm.id
    left join app.team th on th.id = x.home_team_id left join app.team ta on ta.id = x.away_team_id
    where mm.season_id = sid and mm.status = 'scheduled' order by mm.kick_off nulls last, mm.ord limit 1;
    select jsonb_build_object('name', s.caption, 'logo_path', s.logo_path) into sp from app.sponsor s where s.id = ls.popup_sponsor_id;
    st := jsonb_build_object(
      'match', mt,
      'power_play', null,
      'scene', ls.scene_override,
      'next_fixture', nf,
      'layout', null,
      'branding', (select jsonb_build_object('primary', t.brand_primary, 'secondary', t.brand_secondary, 'logo_path', t.logo_path, 'template', t.template)
        from app.tournament t where t.id = p_tournament_id),
      'sponsor', sp);
  end if;
  if st is distinct from o.state then
    update app.overlay_state x set state = st, updated_at = now() where x.tournament_id = p_tournament_id;
    begin
      perform realtime.send(st, 'state', 'overlay:' || o.key, false);
    exception when others then
      null;
    end;
  end if;
end $$;

-- One trigger function for every table that shows on the Overlay.
create or replace function app.overlay_after() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform app.overlay_refresh((to_jsonb(coalesce(new, old)) ->> case tg_table_name when 'tournament' then 'id' else 'tournament_id' end)::uuid);
  return null;
end $$;

create or replace function app.overlay_new_tournament() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into app.overlay_state (tournament_id) values (new.id) on conflict do nothing;
  return null;
end $$;
create or replace trigger overlay_new after insert on app.tournament for each row execute function app.overlay_new_tournament();
insert into app.overlay_state (tournament_id) select t.id from app.tournament t on conflict do nothing;

create or replace trigger overlay_refresh after insert or update or delete on app.match for each row execute function app.overlay_after();
create or replace trigger overlay_refresh after insert or update or delete on app.match_event for each row execute function app.overlay_after();
create or replace trigger overlay_refresh after insert or update or delete on app.live_state for each row execute function app.overlay_after();
create or replace trigger overlay_refresh after update of brand_primary, brand_secondary, logo_path, template on app.tournament
  for each row execute function app.overlay_after();
create or replace trigger overlay_refresh after insert or update or delete on app.team for each row execute function app.overlay_after();
create or replace trigger overlay_refresh after insert or update or delete on app.sponsor for each row execute function app.overlay_after();
create or replace trigger overlay_refresh after insert or update or delete on app.entitlement for each row execute function app.overlay_after();
-- The gate Season (latest Season when nothing is on air), the kit colour of the day and the next-fixture labels.
create or replace trigger overlay_refresh after insert or update or delete on app.season for each row execute function app.overlay_after();
create or replace trigger overlay_refresh after insert or update or delete on app.match_lineup for each row execute function app.overlay_after();
create or replace trigger overlay_refresh after insert or update or delete on app.draw_slot for each row execute function app.overlay_after();

-- Reads --------------------------------------------------------------------------------------------
-- The state behind a key, or null for any other key. The only way anon reads the table.
create or replace function app.overlay_by_key(p_key text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select o.state from app.overlay_state o where o.key = p_key
$$;

-- An Organiser's Overlay link: {key, paid} for the Tournament's latest Season; null for anyone else.
create or replace function app.overlay_link(p_tournament_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('key', o.key, 'paid', coalesce((select app.season_allows(s.id, 'overlay') is null
    from app.season s where s.tournament_id = o.tournament_id order by s.number desc limit 1), false))
  from app.overlay_state o where o.tournament_id = p_tournament_id and app.is_member(o.tournament_id)
$$;

revoke all on function app.entitlement_tournament(), app.overlay_refresh(uuid), app.overlay_after(), app.overlay_new_tournament(),
  app.overlay_by_key(text), app.overlay_link(uuid) from public, anon, authenticated;
grant execute on function app.overlay_by_key(text) to anon, authenticated;
grant execute on function app.overlay_link(uuid) to authenticated;
