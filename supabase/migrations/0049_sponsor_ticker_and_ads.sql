-- 0049_sponsor_ticker_and_ads.sql: sponsor ticker and ad pop-up (Story 7.4, FR-40).
-- app.live_state gains popup_until. Command app.show_ad(command_id, season_id, sponsor_id, seconds default 10): an Organiser, or the phone scoring the
--   On-air Match (as set_scene); seconds 1 to 60 else ad_invalid; the Sponsor must belong to that Season else not_found; sets popup_sponsor_id and
--   popup_until = now() + seconds, replacing any current pop-up; logged by live_state's change log. app.stream_sponsors(season_id) lists the Season's
--   Sponsors (id, caption, logo_path, in order) for the console's stream menu, for the same callers (empty for anyone else).
-- app.overlay_refresh as in 0048 (every key and leak rule kept), plus state.sponsors = the Season's Sponsors [{caption, logo_path}] in order ([] when none)
--   and state.sponsor = {caption, logo_path, ad_path, until} while popup_until is set, else null. No server timer: the Overlay hides it after `until`.
-- app.authorize is as in 0048, plus show_ad for an approved Scorer phone of the Season.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

alter table app.live_state add column if not exists popup_until timestamptz;

insert into app.season_action values ('show_ad', 'started') on conflict do nothing;

-- authorize: as in 0048, plus show_ad.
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
      'record_goal', 'add_assist', 'edit_event', 'delete_event', 'record_event', 'hand_over_scoring', 'ask_take_over', 'set_scene', 'undo_period', 'show_ad') then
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


-- show_ad: pops a Sponsor's ad up on the Overlay for `seconds`; a new call replaces the current one. Logged by live_state's change log.
create or replace function app.show_ad(command_id uuid, season_id uuid, sponsor_id uuid, seconds int default 10)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'show_ad', jsonb_build_object('season_id', season_id));
  r jsonb;
  t uuid;
  entered timestamptz;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  -- A command queued offline counts from when it was entered (x-entered-at, capped at now), so a late replay is already expired.
  begin
    entered := (nullif(current_setting('request.headers', true), '')::json ->> 'x-entered-at')::timestamptz;
  exception when others then
    entered := null;
  end;
  if not coalesce(app.scene_holder(actor, season_id), false) then
    r := jsonb_build_object('ok', false, 'code', 'not_scoring_device', 'message', 'Another phone is scoring this match.');
  elsif seconds is null or seconds < 1 or seconds > 60 then
    r := jsonb_build_object('ok', false, 'code', 'ad_invalid', 'message', 'Show an ad for 1 to 60 seconds.');
  elsif not exists (select 1 from app.sponsor x where x.id = sponsor_id and x.season_id = season_id) then
    r := jsonb_build_object('ok', false, 'code', 'sponsor_not_found', 'message', 'That Sponsor is not in this Season.');
  else
    select s.tournament_id into t from app.season s where s.id = season_id;
    insert into app.live_state (tournament_id, popup_sponsor_id, popup_until) values (t, sponsor_id, least(coalesce(entered, now()), now()) + make_interval(secs => seconds))
    on conflict (tournament_id) do update set popup_sponsor_id = excluded.popup_sponsor_id, popup_until = excluded.popup_until,
      updated_at = now(), version = app.live_state.version + 1;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Ad shown.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- stream_sponsors: the Season's Sponsors in order, for a caller who may change the scene; empty for anyone else.
create or replace function app.stream_sponsors(p_season_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when app.scene_denied(auth.uid(), p_season_id) is not null then '[]'::jsonb
    else coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'caption', x.caption, 'logo_path', x.logo_path) order by x.sort, x.created_at, x.id)
      from app.sponsor x where x.season_id = p_season_id), '[]'::jsonb) end
$$;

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
  sps jsonb;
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
    -- The Season's Sponsors in order (the ticker), and the Sponsor pop-up while popup_until is set; the Overlay hides it once server time passes `until`.
    select coalesce(jsonb_agg(jsonb_build_object('caption', y.caption, 'logo_path', y.logo_path) order by y.sort, y.created_at, y.id), '[]'::jsonb) into sps
    from (select * from app.sponsor z where z.season_id = sid order by z.sort, z.created_at, z.id limit 30) y;
    select jsonb_build_object('caption', s.caption, 'logo_path', s.logo_path, 'ad_path', s.ad_paths[1], 'until', ls.popup_until) into sp
    from app.sponsor s where s.id = ls.popup_sponsor_id and ls.popup_until is not null and s.season_id = sid;
    st := jsonb_build_object(
      'match', mt,
      'power_play', pp,
      'scene', scene,
      'ads', ads,
      'next_fixture', nf,
      'layout', null,
      'branding', (select jsonb_build_object('primary', t.brand_primary, 'secondary', t.brand_secondary, 'logo_path', t.logo_path, 'template', t.template)
        from app.tournament t where t.id = p_tournament_id),
      'sponsors', sps,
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


revoke all on function app.overlay_refresh(uuid), app.show_ad(uuid, uuid, uuid, int), app.stream_sponsors(uuid) from public, anon, authenticated;
grant execute on function app.show_ad(uuid, uuid, uuid, int), app.stream_sponsors(uuid) to authenticated;

-- Existing rows take the new shape at once.
select app.overlay_refresh(t.id) from app.tournament t;
