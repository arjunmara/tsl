-- 0081_match_settings.sql: a Match can have its own match settings (FT-13). The Season's settings stay the default.
-- app.match.settings jsonb: null (the default) = the Season's; else only what differs, among half_time_minutes, extra_time, extra_time_periods,
--   extra_time_minutes, and periods + period_minutes (the first length) + period_lengths, which always go together so that a later change to the
--   Season can't leave a list of the wrong size. extra_time = false on a knockout Match: straight to penalties.
-- app.match_rules(match): the Season's row with the Match's settings laid over it: the one place every reader gets a Match's settings. Not for clients.
-- app.set_match_format(command_id, season_id, match_id, expected_version, settings, whole_round, confirmed): Organisers, in registration, or once
--   started with confirmed = true (edit_fixtures, as set_kick_off). settings: the values wanted (what equals the Season's is dropped), or null to go
--   back to the Season's. whole_round: every Match of the same stage and round that is still scheduled. Each changed Match's version goes up by one.
--   Refusals: match_missing, match_started (live or finished), settings_invalid (out of range, unknown key, a list of another size than the periods,
--   extra time on a group or league Match), version_conflict, and authorize's own.
-- clock_step, end_match, event_step, console_match and overlay_refresh are recreated with only their settings read changed.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

alter table app.match add column if not exists settings jsonb;

create or replace function app.match_rules(m app.match) returns app.season
language sql stable security definer set search_path = '' as $$
  select jsonb_populate_record(s, coalesce(m.settings, '{}')) from app.season s where s.id = m.season_id
$$;

-- True for a JSON whole number from lo to hi; false for anything else (5.0 too: kept as sent, it could not be read back as an int).
create or replace function app.int_within(v jsonb, lo int, hi int) returns boolean
language sql immutable security definer set search_path = '' as $$
  select case when jsonb_typeof(v) = 'number' then v::text ~ '^[0-9]+$' and v::numeric between lo and hi else false end
$$;

create or replace function app.set_match_format(command_id uuid, season_id uuid, match_id uuid, expected_version int, settings jsonb,
  whole_round boolean default false, confirmed boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'edit_fixtures', jsonb_build_object('season_id', season_id, 'confirmed', confirmed));
  r jsonb;
  cur app.match;
  sn app.season;
  s jsonb := case when jsonb_typeof(settings) = 'null' then null else settings end;
  n jsonb := '{}';
  own int[];
  lens int[];
  extra boolean;
  bad boolean := false;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into cur from app.match m where m.id = match_id and m.season_id = season_id;
  -- Every row this may change is locked in one order, so two Organisers changing the same round can't block each other; then read as it is now.
  perform 1 from app.match m where m.season_id = season_id
    and (m.id = match_id or (coalesce(whole_round, false) and m.stage = cur.stage and m.round = cur.round)) order by m.id for update;
  select * into cur from app.match m where m.id = match_id and m.season_id = season_id;
  select * into sn from app.season x where x.id = season_id;

  if s is not null and cur.id is not null then
    if jsonb_typeof(s) <> 'object' then
      bad := true;
    else
      select coalesce(bool_or(not case e.key
          when 'periods' then app.int_within(e.value, 1, 4)
          when 'period_minutes' then app.int_within(e.value, 1, 60)
          when 'period_lengths' then jsonb_typeof(e.value) = 'array'
          when 'half_time_minutes' then app.int_within(e.value, 0, 30)
          when 'extra_time' then cur.stage = 'knockout' and jsonb_typeof(e.value) = 'boolean'
          when 'extra_time_periods' then cur.stage = 'knockout' and app.int_within(e.value, 1, 2)
          when 'extra_time_minutes' then cur.stage = 'knockout' and app.int_within(e.value, 1, 30)
          else false end), false) into bad from jsonb_each(s) e;
    end if;
    if not bad and s ? 'period_lengths' then
      select coalesce(bool_or(not app.int_within(e.value, 1, 60)), false) or count(*) <> coalesce((s ->> 'periods')::numeric, sn.periods, 2)
      into bad from jsonb_array_elements(s -> 'period_lengths') e;
    end if;
    if not bad then
      own := coalesce(sn.period_lengths, array_fill(coalesce(sn.period_minutes, 20), array[coalesce(sn.periods, 2)]));
      lens := case
        when s ? 'period_lengths' then array(select e.value::int from jsonb_array_elements(s -> 'period_lengths') with ordinality e (value, i) order by e.i)
        when s ? 'periods' or s ? 'period_minutes' then array_fill(coalesce((s ->> 'period_minutes')::numeric::int, sn.period_minutes, 20),
          array[coalesce((s ->> 'periods')::numeric::int, sn.periods, 2)])
        else own end;
      if lens <> own then
        n := n || jsonb_build_object('periods', cardinality(lens), 'period_minutes', lens[1], 'period_lengths', to_jsonb(lens));
      end if;
      if (s ->> 'half_time_minutes')::numeric <> coalesce(sn.half_time_minutes, 0) then
        n := n || jsonb_build_object('half_time_minutes', s -> 'half_time_minutes');
      end if;
      extra := coalesce((s ->> 'extra_time')::boolean, sn.extra_time, false);
      if cur.stage = 'knockout' and extra <> coalesce(sn.extra_time, false) then n := n || jsonb_build_object('extra_time', extra); end if;
      -- With no extra time its lengths say nothing, so they are dropped.
      if extra and (s ->> 'extra_time_periods')::numeric <> coalesce(sn.extra_time_periods, 2) then
        n := n || jsonb_build_object('extra_time_periods', s -> 'extra_time_periods');
      end if;
      if extra and (s ->> 'extra_time_minutes')::numeric <> coalesce(sn.extra_time_minutes, 5) then
        n := n || jsonb_build_object('extra_time_minutes', s -> 'extra_time_minutes');
      end if;
    end if;
  end if;

  if cur.id is null then
    r := jsonb_build_object('ok', false, 'code', 'match_missing', 'message', 'That Match is not in this Season.');
  elsif cur.status <> 'scheduled' then
    r := jsonb_build_object('ok', false, 'code', 'match_started', 'message', 'This Match has kicked off, so its settings are fixed.');
  elsif bad then
    r := jsonb_build_object('ok', false, 'code', 'settings_invalid', 'message', 'A setting is out of range.');
  elsif cur.version is distinct from expected_version then
    r := app.conflict(cur.tournament_id, 'match', cur.id, cur.version, jsonb_build_object('settings', cur.settings));
  else
    update app.match m set settings = nullif(n, '{}'), version = m.version + 1
    where m.season_id = cur.season_id and m.status = 'scheduled'
      and (m.id = cur.id or (coalesce(whole_round, false) and m.stage = cur.stage and m.round = cur.round));
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Match settings saved.', 'version', cur.version + 1);
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- clock_step: as in 0060; the settings come from app.match_rules.
create or replace function app.clock_step(p_actor uuid, p_op text, p_command_id uuid, p_season_id uuid, p_match_id uuid, p_expected int,
  p_at timestamptz, p_ms bigint) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  m app.match;
  sn app.season;
  c jsonb;
  run boolean; brk boolean; per int; el bigint; stamp timestamptz;
  regular int; extra int;
  nc jsonb; kind text; ev_el bigint; ev_per int; st text;
  sc record;
  lim bigint; added boolean; newlim bigint; raw bigint;
begin
  select * into m from app.match x where x.id = p_match_id and x.season_id = p_season_id for update;
  sn := app.match_rules(m);
  if m.id is null then
    return jsonb_build_object('ok', false, 'code', 'match_missing', 'message', 'That Match no longer exists.');
  elsif not app.holds_scoring(m, p_actor, p_at) then
    return jsonb_build_object('ok', false, 'code', 'not_scoring_device', 'message', 'Another phone is scoring this match.');
  elsif m.status = 'finished' then
    return jsonb_build_object('ok', false, 'code', 'match_finished', 'message', 'This Match is finished.');
  end if;
  c := coalesce(m.clock, '{"running": false, "anchor_at": null, "elapsed_ms": 0, "period": 0, "interval": false}');
  if m.version is distinct from p_expected then
    return app.conflict(m.tournament_id, 'match', m.id, m.version, jsonb_build_object('clock', c));
  end if;
  run := (c ->> 'running')::boolean; brk := (c ->> 'interval')::boolean; per := (c ->> 'period')::int;
  stamp := greatest(coalesce((c ->> 'anchor_at')::timestamptz, now() - app.grace_window()), least(coalesce(p_at, now()), now()));
  el := (c ->> 'elapsed_ms')::bigint + case when run then round(extract(epoch from stamp - (c ->> 'anchor_at')::timestamptz) * 1000)::bigint else 0 end;
  -- The period's time limit (0060): shown time never passes it unless added time was asked for; clocks written before 0060 have none.
  lim := (c ->> 'limit_ms')::bigint; added := coalesce((c ->> 'added')::boolean, false);
  raw := el;
  if lim is not null and not added then el := least(el, lim); end if;
  regular := coalesce(sn.periods, 2);
  extra := case when coalesce(sn.extra_time, false) and m.stage = 'knockout' then coalesce(sn.extra_time_periods, 2) else 0 end;
  st := m.status; ev_el := el; ev_per := per;
  nc := jsonb_build_object('running', false, 'anchor_at', stamp, 'elapsed_ms', el, 'period', per, 'interval', brk);

  if p_op = 'start' then
    if run or brk then return jsonb_build_object('ok', false, 'code', 'clock_invalid', 'message', 'The clock can''t do that now.'); end if;
    if per = 0 then
      if (select count(*) from app.match_lineup l where l.match_id = m.id) < 2 then
        return jsonb_build_object('ok', false, 'code', 'lineups_missing', 'message', 'Confirm both line-ups before starting the clock.');
      end if;
      st := 'live'; per := 1; el := 0; ev_per := 1; ev_el := 0; kind := 'period_start'; newlim := app.period_limit_ms(sn, 1);
    end if;
    nc := jsonb_build_object('running', true, 'anchor_at', stamp, 'elapsed_ms', el, 'period', per, 'interval', false);
  elsif p_op = 'pause' then
    if not run then return jsonb_build_object('ok', false, 'code', 'clock_invalid', 'message', 'The clock can''t do that now.'); end if;
  elsif p_op = 'next' then
    if per = 0 then
      return jsonb_build_object('ok', false, 'code', 'clock_invalid', 'message', 'The clock can''t do that now.');
    elsif brk and per < regular + extra then
      per := per + 1; el := 0; ev_per := per; ev_el := 0; kind := 'period_start'; newlim := app.period_limit_ms(sn, per);
      nc := jsonb_build_object('running', true, 'anchor_at', stamp, 'elapsed_ms', 0, 'period', per, 'interval', false);
    elsif not brk and (per < regular or (per > regular and per < regular + extra)) then
      kind := 'period_end';
      nc := jsonb_build_object('running', false, 'anchor_at', stamp, 'elapsed_ms', el, 'period', per, 'interval', true);
    elsif not brk and per = regular and extra > 0 then
      per := per + 1; el := 0; ev_per := per; ev_el := 0; kind := 'period_start'; newlim := app.period_limit_ms(sn, per);
      nc := jsonb_build_object('running', true, 'anchor_at', stamp, 'elapsed_ms', 0, 'period', per, 'interval', false);
    else
      return jsonb_build_object('ok', false, 'code', 'clock_invalid', 'message', 'The clock can''t do that now.');
    end if;
  elsif p_op = 'set' then
    if per = 0 or p_ms is null or p_ms < 0 or p_ms > 21600000 then
      return jsonb_build_object('ok', false, 'code', 'clock_invalid', 'message', 'The clock can''t do that now.');
    end if;
    ev_el := case when lim is not null and not added then least(p_ms, lim) else p_ms end; kind := 'clock_set';
    nc := jsonb_build_object('running', run, 'anchor_at', stamp, 'elapsed_ms', ev_el, 'period', per, 'interval', brk);
  elsif p_op = 'add' then
    -- Added time: only a running-clock Format, in a period (not an interval) that has reached its limit, running or paused there. A clock still
    -- running keeps counting from the limit (play went on); one paused at the limit starts counting at this tap.
    if sn.clock is distinct from 'running' or per = 0 or brk or lim is null or added or el < lim then
      return jsonb_build_object('ok', false, 'code', 'add_time_invalid', 'message', 'Added time can''t start now.');
    end if;
    added := true; el := case when run then raw else lim end;
    nc := jsonb_build_object('running', true, 'anchor_at', stamp, 'elapsed_ms', el, 'period', per, 'interval', false);
  else
    if per = 0 then return jsonb_build_object('ok', false, 'code', 'clock_invalid', 'message', 'The clock can''t do that now.'); end if;
    st := 'finished'; kind := 'match_end';
  end if;
  -- Pause keeps the elapsed time at the moment of the change; so does ending the match.
  if p_op in ('pause', 'end') then
    nc := jsonb_build_object('running', false, 'anchor_at', stamp, 'elapsed_ms', el, 'period', per, 'interval', brk);
  end if;

  if newlim is not null then lim := newlim; added := false; end if;
  if lim is not null then nc := nc || jsonb_build_object('limit_ms', lim, 'added', added); end if;

  select * into sc from app.match_score(m.id);
  update app.match x set clock = nc, status = st, version = x.version + 1,
    hg = case when p_op = 'end' then sc.hg else x.hg end, ag = case when p_op = 'end' then sc.ag else x.ag end
  where x.id = m.id;
  if kind is not null then
    insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, score_home, score_away)
    values (p_command_id, m.tournament_id, m.season_id, m.id, kind, ev_per, (ev_el / 60000)::int, stamp, sc.hg, sc.ag);
  end if;
  return jsonb_build_object('ok', true, 'code', null, 'message', 'Clock updated.', 'version', m.version + 1);
end $$;

-- end_match: as in 0034; the settings come from app.match_rules.
create or replace function app.end_match(command_id uuid, season_id uuid, match_id uuid, expected_version int, at timestamptz default null,
  home_pens int default null, away_pens int default null, mom_player_id uuid default null, fair_player_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'end_match', jsonb_build_object('season_id', season_id));
  r jsonb;
  m app.match;
  sc record;
  swap boolean;
  hp int;
  ap int;
  sn app.season;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  select * into m from app.match x where x.id = match_id and x.season_id = season_id for update;
  -- Check the shootout and the Awards only for the holder of a live Match at its version; clock_step answers the rest.
  if m.id is not null and app.holds_scoring(m, actor, at) and m.status = 'live' and m.version = expected_version then
    select * into sc from app.match_score(m.id);
    swap := exists (select 1 from app.match_lineup l join app.match_resolve(m.season_id) q on q.match_id = m.id
      where l.match_id = m.id and l.side = 'home' and l.team_id = q.away_team_id);
    hp := case when swap then away_pens else home_pens end;
    ap := case when swap then home_pens else away_pens end;
    sn := app.match_rules(m);
    if m.stage = 'knockout' and sc.hg = sc.ag and coalesce(sn.extra_time, false) and coalesce(sn.extra_time_periods, 2) > 0
        and coalesce((m.clock ->> 'period')::int, 0) <= coalesce(sn.periods, 2) then
      r := jsonb_build_object('ok', false, 'code', 'extra_time_needed', 'message', 'Play extra time first.');
    else
      r := app.result_check(m.stage, sc.hg, sc.ag, hp, ap);
    end if;
    if r is null and exists (select 1 from unnest(array[mom_player_id, fair_player_id]) p where p is not null and not exists (
        select 1 from app.match_lineup l where l.match_id = m.id and p = any (coalesce(l.starters, '{}') || coalesce(l.bench, '{}')))) then
      r := jsonb_build_object('ok', false, 'code', 'player_invalid', 'message', 'That Player is not in either line-up.');
    end if;
  end if;
  if r is null then
    begin
      r := app.clock_step(actor, 'end', command_id, season_id, match_id, expected_version, at, null);
      if (r ->> 'ok')::boolean then
        update app.match x set home_pens = hp, away_pens = ap, mom_player_id = mom_player_id, fair_player_id = fair_player_id where x.id = m.id;
      end if;
    exception when raise_exception then
      if sqlerrm <> 'downstream_started' then raise; end if;
      r := jsonb_build_object('ok', false, 'code', 'downstream_started', 'message', 'This can''t change: the next round has already started.');
    end;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- event_step: as in 0034; the settings come from app.match_rules.
create or replace function app.event_step(p_actor uuid, p_command_id uuid, p_season_id uuid, p_match_id uuid, p_kind text, p_team uuid, p_player uuid,
  p_on uuid, p_card text, p_period int, p_minute int, p_clock_ms int, p_at timestamptz) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  m app.match;
  sn app.season;
  r record;
  code text;
  n int;
  pitch uuid[];
  lu app.match_lineup;
begin
  select * into m from app.match x where x.id = p_match_id and x.season_id = p_season_id for update;
  if m.id is null then
    return jsonb_build_object('ok', false, 'code', 'match_missing', 'message', 'That Match no longer exists.');
  elsif not app.holds_scoring(m, p_actor, p_at) then
    return jsonb_build_object('ok', false, 'code', 'not_scoring_device', 'message', 'Another phone is scoring this match.');
  elsif m.status <> 'live' then
    return jsonb_build_object('ok', false, 'code', 'match_not_live', 'message', 'This Match is not live.');
  end if;
  sn := app.match_rules(m);
  select x.home_team_id as h, x.away_team_id as a into r from app.match_resolve(m.season_id) x where x.match_id = m.id;
  if p_team is null or p_team not in (r.h, r.a) then
    return jsonb_build_object('ok', false, 'code', 'team_invalid', 'message', 'That Team is not playing this Match.');
  elsif coalesce(p_kind, '') <> all (array['card', 'foul', 'sub', 'timeout', 'missed_penalty'])
      or (p_kind = 'card' and coalesce(p_card, '') <> all (array['yellow', 'red']))
      or p_period is null or p_period < 1 or p_period > coalesce((m.clock ->> 'period')::int, 0) or p_minute is null or p_minute < 0 or p_minute > 400
      or p_clock_ms is null or p_clock_ms < 0 or p_clock_ms > 21600000 then
    return jsonb_build_object('ok', false, 'code', 'event_invalid', 'message', 'That event has no valid time.');
  elsif (p_kind = 'foul' and sn.foul_warning is null) or (p_kind = 'timeout' and coalesce(sn.timeouts_per_period, 0) = 0) then
    return jsonb_build_object('ok', false, 'code', 'event_not_allowed', 'message', 'This Format does not record that.');
  end if;
  if p_kind in ('foul', 'timeout') then
    p_player := null;
    p_on := null;
  elsif p_player is null or (p_kind = 'sub' and p_on is null) or (p_kind <> 'sub' and p_on is not null)
      or not exists (select 1 from app.squad_entry s where s.team_id = p_team and s.player_id = p_player)
      or (p_on is not null and not exists (select 1 from app.squad_entry s where s.team_id = p_team and s.player_id = p_on)) then
    return jsonb_build_object('ok', false, 'code', 'player_invalid', 'message', 'That Player is not in this Team''s Squad.');
  end if;
  select t.code into code from app.team t where t.id = p_team;
  if p_kind = 'timeout' then
    select count(*) into n from app.match_event x
    where x.match_id = m.id and x.team_id = p_team and x.kind = 'timeout' and x.deleted_at is null and x.period = p_period;
    if p_period > coalesce(sn.periods, 2) then
      return jsonb_build_object('ok', false, 'code', 'timeout_used', 'message', 'No timeouts in extra time.');
    elsif n >= sn.timeouts_per_period then
      return jsonb_build_object('ok', false, 'code', 'timeout_used', 'message',
        code || ' has used ' || case when sn.timeouts_per_period = 1 then 'its timeout' else 'all ' || n || ' timeouts' end
        || ' this ' || case when coalesce(sn.periods, 2) = 2 then 'half' else 'period' end || '.');
    end if;
  elsif p_kind = 'sub' then
    select count(*) into n from app.match_event x where x.match_id = m.id and x.team_id = p_team and x.kind = 'sub' and x.deleted_at is null;
    if sn.substitutions = 'limited' and n >= sn.max_substitutions then
      return jsonb_build_object('ok', false, 'code', 'subs_used', 'message', code || ' has used all ' || sn.max_substitutions || ' substitutions.');
    end if;
    pitch := app.on_pitch(m.id, p_team);
    select * into lu from app.match_lineup l where l.match_id = m.id and l.team_id = p_team;
    if p_player <> all (pitch) then
      return jsonb_build_object('ok', false, 'code', 'not_on_pitch', 'message', 'That Player is not on the pitch.');
    elsif p_on = any (pitch) or exists (select 1 from app.match_event x where x.match_id = m.id and x.team_id = p_team and x.kind = 'card'
          and x.card = 'red' and x.deleted_at is null and x.player_id = p_on) or p_on <> all (coalesce(lu.starters, '{}') || coalesce(lu.bench, '{}'))
        or (sn.substitutions = 'limited' and exists (select 1 from app.match_event x where x.match_id = m.id and x.team_id = p_team
          and x.kind = 'sub' and x.deleted_at is null and x.player_id = p_on)) then
      return jsonb_build_object('ok', false, 'code', 'not_on_bench', 'message', 'That Player is not on the bench.');
    end if;
  end if;
  insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id, player_id, player_on_id, card, clock_ms)
  values (p_command_id, m.tournament_id, m.season_id, m.id, p_kind, p_period, p_minute, least(coalesce(p_at, now()), now()), p_team, p_player, p_on,
    case when p_kind = 'card' then p_card end, p_clock_ms);
  return jsonb_build_object('ok', true, 'code', null, 'message', 'Event saved.');
end $$;

-- console_match: as in 0071; the settings come from app.match_rules.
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
        'lineup', (select jsonb_build_object('starters', to_jsonb(l.starters), 'bench', to_jsonb(l.bench), 'kit_colour', l.kit_colour,
            'version', l.version) from app.match_lineup l where l.match_id = m.id and l.team_id = t.id),
        'last_lineup', (select jsonb_build_object('starters', to_jsonb(p.starters), 'bench', to_jsonb(p.bench), 'kit_colour', p.kit_colour,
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

-- overlay_refresh: as in 0074; the settings come from app.match_rules.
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
      perform realtime.send(st, 'state', 'overlay:' || o.key, true);
    exception when others then
      null;
    end;
  end if;
end $$;

revoke all on function app.match_rules(app.match), app.int_within(jsonb, int, int),
  app.set_match_format(uuid, uuid, uuid, int, jsonb, boolean, boolean) from public, anon, authenticated;
grant execute on function app.set_match_format(uuid, uuid, uuid, int, jsonb, boolean, boolean) to authenticated;
