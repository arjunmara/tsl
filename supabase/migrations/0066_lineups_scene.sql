-- 0066_lineups_scene.sql (LINEUP-2): a manual scene `lineups`. While it is the scene, the overlay state carries both Teams' confirmed line-ups
-- (code, name, kit, starters and bench as shirt number + Player name only; never a photo, date of birth or Eligibility). Without both
-- line-ups the scene falls back to the automatic one and `lineups` is null. Safe to run twice.

alter table app.live_state drop constraint if exists live_state_scene_override_check;
alter table app.live_state add constraint live_state_scene_override_check
  check (scene_override is null or scene_override in ('score_bug', 'break', 'starting_soon', 'lineups'));

-- set_scene: as in 0048, plus lineups. The scene override of the Tournament's live state; `auto` clears it. Logged by live_state's change log.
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
  elsif scene is null or scene not in ('auto', 'score_bug', 'break', 'starting_soon', 'lineups') then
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

-- overlay_refresh: as in 0060, plus lineups (both Teams' confirmed line-ups as shirt number and name only) while the scene is lineups.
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
  auto0 text;
  lu jsonb;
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
          'interval', coalesce((c ->> 'interval')::boolean, false),
          'limit_ms', c -> 'limit_ms', 'added', coalesce((c ->> 'added')::boolean, false)),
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
    auto0 := scene;
    if ls.scene_override is not null and ls.scene_stamp is not distinct from app.scene_key(m.id) then
      scene := ls.scene_override;
    end if;
    -- The line-ups scene needs both confirmed line-ups; only then do they enter the state (number and name, nothing else); otherwise the automatic scene.
    if scene = 'lineups' then
      select case when count(*) = 2 then jsonb_object_agg(x.side, x.j) end into lu from (
        select case when t.id = hc.id then 'home' else 'away' end as side,
          jsonb_build_object('code', t.code, 'name', t.name, 'kit', l.kit_colour,
            'starters', coalesce((select jsonb_agg(jsonb_build_object('number', e.shirt_number, 'name', p.name) order by e.shirt_number nulls last, p.name)
              from unnest(l.starters) u(pid) join app.player p on p.id = u.pid left join app.squad_entry e on e.player_id = p.id and e.team_id = t.id), '[]'::jsonb),
            'bench', coalesce((select jsonb_agg(jsonb_build_object('number', e.shirt_number, 'name', p.name) order by e.shirt_number nulls last, p.name)
              from unnest(l.bench) u(pid) join app.player p on p.id = u.pid left join app.squad_entry e on e.player_id = p.id and e.team_id = t.id), '[]'::jsonb)) as j
        from app.match_lineup l join app.team t on t.id = l.team_id
        where l.match_id = m.id and l.team_id in (hc.id, ac.id)) x;
      if lu is null then scene := auto0; end if;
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
      'lineups', lu,
      'ads', ads,
      'next_fixture', nf,
      'layout', (select y.layout from app.overlay_layout y where y.tournament_id = p_tournament_id),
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


-- Squad and Player changes show on a line-up scene.
create or replace trigger overlay_refresh after insert or update or delete on app.squad_entry for each row execute function app.overlay_after();
create or replace trigger overlay_refresh after update of name on app.player for each row execute function app.overlay_after();

-- Existing rows take the new shape at once.
select app.overlay_refresh(t.id) from app.tournament t;
