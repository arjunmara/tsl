-- 0048_overlay_scenes.sql: automatic break and starting-soon screens with a scene override (Story 7.3, FR-40, AD-27).
-- app.live_state gains scene_stamp (the On-air Match's `period:interval` when the override was set, `none` with no On-air Match) and a check on
--   scene_override (score_bug, break, starting_soon, or null = Auto). Command app.set_scene(command_id, season_id, scene) (scene auto, score_bug, break or
--   starting_soon; auto clears it): an Organiser, or the phone scoring the On-air Match; unknown scene: scene_invalid. app.live_scene(season_id) answers
--   'auto' or the override in force for the same callers (null for anyone else). Command app.undo_period(command_id, season_id, match_id, expected_version,
--   resume, at): takes back "Start half-time" (an interval) - the clock leaves the interval, running or paused as `resume` says, the period_end event
--   is deleted and, when the Match is on air, a manual scene is cleared; resuming adds the time since the half-time began to elapsed_ms - for the phone scoring the Match (set_clock cannot leave an interval).
-- app.overlay_refresh as in 0047 (every key and leak rule kept), plus: state.scene is derived here, never on a device: an override counts only while its
--   stamp equals the On-air Match's current period:interval (the next period change is Auto again with no write); Auto: no On-air Match -> starting_soon when a
--   next Fixture exists, else none; an On-air Match at period 0 -> starting_soon with that Match as next_fixture; clock.interval or status finished -> break;
--   else score_bug. state.ads: the Season's Sponsors' ad_paths in Sponsor order (30 Sponsors, 5 each at most). next_fixture gains home_name and away_name;
--   match.clock gains interval.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

alter table app.live_state add column if not exists scene_stamp text;
alter table app.live_state drop constraint if exists live_state_scene_override_check;
alter table app.live_state add constraint live_state_scene_override_check
  check (scene_override is null or scene_override in ('score_bug', 'break', 'starting_soon'));

insert into app.season_action values ('set_scene', 'started'), ('undo_period', 'started') on conflict do nothing;

-- authorize: as in 0035, plus set_scene and undo_period for an approved Scorer phone of the Season (the command checks it scores the Match).
create or replace function app.authorize(p_actor uuid, p_action text, p_target jsonb) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  confirmed timestamptz;
  anonymous boolean;
  t uuid := (p_target ->> 'tournament_id')::uuid;
  s uuid := (p_target ->> 'season_id')::uuid;
  tm uuid := (p_target ->> 'team_id')::uuid;
  ts uuid;
  st text;
  entered timestamptz;
begin
  if p_actor is null then return 'not_signed_in'; end if;
  select u.email_confirmed_at, coalesce(u.is_anonymous, false) into confirmed, anonymous from auth.users u where u.id = p_actor;
  if not found then return 'not_signed_in'; end if;
  if tm is not null then
    select x.season_id, x.status into ts, st from app.team x where x.id = tm;
    if ts is null or ts <> coalesce(s, ts) then return 'not_authorized'; end if;
    s := ts;
  end if;
  if anonymous then
    if p_action in ('redeem_registration_link', 'request_scorer_approval') then return null; end if;
    if p_action = 'discard_command' and t is null and s is null then return null; end if;
    if p_action in ('take_scoring', 'confirm_lineups', 'show_on_stream', 'start_clock', 'pause_clock', 'next_period', 'set_clock', 'end_match',
      'record_goal', 'add_assist', 'edit_event', 'delete_event', 'record_event', 'hand_over_scoring', 'ask_take_over', 'set_scene', 'undo_period') then
      begin
        entered := (nullif(current_setting('request.headers', true), '')::json ->> 'x-entered-at')::timestamptz;
      exception when others then
        entered := null;
      end;
      if s is null or not app.scorer_allows(p_actor, s, least(coalesce(entered, now()), now())) then return 'not_authorized'; end if;
      return app.season_allows(s, p_action);
    end if;
    if p_action <> all (array['edit_team', 'edit_squad', 'submit_team']) or tm is null or not exists (
        select 1 from app.registration_grant g join app.registration_link l on l.id = g.link_id and l.revoked_at is null
        where g.id = p_actor and g.team_id = tm) then
      return 'not_authorized';
    end if;
    if st = 'withdrawn' then return 'team_withdrawn'; end if;
    if st = 'approved' then return 'team_approved'; end if;
    return app.season_allows(s, p_action, tm);
  end if;
  if confirmed is null then return 'email_not_verified'; end if;
  if p_action in ('redeem_registration_link', 'request_scorer_approval') then return 'not_authorized'; end if;
  if p_action = 'create_tournament' then return null; end if;
  if p_action in ('discard_command', 'accept_invite') and t is null and s is null then return null; end if;
  if s is not null then
    select tournament_id into t from app.season where id = s;
  end if;
  if t is null or not exists (select 1 from app.organiser_membership m
                              where m.tournament_id = t and m.user_id = p_actor) then
    return 'not_authorized';
  end if;
  if st = 'withdrawn' and p_action <> 'review_team' then return 'team_withdrawn'; end if;
  if s is not null then return app.season_allows(s, p_action, null, coalesce((p_target ->> 'confirmed')::boolean, false)); end if;
  return null;
end $$;

-- The Match's scene key: its current `period:interval`, or `none` for no Match. A manual scene holds while the key is the one it was set in.
create or replace function app.scene_key(p_match_id uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select coalesce((x.clock ->> 'period')::int, 0)::text || ':' || coalesce(x.clock ->> 'interval', 'false')
    from app.match x where x.id = p_match_id), 'none')
$$;

-- Whether the caller is an Organiser of the Season's Tournament or the phone scoring its On-air Match.
create or replace function app.scene_holder(p_actor uuid, p_season_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select app.is_member(s.tournament_id) or exists (select 1 from app.live_state l join app.match m on m.id = l.on_air_match_id
    where l.tournament_id = s.tournament_id and m.season_id = s.id and m.scoring_device = p_actor)
  from app.season s where s.id = p_season_id
$$;

-- Whether the caller may change the scene: null = yes, else the refusal code.
create or replace function app.scene_denied(p_actor uuid, p_season_id uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  denied text := app.authorize(p_actor, 'set_scene', jsonb_build_object('season_id', p_season_id));
begin
  if denied is not null then return denied; end if;
  return case when coalesce(app.scene_holder(p_actor, p_season_id), false) then null else 'not_scoring_device' end;
end $$;

-- set_scene: the scene override of the Tournament's live state; `auto` clears it. Logged by live_state's change log.
create or replace function app.set_scene(command_id uuid, season_id uuid, scene text)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'set_scene', jsonb_build_object('season_id', season_id));
  r jsonb;
  t uuid;
  ov text := case when scene = 'auto' then null else scene end;
  stamp text;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  if not coalesce(app.scene_holder(actor, season_id), false) then
    r := jsonb_build_object('ok', false, 'code', 'not_scoring_device', 'message', 'Another phone is scoring this match.');
  elsif scene is null or scene not in ('auto', 'score_bug', 'break', 'starting_soon') then
    r := jsonb_build_object('ok', false, 'code', 'scene_invalid', 'message', 'That scene is not available.');
  else
    select s.tournament_id into t from app.season s where s.id = season_id;
    stamp := case when ov is null then null
      else app.scene_key((select l.on_air_match_id from app.live_state l where l.tournament_id = t)) end;
    insert into app.live_state (tournament_id, scene_override, scene_stamp) values (t, ov, stamp)
    on conflict (tournament_id) do update set scene_override = excluded.scene_override, scene_stamp = excluded.scene_stamp,
      updated_at = now(), version = app.live_state.version + 1
    where (app.live_state.scene_override, app.live_state.scene_stamp) is distinct from (excluded.scene_override, excluded.scene_stamp);
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Scene changed.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- live_scene: 'auto', or the override in force (one set in the Match's current period and interval); null for a caller who may not change the scene.
create or replace function app.live_scene(p_season_id uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case when app.scene_denied(auth.uid(), p_season_id) is not null then null
    else coalesce((select l.scene_override from app.live_state l join app.season s on s.tournament_id = l.tournament_id
      where s.id = p_season_id and l.scene_stamp is not distinct from app.scene_key(l.on_air_match_id)), 'auto') end
$$;

-- undo_period: takes back an interval ("Start half-time"). The clock keeps its elapsed time and leaves the interval, running when `resume` is true;
-- the period_end event is deleted (soft), so the Match reads as if the period had not ended.
create or replace function app.undo_period(command_id uuid, season_id uuid, match_id uuid, expected_version int, resume boolean, at timestamptz default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'undo_period', jsonb_build_object('season_id', season_id));
  r jsonb;
  m app.match;
  c jsonb;
  stamp timestamptz;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  select * into m from app.match x where x.id = match_id and x.season_id = season_id for update;
  c := coalesce(m.clock, '{"running": false, "anchor_at": null, "elapsed_ms": 0, "period": 0, "interval": false}');
  if m.id is null then
    r := jsonb_build_object('ok', false, 'code', 'match_missing', 'message', 'That Match no longer exists.');
  elsif m.scoring_device is distinct from actor then
    r := jsonb_build_object('ok', false, 'code', 'not_scoring_device', 'message', 'Another phone is scoring this match.');
  elsif m.status = 'finished' then
    r := jsonb_build_object('ok', false, 'code', 'match_finished', 'message', 'This Match is finished.');
  elsif m.version is distinct from expected_version then
    r := app.conflict(m.tournament_id, 'match', m.id, m.version, jsonb_build_object('clock', c));
  elsif not coalesce((c ->> 'interval')::boolean, false) then
    r := jsonb_build_object('ok', false, 'code', 'clock_invalid', 'message', 'The clock can''t do that now.');
  else
    stamp := greatest(coalesce((c ->> 'anchor_at')::timestamptz, now() - app.grace_window()), least(coalesce(at, now()), now()));
    update app.match x set version = x.version + 1, clock = jsonb_build_object('running', coalesce(resume, false), 'anchor_at', stamp,
      'elapsed_ms', coalesce((c ->> 'elapsed_ms')::bigint, 0)
        + case when coalesce(resume, false) then round(extract(epoch from stamp - coalesce((c ->> 'anchor_at')::timestamptz, stamp)) * 1000)::bigint else 0 end,
      'period', c -> 'period', 'interval', false) where x.id = m.id;
    update app.match_event x set deleted_at = now(), version = x.version + 1
    where x.id = (select e.id from app.match_event e where e.match_id = m.id and e.kind = 'period_end' and e.period = (c ->> 'period')::int
      and e.deleted_at is null order by e.entered_at desc, e.created_at desc limit 1);
    -- A manual scene set in this period and interval must not come back with it.
    update app.live_state x set scene_override = null, scene_stamp = null, version = x.version + 1
    where x.tournament_id = m.tournament_id and x.on_air_match_id = m.id and x.scene_override is not null;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Clock updated.', 'version', m.version + 1);
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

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
  ru record;
  pe app.match_event;
  pp jsonb := null;
  sp jsonb;
  ads jsonb;
  scene text;
  first0 boolean := false;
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
    c := coalesce(m.clock, '{"running": false, "anchor_at": null, "elapsed_ms": 0, "period": 0, "interval": false}');
    per := coalesce((c ->> 'period')::int, 0);
    select x.home_team_id as h, x.away_team_id as a into r from app.match_resolve(sid) x where x.match_id = m.id;
    if m.id is not null and r.h is not null and r.a is not null then
      select * into hc from app.team t where t.id = r.h;
      select * into ac from app.team t where t.id = r.a;
      select * into sc from app.match_score(m.id);
      select x.periods, x.foul_warning, x.timeouts_per_period, x.power_play_minutes into ru from app.season x where x.id = sid;
      if ru.power_play_minutes is not null then
        select * into pe from app.match_event e
        where e.match_id = m.id and e.kind = 'card' and e.card = 'red' and e.deleted_at is null and e.team_id in (hc.id, ac.id)
        order by e.period desc, e.entered_at desc limit 1;
        if pe.clock_ms is not null and not exists (select 1 from app.match_event g
            where g.match_id = m.id and g.kind = 'goal' and g.deleted_at is null and g.team_id = case when pe.team_id = hc.id then ac.id else hc.id end
              and (g.period > pe.period or (g.period = pe.period and (g.clock_ms is null or g.clock_ms >= pe.clock_ms)))) then
          pp := jsonb_build_object('short', case when pe.team_id = hc.id then 'home' else 'away' end, 'period', pe.period,
            'start_ms', pe.clock_ms, 'end_ms', pe.clock_ms + ru.power_play_minutes * 60000);
        end if;
      end if;
      mt := jsonb_build_object(
        'id', m.id,
        'status', m.status,
        'periods', ru.periods,
        'rules', jsonb_build_object('foul_warning', ru.foul_warning, 'timeouts_per_period', ru.timeouts_per_period, 'power_play_minutes', ru.power_play_minutes),
        'home', jsonb_build_object('code', hc.code, 'kit', coalesce(
          (select l.kit_colour from app.match_lineup l where l.match_id = m.id and l.team_id = hc.id), hc.kit_colour)),
        'away', jsonb_build_object('code', ac.code, 'kit', coalesce(
          (select l.kit_colour from app.match_lineup l where l.match_id = m.id and l.team_id = ac.id), ac.kit_colour)),
        'score', jsonb_build_object('home', sc.hg, 'away', sc.ag),
        'clock', jsonb_build_object('running', coalesce((c ->> 'running')::boolean, false), 'anchor_at', c -> 'anchor_at',
          'elapsed_ms', coalesce((c ->> 'elapsed_ms')::int, 0), 'period', per,
          'interval', coalesce((c ->> 'interval')::boolean, false)),
        'period', per,
        'fouls', jsonb_build_object(
          'home', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'foul' and e.deleted_at is null and e.period = per and e.team_id = hc.id),
          'away', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'foul' and e.deleted_at is null and e.period = per and e.team_id = ac.id)),
        'timeouts', jsonb_build_object(
          'home', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'timeout' and e.deleted_at is null and e.period = per and e.team_id = hc.id),
          'away', (select count(*) from app.match_event e where e.match_id = m.id and e.kind = 'timeout' and e.deleted_at is null and e.period = per and e.team_id = ac.id)));
    end if;
    -- The next unplayed Match of the Season: Team codes, or the label ("A1") while a side is unknown.
    -- An On-air Match that has not kicked off is the one to announce.
    first0 := mt is not null and per = 0;
    select jsonb_build_object('home', coalesce(th.code, x.home_src), 'away', coalesce(ta.code, x.away_src),
      'home_name', coalesce(th.name, x.home_src), 'away_name', coalesce(ta.name, x.away_src), 'kickoff_at', mm.kick_off) into nf
    from app.match mm join app.match_resolve(sid) x on x.match_id = mm.id
    left join app.team th on th.id = x.home_team_id left join app.team ta on ta.id = x.away_team_id
    where mm.season_id = sid and case when first0 then mm.id = m.id else mm.status = 'scheduled' end
    order by mm.kick_off nulls last, mm.ord limit 1;
    -- The Sponsors' ad images in Sponsor order (at most 30 Sponsors, 5 each).
    select coalesce(jsonb_agg(a.p order by a.sort, a.created_at, a.id, a.n), '[]'::jsonb) into ads
    from (select s.sort, s.created_at, s.id, u.p, u.n
      from (select * from app.sponsor y where y.season_id = sid order by y.sort, y.created_at, y.id limit 30) s
      cross join lateral unnest(s.ad_paths) with ordinality u(p, n)) a;
    -- The scene: the Match's clock decides; a manual choice holds only while the period and interval are those it was set in.
    scene := case when mt is null then case when nf is not null then 'starting_soon' else 'none' end
      when per = 0 then 'starting_soon'
      when coalesce((c ->> 'interval')::boolean, false) or m.status = 'finished' then 'break'
      else 'score_bug' end;
    if ls.scene_override is not null and ls.scene_stamp is not distinct from app.scene_key(m.id) then
      scene := ls.scene_override;
    end if;
    select jsonb_build_object('name', s.caption, 'logo_path', s.logo_path) into sp from app.sponsor s where s.id = ls.popup_sponsor_id;
    st := jsonb_build_object(
      'match', mt,
      'power_play', pp,
      'scene', scene,
      'ads', ads,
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


revoke all on function app.scene_key(uuid), app.scene_holder(uuid, uuid), app.scene_denied(uuid, uuid), app.overlay_refresh(uuid), app.set_scene(uuid, uuid, text),
  app.live_scene(uuid), app.undo_period(uuid, uuid, uuid, int, boolean, timestamptz) from public, anon, authenticated;
grant execute on function app.set_scene(uuid, uuid, text), app.live_scene(uuid), app.undo_period(uuid, uuid, uuid, int, boolean, timestamptz) to authenticated;

-- Existing rows take the new shape at once.
select app.overlay_refresh(t.id) from app.tournament t;
