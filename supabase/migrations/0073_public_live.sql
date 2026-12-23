-- 0073_public_live.sql: live Match tracking on the public page (FT-6b).
-- app.public_live_state(tournament): the public-safe state of the Season's live Matches (the latest Season not in setup): sides, score, shootout,
--   period and the clock exactly as the Overlay carries it (running, anchor_at, elapsed_ms, period, interval, limit_ms, added: readers add the time since
--   the anchor), and goals and cards by minute with names from app.public_name (a minor without consent is "#shirt CODE"). No Paid gate: the page is free.
-- app.public_live_refresh(tournament): when the page is enabled and the state changed, stores it in app.public_page_key.live and broadcasts it on the public
--   channel 'public:<key>'. Nothing is stored or sent while the page is off. A failing broadcast never blocks the change that caused it.
--   Small triggers call it in the same transaction as any change that shows: a Match, its events, a Player's consents, and turning the page on.
-- The channel is PRIVATE: realtime.messages lets anon and authenticated receive (select) topics 'public:%' only and has no insert policy for them, so a fan
--   cannot broadcast a fake score on it; only these functions (security definer) send. The page subscribes with config.private = true.
-- A failure anywhere in the refresh is caught (warning) so it can never roll back the scoring write that fired it.
-- app.public_live(key): anon read of the same state (the page's first read and its fallback poll); null for a wrong key or a page that is off.
-- The founder applies this in the Supabase SQL Editor as `postgres` after 0072: test first, then live. Safe to run twice.

alter table app.public_page_key add column if not exists live jsonb not null default '{}';

create or replace function app.public_live_state(p_tournament_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  with s as (select x.id from app.season x
    where x.tournament_id = p_tournament_id and x.status <> 'setup' and x.fixtures_published_at is not null order by x.number desc limit 1)
  select jsonb_build_object('matches', coalesce(jsonb_agg(jsonb_build_object(
    'id', m.id, 'home', r.home_team_id, 'away', r.away_team_id, 'status', m.status, 'hg', sc.hg, 'ag', sc.ag,
    'home_pens', m.home_pens, 'away_pens', m.away_pens,
    'clock', jsonb_build_object('running', coalesce((c.j ->> 'running')::boolean, false), 'anchor_at', c.j -> 'anchor_at',
      'elapsed_ms', coalesce((c.j ->> 'elapsed_ms')::int, 0), 'period', coalesce((c.j ->> 'period')::int, 0),
      'interval', coalesce((c.j ->> 'interval')::boolean, false), 'limit_ms', c.j -> 'limit_ms', 'added', coalesce((c.j ->> 'added')::boolean, false)),
    'events', (select coalesce(jsonb_agg(jsonb_build_object('kind', e.kind, 'card', e.card, 'own_goal', e.own_goal, 'minute', e.minute, 'team', e.team_id,
        'name', app.public_name(e.player_id, s.id)) order by e.minute, e.entered_at), '[]')
      from app.match_event e where e.match_id = m.id and e.kind in ('goal', 'card') and e.deleted_at is null)) order by m.ord), '[]'))
  from s
  join app.match m on m.season_id = s.id and m.status = 'live'
  join app.match_resolve(s.id) r on r.match_id = m.id
  cross join lateral app.match_score(m.id) sc
  cross join lateral (select coalesce(m.clock, '{}'::jsonb) as j) c
$$;

create or replace function app.public_live_refresh(p_tournament_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  k app.public_page_key;
  st jsonb;
begin
  -- The row lock serialises this Tournament's refreshes for the rest of the writing transaction (a scoring write commits in milliseconds), so two
  -- near-simultaneous events cannot store and broadcast an older state after a newer one. Only a page that is on takes it; other Tournaments never wait.
  select * into k from app.public_page_key x where x.tournament_id = p_tournament_id and x.enabled for update;
  if not found then return; end if;
  st := app.public_live_state(p_tournament_id);
  if st is distinct from k.live then
    update app.public_page_key x set live = st where x.tournament_id = p_tournament_id;
    perform realtime.send(st, 'state', 'public:' || k.key, true);
  end if;
exception when others then
  raise warning 'public_live_refresh failed: %', sqlerrm;
end $$;

create or replace function app.public_live_after() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform app.public_live_refresh((to_jsonb(coalesce(new, old)) ->> 'tournament_id')::uuid);
  return null;
end $$;
create or replace trigger public_live after insert or update or delete on app.match for each row execute function app.public_live_after();
create or replace trigger public_live after insert or update or delete on app.match_event for each row execute function app.public_live_after();
create or replace trigger public_live after insert or update or delete on app.photo_consent for each row execute function app.public_live_after();
create or replace trigger public_live after insert or update of enabled on app.public_page_key for each row execute function app.public_live_after();

create or replace function app.public_live(p_key text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select app.public_live_state(k.tournament_id) from app.public_page_key k where k.key = p_key and k.enabled
$$;

revoke all on function app.public_live_state(uuid), app.public_live_refresh(uuid), app.public_live_after(), app.public_live(text) from public, anon, authenticated;
grant execute on function app.public_live(text) to anon, authenticated;

-- Receive only: no insert policy, so no client can send on 'public:%'.
drop policy if exists public_page_receive on realtime.messages;
create policy public_page_receive on realtime.messages for select to anon, authenticated
  using (realtime.topic() like 'public:%' and realtime.messages.extension = 'broadcast');

-- Pages already on get their state now.
select app.public_live_refresh(k.tournament_id) from app.public_page_key k where k.enabled;
