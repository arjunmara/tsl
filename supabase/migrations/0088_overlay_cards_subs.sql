-- 0088_overlay_cards_subs.sql: cards and substitutions on the stream.
-- app.overlay_refresh as in 0087 (every key and leak rule kept), plus match.moments: the last eight cards and substitutions with the Players' names and numbers
--   only. One sent over a minute late (offline) is left out, as it is no longer news. A deleted one goes at once.
-- The founder applies this in the Supabase SQL Editor as `postgres`, after 0087. Safe to run twice.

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
      select x.periods, x.foul_warning, x.timeouts_per_period, x.power_play_minutes into ru from app.match_rules(m) x;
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
        'home', jsonb_build_object('code', hc.code, 'name', hc.name, 'logo_path', hc.logo_path, 'kit', coalesce(
          (select l.kit_colour from app.match_lineup l where l.match_id = m.id and l.team_id = hc.id), hc.kit_colour)),
        'away', jsonb_build_object('code', ac.code, 'name', ac.name, 'logo_path', ac.logo_path, 'kit', coalesce(
          (select l.kit_colour from app.match_lineup l where l.match_id = m.id and l.team_id = ac.id), ac.kit_colour)),
        'score', jsonb_build_object('home', sc.hg, 'away', sc.ag),
        'pens', case when m.home_pens is not null and m.away_pens is not null then jsonb_build_object('home', m.home_pens, 'away', m.away_pens) end,
        'label', coalesce(m.round, m.label),
        -- `at` is when the server heard of the goal, or null when it was sent late (offline): a late goal joins the list but is not announced.
        'goals', (select coalesce(jsonb_agg(jsonb_build_object('side', case when e.team_id = hc.id then 'home' else 'away' end, 'name', p.name,
            'number', q.shirt_number, 'minute', e.minute, 'own_goal', e.own_goal,
            'at', case when e.created_at - e.entered_at < interval '1 minute' then e.created_at end) order by e.period, e.minute, e.entered_at, e.id), '[]'::jsonb)
          from app.match_event e left join app.player p on p.id = e.player_id left join app.squad_entry q on q.player_id = e.player_id and q.team_id = e.team_id
          where e.match_id = m.id and e.kind = 'goal' and e.deleted_at is null and e.team_id in (hc.id, ac.id)),
        -- The last eight cards and substitutions that arrived in time; the page announces each for 10 seconds from `at`. A red after two yellows is a second yellow.
        'moments', (select coalesce(jsonb_agg(x.j order by x.created_at, x.id), '[]'::jsonb) from (
          select e.created_at, e.id, jsonb_build_object('kind', e.kind, 'side', case when e.team_id = hc.id then 'home' else 'away' end, 'minute', e.minute,
            'name', p.name, 'number', q.shirt_number, 'on_name', pn.name, 'on_number', qn.shirt_number, 'at', e.created_at,
            'card', case when e.card = 'red' and (select count(*) from app.match_event y where y.match_id = m.id and y.kind = 'card' and y.card = 'yellow'
              and y.player_id = e.player_id and y.deleted_at is null) >= 2 then 'second_yellow' else e.card end) as j
          from app.match_event e left join app.player p on p.id = e.player_id left join app.squad_entry q on q.player_id = e.player_id and q.team_id = e.team_id
            left join app.player pn on pn.id = e.player_on_id left join app.squad_entry qn on qn.player_id = e.player_on_id and qn.team_id = e.team_id
          where e.match_id = m.id and e.kind in ('card', 'sub') and e.deleted_at is null and e.team_id in (hc.id, ac.id)
            and e.created_at - e.entered_at < interval '1 minute'
          order by e.created_at desc, e.id desc limit 8) x),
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
      'home_name', coalesce(th.name, x.home_src), 'away_name', coalesce(ta.name, x.away_src), 'kickoff_at', mm.kick_off,
      'home_kit', th.kit_colour, 'away_kit', ta.kit_colour, 'home_logo', th.logo_path, 'away_logo', ta.logo_path,
      'label', coalesce(mm.round, mm.label), 'venue', (select s.venue from app.season s where s.id = sid)) into nf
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
          jsonb_build_object('code', t.code, 'name', t.name, 'kit', l.kit_colour, 'logo_path', t.logo_path, 'formation', l.formation,
            -- With a formation the starters fill its rows: by the first position they are registered in (none: No. 1 in goal, the rest in midfield), then by number.
            'starters', coalesce((select jsonb_agg(jsonb_build_object('number', e.shirt_number, 'name', p.name) order by
                case when l.formation is null then 0 when 'GK' = any (e.positions) then 0 when 'DF' = any (e.positions) then 1 when 'MF' = any (e.positions) then 2
                  when 'FW' = any (e.positions) then 3 when e.shirt_number = 1 then 0 else 2 end, e.shirt_number nulls last, p.name)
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
      perform realtime.send(st, 'state', 'overlay:' || o.key, true);
    exception when others then
      null;
    end;
  end if;
end $$;

select app.overlay_refresh(t.id) from app.tournament t;
