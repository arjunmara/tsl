-- 0087_overlay_designs.sql: Overlay designs, a Team's formation, and goals on the stream.
-- app.overlay_layout.layout may carry "design": broadcast, light, teams (Team colours) or glass. No key is the simple look streams had before, so nothing changes until
--   an Organiser chooses one. It is saved by save_layout, with its version check, log and broadcast.
-- app.match_lineup.formation ("4-3-3", null when none): an optional "formation" on each side of confirm_lineups; its rows must add up to the starters less the goalkeeper
--   (else lineup_invalid). An older app that sends none still works. console_match returns it on lineup and last_lineup.
-- app.overlay_refresh as in 0081 (every key and leak rule kept), plus match.home/away name and logo_path, match.pens, match.label, match.goals (side, scorer's name and
--   number, minute, own goal, at), formation and logo_path on lineups, and the Teams' kits, logos, label and venue on next_fixture.
-- The founder applies this in the Supabase SQL Editor as `postgres`, before the app change goes out. Safe to run twice.

alter table app.match_lineup add column if not exists formation text;

create or replace function app.layout_valid(l jsonb) returns boolean
language plpgsql immutable security definer set search_path = '' as $$
declare
  k text;
  v jsonb;
  n text;
begin
  if jsonb_typeof(l) is distinct from 'object' or (select array_agg(x order by x) from jsonb_object_keys(l) x where x <> 'design') is distinct from array['layers'] then return false; end if;
  if l ? 'design' and (jsonb_typeof(l -> 'design') <> 'string' or l ->> 'design' not in ('broadcast', 'light', 'teams', 'glass')) then return false; end if;
  if jsonb_typeof(l -> 'layers') is distinct from 'object'
    or (select array_agg(x order by x) from jsonb_object_keys(l -> 'layers') x) is distinct from array['break', 'popup', 'score_bug', 'starting_soon', 'ticker'] then
    return false;
  end if;
  for k, v in select * from jsonb_each(l -> 'layers') loop
    if jsonb_typeof(v) is distinct from 'object' or (select array_agg(x order by x) from jsonb_object_keys(v) x) is distinct from array['visible', 'w', 'x', 'y'] then
      return false;
    end if;
    if jsonb_typeof(v -> 'visible') is distinct from 'boolean' then return false; end if;
    foreach n in array array['x', 'y', 'w'] loop
      if jsonb_typeof(v -> n) is distinct from 'number' then return false; end if;
      if (v ->> n)::numeric < (case when n = 'w' then 5 else 0 end) or (v ->> n)::numeric > 100 then return false; end if;
    end loop;
    if (v ->> 'x')::numeric + (v ->> 'w')::numeric > 100 then return false; end if;
  end loop;
  return true;
end $$;

create or replace function app.confirm_lineups(command_id uuid, season_id uuid, match_id uuid, home jsonb, away jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'confirm_lineups', jsonb_build_object('season_id', season_id));
  r jsonb;
  m app.match;
  sn app.season;
  sides record;
  j jsonb;
  tid uuid; st uuid[]; bn uuid[]; kit text; fm text; every uuid[];
  want int; most int;
  bad text;
  ids uuid[] := '{}';
  i int;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into m from app.match x where x.id = match_id and x.season_id = season_id for update;
  select * into sn from app.season x where x.id = season_id;
  select x.home_team_id as h, x.away_team_id as a into sides from app.match_resolve(season_id) x where x.match_id = match_id;
  want := coalesce(sn.starters, 5);
  most := coalesce(sn.max_bench, 9);
  if not found then
    r := jsonb_build_object('ok', false, 'code', 'match_missing', 'message', 'That Match no longer exists.');
  elsif m.scoring_device is distinct from actor then
    r := jsonb_build_object('ok', false, 'code', 'not_scoring_device', 'message', 'Another phone is scoring this match.');
  elsif m.status <> 'scheduled' then
    r := jsonb_build_object('ok', false, 'code', 'match_started', 'message', 'The Match has kicked off, so the line-ups are fixed.');
  else
    begin
      for i in 1..2 loop
        j := case i when 1 then home else away end;
        tid := (j ->> 'team_id')::uuid;
        kit := j ->> 'kit_colour';
        fm := j ->> 'formation';
        st := array(select e::uuid from jsonb_array_elements_text(j -> 'starters') e);
        bn := array(select e::uuid from jsonb_array_elements_text(j -> 'bench') e);
        every := st || bn;
        if tid is null or kit is null or sides.h is null or sides.a is null or tid = any (ids) or tid <> all (array[sides.h, sides.a]) or kit !~ '^#[0-9a-f]{6}$' then
          bad := 'The line-ups must name this Match''s two Teams, each with a kit colour.';
        elsif cardinality(st) <> want then
          bad := format('Line-up needs %s %s. You''ve picked %s.', want, case when want = 1 then 'starter' else 'starters' end, cardinality(st));
        elsif cardinality(bn) > most then
          bad := format('Bench can hold up to %s. You''ve picked %s.', most, cardinality(bn));
        elsif (select count(distinct p) from unnest(every) p) <> cardinality(every)
          or (select count(*) from app.squad_entry e where e.team_id = tid and e.player_id = any (every)) <> cardinality(every) then
          bad := 'Pick each Player once, from the Team''s Squad.';
        elsif fm is not null and (fm !~ '^[1-9](-[1-9]){0,4}$' or (select sum(x::int) from unnest(string_to_array(fm, '-')) x) <> want - 1) then
          bad := 'That formation does not fit the number of starters.';
        end if;
        exit when bad is not null;
        ids := ids || tid;
      end loop;
    exception when others then
      bad := 'The line-ups are not valid.';
    end;
    if bad is not null then
      r := jsonb_build_object('ok', false, 'code', 'lineup_invalid', 'message', bad);
    else
      for i in 1..2 loop
        j := case i when 1 then home else away end;
        insert into app.match_lineup (tournament_id, season_id, match_id, team_id, side, starters, bench, kit_colour, formation)
        values (m.tournament_id, season_id, match_id, (j ->> 'team_id')::uuid, case i when 1 then 'home' else 'away' end,
          array(select e::uuid from jsonb_array_elements_text(j -> 'starters') e),
          array(select e::uuid from jsonb_array_elements_text(j -> 'bench') e), j ->> 'kit_colour', j ->> 'formation')
        on conflict on constraint match_lineup_team_key do update set side = excluded.side, starters = excluded.starters, bench = excluded.bench,
          kit_colour = excluded.kit_colour, formation = excluded.formation, confirmed_at = now(), version = app.match_lineup.version + 1;
      end loop;
      r := jsonb_build_object('ok', true, 'code', null, 'message', 'Line-ups confirmed.');
    end if;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

create or replace function app.console_match(p_match_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  m app.match;
  sn app.season;
  r record;
  res jsonb;
  swap boolean;
begin
  select * into m from app.match x where x.id = p_match_id;
  if not found or not app.console_reads(m.tournament_id, m.season_id) then return null; end if;
  sn := app.match_rules(m);
  select x.home_team_id as h, x.away_team_id as a into r from app.match_resolve(m.season_id) x where x.match_id = m.id;
  -- The lineup may swap home and away: the console shows the score and the dividers in that order.
  swap := exists (select 1 from app.match_lineup l where l.match_id = m.id and l.side = 'home' and l.team_id = r.a);
  select jsonb_build_object(
    'match', jsonb_build_object('id', m.id, 'season_id', m.season_id, 'tournament_id', m.tournament_id, 'stage', m.stage, 'round', m.round,
      'label', m.label, 'kick_off', m.kick_off, 'status', m.status, 'season_status', sn.status, 'version', m.version,
      'home_team_id', r.h, 'away_team_id', r.a,
      'home_pens', case when swap then m.away_pens else m.home_pens end, 'away_pens', case when swap then m.home_pens else m.away_pens end,
      'mom_player_id', m.mom_player_id, 'fair_player_id', m.fair_player_id,
      'walkover', m.walkover),
    'rules', jsonb_build_object('starters', coalesce(sn.starters, 5), 'max_bench', coalesce(sn.max_bench, 9),
      'periods', coalesce(sn.periods, 2), 'period_minutes', coalesce(sn.period_minutes, 20), 'extra_time_minutes', coalesce(sn.extra_time_minutes, 5),
      'extra_time_periods', case when coalesce(sn.extra_time, false) and m.stage = 'knockout' then coalesce(sn.extra_time_periods, 2) else 0 end,
      'foul_warning', sn.foul_warning, 'timeouts_per_period', sn.timeouts_per_period, 'substitutions', coalesce(sn.substitutions, 'rolling'),
      'max_substitutions', sn.max_substitutions, 'power_play_minutes', sn.power_play_minutes,
      'clock', sn.clock,
      'period_lengths', to_jsonb(coalesce(sn.period_lengths, array_fill(coalesce(sn.period_minutes, 20), array[coalesce(sn.periods, 2)])))),
    'clock', coalesce(m.clock, '{"running": false, "anchor_at": null, "elapsed_ms": 0, "period": 0, "interval": false}'),
    'score', (select jsonb_build_object('home', case when swap then s.ag else s.hg end, 'away', case when swap then s.hg else s.ag end) from app.match_score(m.id) s),
    'events', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'kind', e.kind, 'period', e.period, 'minute', e.minute,
        'entered_at', e.entered_at, 'home', case when swap then e.score_away else e.score_home end, 'away', case when swap then e.score_home else e.score_away end,
        'team_id', e.team_id, 'player_id', e.player_id, 'assist_id', e.assist_id, 'own_goal', e.own_goal, 'card', e.card, 'player_on_id', e.player_on_id, 'clock_ms', e.clock_ms, 'version', e.version)
        order by e.entered_at desc, e.created_at desc)
      from app.match_event e where e.match_id = m.id and e.deleted_at is null), '[]'),
    'holder', m.scoring_device is not distinct from auth.uid() and m.scoring_device is not null,
    'held', m.scoring_device is not null,
    'on_air', exists (select 1 from app.live_state l where l.tournament_id = m.tournament_id and l.on_air_match_id = m.id),
    'teams', coalesce((select jsonb_agg(jsonb_build_object(
        'team_id', t.id, 'name', t.name, 'code', t.code, 'registered_kit', t.kit_colour, 'side', x.side,
        'squad', coalesce((select jsonb_agg(jsonb_build_object('player_id', e.player_id, 'name', p.name, 'shirt', e.shirt_number)
            order by e.shirt_number) from app.squad_entry e join app.player p on p.id = e.player_id where e.team_id = t.id), '[]'),
        'lineup', (select jsonb_build_object('starters', to_jsonb(l.starters), 'bench', to_jsonb(l.bench), 'kit_colour', l.kit_colour, 'formation', l.formation,
            'version', l.version) from app.match_lineup l where l.match_id = m.id and l.team_id = t.id),
        'last_lineup', (select jsonb_build_object('starters', to_jsonb(p.starters), 'bench', to_jsonb(p.bench), 'kit_colour', p.kit_colour, 'formation', p.formation,
            'match_label', nullif(concat_ws(' · ', pm.round, (select o.code from app.match_lineup ol join app.team o on o.id = ol.team_id
              where ol.match_id = p.match_id and ol.team_id <> p.team_id limit 1)), ''))
          from app.match_lineup p join app.match pm on pm.id = p.match_id
          where p.match_id <> m.id and p.team_id in (t.id, t.returning_from) and p.tournament_id = m.tournament_id
          order by (p.team_id = t.id) desc, p.confirmed_at desc limit 1)
      ) order by x.side desc)
      from (select u.team_id, coalesce(l.side, case when u.n = 1 then 'home' else 'away' end) as side
            from (values (1, r.h), (2, r.a)) u (n, team_id) left join app.match_lineup l on l.match_id = m.id and l.team_id = u.team_id
            where u.team_id is not null) x join app.team t on t.id = x.team_id), '[]'))
  into res;
  return res;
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
