-- 0072_public_page.sql: the public tournament page for fans, and the minor's name consent (FT-6a).
-- app.public_page_key: at most one row per Tournament, made when an Organiser first turns the page on: a server-generated key (12 random hex
--   characters, about 48 bits; the public link /f/<key> carries it) and `enabled`. No client role can read or write the table; nothing lists keys.
--   Turning the page on or off is logged by hand ("Public page turned on" / "off"), so the key never reaches the Activity log.
-- app.set_public_page(command_id, tournament_id, enabled): Organisers of the Tournament only. app.public_page_link(tournament): an Organiser reads
--   {key, enabled} (key null until first turned on).
-- app.public_page(key): anon-readable; null for a wrong key or a page that is off. Otherwise one JSON of the Tournament's latest Season that is not
--   in setup: Teams (name, code, kit), Matches (once Fixtures are published; walkover flag), group tables, top scorers, goals and cards. Names are
--   gated by app.public_name: a Player who is 18 or over at the Season's start shows by name; a minor shows by name only with public-name consent
--   (and the guardian's name recorded), else "#<shirt> <code>" or "A <code> Player". No date of birth, photo, document, Staff or contact ever appears.
-- app.photo_consent.name_public + name_given_by: a minor's public-name consent for that Season, asked beside the Photo consent but standing on its own:
--   the parent or guardian's name is kept in name_given_by (required with the consent). app.set_name_public(command_id, team_id, player_id, name_public,
--   given_by, confirmed) writes it; add_player and edit_player are unchanged. A trigger clears the name consent whenever the Photo consent's given_by goes
--   from set to null (Delete personal details, or photo consent withdrawn), so a later re-tick never revives it.
-- Matches of a non-knockout stage with a withdrawn Team whose results are void show void and void_team, with no score and no goals or cards.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

alter table app.photo_consent add column if not exists name_public boolean not null default false;
alter table app.photo_consent add column if not exists name_given_by text
  check (char_length(name_given_by) between 1 and 80 and name_given_by !~ '[\u0001-\u001f\u007f-\u009f  ]');
alter table app.photo_consent drop constraint if exists photo_consent_name_check;
alter table app.photo_consent drop constraint if exists photo_consent_name_check;
alter table app.photo_consent add constraint photo_consent_name_check check (not name_public or name_given_by is not null);
create or replace trigger log_change after insert or update or delete on app.photo_consent
  for each row execute function app.log_change('tournament_id', '{given_by,name_given_by}');

-- The Photo consent's guardian going away takes the name consent with it.
create or replace function app.photo_consent_name_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.given_by is not null and new.given_by is null then
    new.name_public := false;
    new.name_given_by := null;
  end if;
  return new;
end $$;
create or replace trigger name_guard before update on app.photo_consent
  for each row execute function app.photo_consent_name_guard();
revoke all on function app.photo_consent_name_guard() from public, anon, authenticated;

create table if not exists app.public_page_key (
  tournament_id uuid primary key references app.tournament (id) on delete cascade,
  key text not null unique default substr(replace(gen_random_uuid()::text, '-', ''), 1, 12),
  enabled boolean not null default false
);
alter table app.public_page_key enable row level security;
revoke all on app.public_page_key from public, anon, authenticated;

-- The name a fan may see for a Player in a Season (null for an unknown Player).
create or replace function app.public_name(p_player_id uuid, p_season_id uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when p.date_of_birth <= (coalesce(s.starts_on, (now() at time zone 'Asia/Kathmandu')::date) - interval '18 years')::date
      or exists (select 1 from app.photo_consent c
        where c.player_id = p.id and c.season_id = s.id and c.name_public and c.name_given_by is not null) then p.name
    else coalesce('#' || x.shirt_number::text || ' ' || x.code, 'A ' || x.code || ' Player', 'A Player') end
  from app.player p
  join app.season s on s.id = p_season_id
  left join lateral (select e.shirt_number, t.code from app.squad_entry e join app.team t on t.id = e.team_id
    where e.player_id = p.id and t.season_id = s.id limit 1) x on true
  where p.id = p_player_id
$$;

create or replace function app.public_page(p_key text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  k app.public_page_key;
  s app.season;
  tn text;
begin
  select * into k from app.public_page_key x where x.key = p_key and x.enabled;
  if not found then return null; end if;
  select t.name into tn from app.tournament t where t.id = k.tournament_id;
  select * into s from app.season x where x.tournament_id = k.tournament_id and x.status <> 'setup' order by x.number desc limit 1;
  if not found then return jsonb_build_object('tournament', tn, 'season', null); end if;
  return jsonb_build_object(
    'tournament', tn,
    'season', jsonb_build_object('number', s.number, 'status', s.status, 'starts_on', s.starts_on, 'venue', s.venue),
    'teams', (select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'code', t.code, 'kit', t.kit_colour,
        'withdrawn', t.status = 'withdrawn') order by t.name), '[]')
      from app.team t where t.season_id = s.id and t.status in ('approved', 'withdrawn')),
    'matches', case when s.fixtures_published_at is null then '[]'::jsonb else (select coalesce(jsonb_agg(jsonb_build_object(
        'id', m.id, 'ord', m.ord, 'stage', m.stage, 'round', m.round, 'label', m.label, 'home', r.home_team_id, 'away', r.away_team_id,
        'home_src', r.home_src, 'away_src', r.away_src, 'kick_off', m.kick_off, 'status', m.status, 'hg', case when v.id is null then m.hg end, 'ag', case when v.id is null then m.ag end,
        'home_pens', case when v.id is null then m.home_pens end, 'away_pens', case when v.id is null then m.away_pens end, 'walkover', m.walkover and v.id is null,
        'void', v.id is not null, 'void_team', v.id) order by m.ord), '[]')
      from app.match m join app.match_resolve(s.id) r on r.match_id = m.id
        left join lateral (select t.id from app.team t where t.id in (m.home_team_id, m.away_team_id) and m.stage <> 'knockout'
          and t.status = 'withdrawn' and t.results_void limit 1) v on true
      where m.season_id = s.id) end,
    'standings', (select coalesce(jsonb_agg(jsonb_build_object('grp', c.grp, 'pos', c.pos, 'team', c.team_id, 'p', c.p, 'w', c.w, 'd', c.d, 'l', c.l,
        'gf', c.gf, 'ga', c.ga, 'gd', c.gd, 'pts', c.pts, 'provisional', c.provisional) order by c.grp, c.pos), '[]')
      from app.standings_calc(s.id) c),
    -- As season_top_scorers (0071), without its Organiser check; the top 30.
    'scorers', (select coalesce(jsonb_agg(jsonb_build_object('name', app.public_name(g.pid, s.id), 'team', g.team_id, 'goals', g.goals)
        order by g.goals desc, g.pid), '[]')
      from (select coalesce((select y.player_id from app.squad_entry y join app.team m on m.id = y.team_id
            where m.season_id = s.id and app.player_root(y.player_id) = h.root order by y.created_at desc, y.player_id limit 1), h.root) as pid,
          h.team_id, h.goals
        from (select app.player_root(e.player_id) as root, (array_agg(e.team_id order by e.entered_at desc))[1] as team_id, count(*)::int as goals
          from app.match_event e
          where e.season_id = s.id and e.kind = 'goal' and e.deleted_at is null and e.player_id is not null and not e.own_goal
            and not exists (select 1 from app.match m join app.team t on t.id in (m.home_team_id, m.away_team_id)
              where m.id = e.match_id and m.stage <> 'knockout' and t.status = 'withdrawn' and t.results_void)
          group by app.player_root(e.player_id)) h
        order by h.goals desc, h.root limit 30) g),
    'events', case when s.fixtures_published_at is null then '[]'::jsonb else (select coalesce(jsonb_agg(jsonb_build_object(
        'match_id', e.match_id, 'kind', e.kind, 'card', e.card, 'own_goal', e.own_goal, 'minute', e.minute, 'team', e.team_id,
        'name', app.public_name(e.player_id, s.id)) order by e.match_id, e.minute, e.entered_at), '[]')
      from app.match_event e where e.season_id = s.id and e.kind in ('goal', 'card') and e.deleted_at is null
        and not exists (select 1 from app.match m join app.team t on t.id in (m.home_team_id, m.away_team_id)
          where m.id = e.match_id and m.stage <> 'knockout' and t.status = 'withdrawn' and t.results_void)) end);
end $$;

create or replace function app.public_page_link(p_tournament_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('key', k.key, 'enabled', coalesce(k.enabled, false))
  from (select 1) o left join app.public_page_key k on k.tournament_id = p_tournament_id
  where app.is_member(p_tournament_id)
$$;

create or replace function app.set_public_page(command_id uuid, tournament_id uuid, enabled boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'set_public_page', jsonb_build_object('tournament_id', tournament_id));
  r jsonb;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  if enabled is null then
    r := jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Choose on or off.');
  else
    insert into app.public_page_key as k (tournament_id, enabled) values (tournament_id, enabled)
    on conflict on constraint public_page_key_pkey do update set enabled = excluded.enabled where k.enabled is distinct from excluded.enabled;
    -- Logged by hand: a row trigger would copy the key into the Activity log.
    insert into app.activity_log (tournament_id, actor, command_id, table_name, op, reason)
    values (tournament_id, actor, command_id, 'public_page_key', 'update', case when enabled then 'Public page turned on' else 'Public page turned off' end);
    r := jsonb_build_object('ok', true, 'code', null, 'message', case when enabled then 'The public page is on.' else 'The public page is off.' end);
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- A minor's public-name consent for the Team's Season. given_by (the parent or guardian) is required with the consent and kept in name_given_by, apart
-- from the Photo consent's; false clears both. Unversioned: the last answer wins. confirmed: as for edit_player (a started Season).
create or replace function app.set_name_public(
  command_id uuid, team_id uuid, player_id uuid, name_public boolean, given_by text default null, confirmed boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'edit_squad', jsonb_build_object('team_id', team_id, 'confirmed', confirmed));
  r jsonb;
  x app.team;
  cur app.player;
  g text := nullif(regexp_replace(given_by, '^\s+|\s+$', '', 'g'), '');
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  select * into x from app.team t where t.id = team_id;
  select * into cur from app.player p where p.id = player_id
    and exists (select 1 from app.squad_entry e where e.team_id = team_id and e.player_id = p.id) for update;
  if name_public is null then
    r := jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Choose yes or no.');
  elsif cur.id is null then
    r := jsonb_build_object('ok', false, 'code', 'player_missing', 'message', 'That Player is not in this Squad.');
  elsif g is not null and (char_length(g) > 80 or g ~ '[\u0001-\u001f\u007f-\u009f  ]') then
    r := jsonb_build_object('ok', false, 'code', 'given_by_invalid', 'message', 'Name must be 1 to 80 characters.');
  else
    if name_public and g is null then
      r := jsonb_build_object('ok', false, 'code', 'guardian_required', 'message', 'Add the parent or guardian''s name.');
    else
      insert into app.photo_consent as pc (tournament_id, player_id, season_id, consent_given, name_public, name_given_by)
      values (cur.tournament_id, cur.id, x.season_id, false, name_public, case when name_public then g end)
      on conflict on constraint photo_consent_player_season_key do update
        set name_public = excluded.name_public, name_given_by = excluded.name_given_by, recorded_at = now()
        where pc.name_public is distinct from excluded.name_public or pc.name_given_by is distinct from excluded.name_given_by;
      r := jsonb_build_object('ok', true, 'code', null, 'message', 'Saved.');
    end if;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

revoke all on function app.public_name(uuid, uuid), app.public_page(text), app.public_page_link(uuid), app.set_public_page(uuid, uuid, boolean),
  app.set_name_public(uuid, uuid, uuid, boolean, text, boolean) from public, anon, authenticated;
grant execute on function app.public_page(text) to anon, authenticated;
grant execute on function app.public_page_link(uuid), app.set_public_page(uuid, uuid, boolean), app.set_name_public(uuid, uuid, uuid, boolean, text, boolean) to authenticated;
