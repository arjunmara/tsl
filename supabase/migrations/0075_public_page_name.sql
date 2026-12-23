-- 0075_public_page_name.sql: a readable name for the public page link (FT-8): /f/tamghas-super-league beside /f/<key>.
-- app.public_page_key.name: optional, unique across Tournaments: 3 to 40 characters, lowercase letters, digits and single hyphens inside, never 12 hex
--   characters (a key's shape). app.set_public_page_name(command_id, tournament_id, name): Organisers of the Tournament only; null clears it and frees the
--   name; refuses name_invalid, name_reserved and name_taken. Logged by hand, without the name's owner key.
-- app.public_page(p_key) and app.public_live(p_key) take a key or a name. public_page now returns `key` too: the live channel stays 'public:<key>' and a
--   client that opened the page by name needs it to subscribe (holding the name already gives the page, so the key adds no access).
-- app.public_page_link returns the name too. Posters keep the key link, which always works.
-- The founder applies this in the Supabase SQL Editor as `postgres` after 0074: test first, then live. Safe to run twice.

alter table app.public_page_key add column if not exists name text unique;
alter table app.public_page_key drop constraint if exists public_page_key_name_check;
alter table app.public_page_key add constraint public_page_key_name_check
  check (name ~ '^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$' and name !~ '--' and name !~ '^[0-9a-f]{12}$');

create or replace function app.public_page(p_key text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  k app.public_page_key;
  s app.season;
  tn text;
begin
  select * into k from app.public_page_key x where (x.key = p_key or x.name = lower(p_key)) and x.enabled;
  if not found then return null; end if;
  select t.name into tn from app.tournament t where t.id = k.tournament_id;
  select * into s from app.season x where x.tournament_id = k.tournament_id and x.status <> 'setup' order by x.number desc limit 1;
  if not found then return jsonb_build_object('key', k.key, 'tournament', tn, 'season', null); end if;
  return jsonb_build_object(
    'key', k.key,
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

create or replace function app.public_live(p_key text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select app.public_live_state(k.tournament_id) from app.public_page_key k where (k.key = p_key or k.name = lower(p_key)) and k.enabled
$$;

create or replace function app.public_page_link(p_tournament_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('key', k.key, 'enabled', coalesce(k.enabled, false), 'name', k.name)
  from (select 1) o left join app.public_page_key k on k.tournament_id = p_tournament_id
  where app.is_member(p_tournament_id)
$$;

create or replace function app.set_public_page_name(command_id uuid, tournament_id uuid, name text)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'set_public_page_name', jsonb_build_object('tournament_id', tournament_id));
  r jsonb;
  n text := nullif(btrim(name), '');
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  if n is not null and (n !~ '^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$' or n ~ '--' or n ~ '^[0-9a-f]{12}$') then
    r := jsonb_build_object('ok', false, 'code', 'name_invalid', 'message', 'Use 3 to 40 letters, numbers and hyphens.');
  elsif n = any (array['admin', 'api', 'app', 'f', 'help', 'login', 'new', 'overlay', 'register', 'score', 'settings', 'sign-in', 'sign-up', 'support', 'tsl', 'www', 'test']) then
    r := jsonb_build_object('ok', false, 'code', 'name_reserved', 'message', 'That name is kept. Choose another.');
  elsif n is not null and exists (select 1 from app.public_page_key k where k.name = n and k.tournament_id <> tournament_id) then
    r := jsonb_build_object('ok', false, 'code', 'name_taken', 'message', 'Another tournament uses that name.');
  else
    begin
      insert into app.public_page_key as k (tournament_id, name) values (tournament_id, n)
      on conflict on constraint public_page_key_pkey do update set name = excluded.name where k.name is distinct from excluded.name;
      -- Logged by hand, as set_public_page.
      insert into app.activity_log (tournament_id, actor, command_id, table_name, op, reason)
      values (tournament_id, actor, command_id, 'public_page_key', 'update', case when n is null then 'Public page link name removed' else 'Public page link name set' end);
      r := jsonb_build_object('ok', true, 'code', null, 'message', case when n is null then 'The link name is removed.' else 'The link name is saved.' end);
    exception when unique_violation then
      r := jsonb_build_object('ok', false, 'code', 'name_taken', 'message', 'Another tournament uses that name.');
    end;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

revoke all on function app.public_page(text), app.public_live(text), app.public_page_link(uuid), app.set_public_page_name(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function app.public_page(text), app.public_live(text) to anon, authenticated;
grant execute on function app.public_page_link(uuid), app.set_public_page_name(uuid, uuid, text) to authenticated;
