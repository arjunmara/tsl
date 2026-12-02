-- 0060_period_lengths_and_time_up.sql (CLOCK-1): each regular period has its own length, and the Match clock stops at the set time.
-- app.season.period_lengths int[] (null = every regular period uses period_minutes; when set its length equals periods, each 1 to 60).
--   set_match_settings takes an optional period_lengths (every other argument and rule as before); a preset, or a period_minutes alone, clears it;
--   changing periods without new lengths clears a list of another size; with lengths, period_minutes is written as the first length for older readers.
-- app.match.clock gains limit_ms (the period's length in ms, or extra_time_minutes in extra time) and added, set when a period starts. clock_step
--   caps the elapsed time it stores at limit_ms unless added (pause, next period, end match, set_clock), so no server job is needed: every reader caps
--   the live time the same way. A clock written before 0060 has no limit_ms and counts as before.
-- app.add_time(command_id, season_id, match_id, expected_version, at): the phone scoring the Match; only a running-clock Format, a period (not an interval)
--   that has reached its limit, running or paused there, else add_time_invalid. It sets added = true: a clock still running counts on from the limit
--   (shown "20:00 +0:45"); one paused at the limit starts at that tap.
-- record_goal takes an optional clock_ms, stored on the goal, so the log can say "20+2'" for a goal in added time. new_season copies period_lengths.
-- console_match: rules gain period_lengths (always one per regular period) and clock (the Format's stopped/running).
-- overlay_refresh as in 0050 (every key and leak rule kept), plus match.clock.limit_ms and added. undo_period as in 0048, keeping the limit.
-- authorize as in 0049, plus add_time. The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

alter table app.season add column if not exists period_lengths int[];
alter table app.season drop constraint if exists season_period_lengths;
alter table app.season add constraint season_period_lengths check (
  period_lengths is null or (cardinality(period_lengths) = periods and array_position(period_lengths, null) is null
    and 1 <= all (period_lengths) and 60 >= all (period_lengths)));

-- The limit of period `per` in ms: the regular period's length, or the extra-time length.
create or replace function app.period_limit_ms(sn app.season, per int) returns bigint
language sql stable security definer set search_path = '' as $$
  select (case when per <= coalesce(sn.periods, 2) then coalesce(sn.period_lengths[per], sn.period_minutes, 20)
    else coalesce(sn.extra_time_minutes, 5) end)::bigint * 60000
$$;
revoke all on function app.period_limit_ms(app.season, int) from public, anon, authenticated;

insert into app.season_action values ('add_time', 'started') on conflict do nothing;

-- authorize: as in 0049, plus add_time for an approved Scorer phone.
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
      'record_goal', 'add_assist', 'edit_event', 'delete_event', 'record_event', 'hand_over_scoring', 'ask_take_over', 'set_scene', 'undo_period', 'show_ad', 'add_time') then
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

-- set_match_settings: as in 0006, plus period_lengths. The old signature goes so a call without it is not ambiguous.
drop function if exists app.set_match_settings(uuid, uuid, int, text, int, int, text, int, boolean, int, int, boolean, text, int, int, int, int);
create or replace function app.set_match_settings(
  command_id uuid, season_id uuid, expected_version int, format_preset text default null,
  periods int default null, period_minutes int default null, clock text default null, half_time_minutes int default null,
  extra_time boolean default null, extra_time_periods int default null, extra_time_minutes int default null,
  shootout boolean default null, substitutions text default null, max_substitutions int default null,
  foul_warning int default null, timeouts_per_period int default null, power_play_minutes int default null,
  period_lengths int[] default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'edit_setup', jsonb_build_object('season_id', season_id));
  r jsonb;
  cur app.season;
  n app.season;
  p jsonb;
  bad text;
  who text;
  who_at timestamptz;
  setting_keys text[] := array['format_preset', 'periods', 'period_minutes', 'period_lengths', 'clock', 'half_time_minutes', 'extra_time',
    'extra_time_periods', 'extra_time_minutes', 'shootout', 'substitutions', 'max_substitutions', 'foul_warning',
    'timeouts_per_period', 'power_play_minutes'];
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into cur from app.season x where x.id = season_id for update;
  if format_preset is not null then
    select (to_jsonb(f) - array['key', 'label', 'sort', 'confirmed', 'futsal_rules']) || jsonb_build_object('format_preset', f.key)
    into p from app.format_preset f where f.key = format_preset;
  end if;
  if cur.version is distinct from expected_version then
    select coalesce(split_part(u.email, '@', 1), ''), l.at into who, who_at
    from app.activity_log l left join auth.users u on u.id = l.actor
    where l.tournament_id = cur.tournament_id and l.table_name = 'season' and l.row_id = cur.id order by l.id desc limit 1;
    r := jsonb_build_object('ok', false, 'code', 'version_conflict', 'message', 'Someone else changed this first.',
      'conflict', jsonb_build_object('current_version', cur.version,
        'current', (select jsonb_object_agg(e.key, e.value) from jsonb_each(to_jsonb(cur)) e where e.key = any(setting_keys)),
        'changed_by', coalesce(who, ''), 'changed_at', coalesce(who_at, now())));
  elsif (format_preset is not null and p is null) or (format_preset is null and cur.format_preset is null) then
    r := jsonb_build_object('ok', false, 'code', 'preset_invalid', 'message', 'Pick a format preset first.');
  else
    n := jsonb_populate_record(cur, coalesce(p, '{}'));
    if format_preset is not null then n.period_lengths := null; end if;
    n := jsonb_populate_record(n, jsonb_strip_nulls(jsonb_build_object('periods', periods, 'period_minutes', period_minutes,
      'period_lengths', to_jsonb(period_lengths),
      'clock', clock, 'half_time_minutes', half_time_minutes, 'extra_time', extra_time, 'extra_time_periods', extra_time_periods,
      'extra_time_minutes', extra_time_minutes, 'shootout', shootout, 'substitutions', substitutions,
      'max_substitutions', max_substitutions, 'foul_warning', foul_warning, 'timeouts_per_period', timeouts_per_period,
      'power_play_minutes', power_play_minutes)));
    -- Lengths win; a bare period_minutes means every period is that long; a new period count drops a list of another size.
    if period_lengths is not null then n.period_minutes := period_lengths[1];
    elsif period_minutes is not null then n.period_lengths := null;
    elsif periods is not null and cardinality(n.period_lengths) is distinct from n.periods then n.period_lengths := null;
    end if;
    begin
      update app.season x set format_preset = n.format_preset, periods = n.periods, period_minutes = n.period_minutes,
        period_lengths = n.period_lengths,
        clock = n.clock, half_time_minutes = n.half_time_minutes, extra_time = n.extra_time,
        extra_time_periods = n.extra_time_periods, extra_time_minutes = n.extra_time_minutes, shootout = n.shootout,
        substitutions = n.substitutions, max_substitutions = n.max_substitutions, foul_warning = n.foul_warning,
        timeouts_per_period = n.timeouts_per_period, power_play_minutes = n.power_play_minutes, version = x.version + 1
      where x.id = cur.id;
      r := jsonb_build_object('ok', true, 'code', null, 'message', 'Match settings updated.', 'version', cur.version + 1);
    exception when check_violation then
      get stacked diagnostics bad = constraint_name;
      r := case when bad = 'season_substitutions_max'
        then jsonb_build_object('ok', false, 'code', 'substitutions_max_needed', 'message', 'Set the maximum substitutions.')
        when bad = 'season_period_lengths'
        then jsonb_build_object('ok', false, 'code', 'period_lengths_invalid', 'message', 'Give each period between 1 and 60 minutes.')
        else jsonb_build_object('ok', false, 'code', 'settings_invalid', 'message', 'A setting is out of range.') end;
    end;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

revoke all on function app.set_match_settings(uuid, uuid, int, text, int, int, text, int, boolean, int, int, boolean, text,
  int, int, int, int, int[]) from public, anon, authenticated;
grant execute on function app.set_match_settings(uuid, uuid, int, text, int, int, text, int, boolean, int, int, boolean, text,
  int, int, int, int, int[]) to authenticated;

-- add_time: the running period past its limit goes on as added time (running-clock Format only).
create or replace function app.add_time(command_id uuid, season_id uuid, match_id uuid, expected_version int, at timestamptz default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'add_time', jsonb_build_object('season_id', season_id));
  r jsonb;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  r := app.clock_step(actor, 'add', command_id, season_id, match_id, expected_version, at, null);
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;
revoke all on function app.add_time(uuid, uuid, uuid, int, timestamptz) from public, anon, authenticated;
grant execute on function app.add_time(uuid, uuid, uuid, int, timestamptz) to authenticated;

-- Reads and the clock --------------------------------------------------------------------------------

-- record_goal: as in 0031, plus an optional clock_ms (the clock's time in the period when the goal was entered).
drop function if exists app.record_goal(uuid, uuid, uuid, uuid, uuid, boolean, int, int, timestamptz);
create or replace function app.record_goal(command_id uuid, season_id uuid, match_id uuid, team_id uuid, player_id uuid, own_goal boolean,
  period int, minute int, at timestamptz default null, clock_ms int default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'record_goal', jsonb_build_object('season_id', season_id));
  r jsonb;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  r := app.goal_step(actor, 'record', command_id, season_id, match_id, null, null, team_id, player_id, own_goal, period, minute, at);
  if (r ->> 'ok')::boolean and clock_ms between 0 and 21600000 then
    update app.match_event x set clock_ms = clock_ms where x.id = command_id;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;
revoke all on function app.record_goal(uuid, uuid, uuid, uuid, uuid, boolean, int, int, timestamptz, int) from public, anon, authenticated;
grant execute on function app.record_goal(uuid, uuid, uuid, uuid, uuid, boolean, int, int, timestamptz, int) to authenticated;

-- console_match: as in 0033, plus rules.period_lengths and rules.clock.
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
  select * into sn from app.season x where x.id = m.season_id;
  select x.home_team_id as h, x.away_team_id as a into r from app.match_resolve(m.season_id) x where x.match_id = m.id;
  -- The lineup may swap home and away: the console shows the score and the dividers in that order.
  swap := exists (select 1 from app.match_lineup l where l.match_id = m.id and l.side = 'home' and l.team_id = r.a);
  select jsonb_build_object(
    'match', jsonb_build_object('id', m.id, 'season_id', m.season_id, 'tournament_id', m.tournament_id, 'stage', m.stage, 'round', m.round,
      'label', m.label, 'kick_off', m.kick_off, 'status', m.status, 'season_status', sn.status, 'version', m.version,
      'home_team_id', r.h, 'away_team_id', r.a,
      'home_pens', case when swap then m.away_pens else m.home_pens end, 'away_pens', case when swap then m.home_pens else m.away_pens end,
      'mom_player_id', m.mom_player_id, 'fair_player_id', m.fair_player_id),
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
            'version', l.version) from app.match_lineup l where l.match_id = m.id and l.team_id = t.id)
      ) order by x.side desc)
      from (select u.team_id, coalesce(l.side, case when u.n = 1 then 'home' else 'away' end) as side
            from (values (1, r.h), (2, r.a)) u (n, team_id) left join app.match_lineup l on l.match_id = m.id and l.team_id = u.team_id
            where u.team_id is not null) x join app.team t on t.id = x.team_id), '[]'))
  into res;
  return res;
end $$;

-- clock_step: as in 0034; a period start stores its limit, a stop caps the elapsed time at it, and op add starts added time.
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
  select * into sn from app.season x where x.id = p_season_id;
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

-- undo_period: as in 0048; the period keeps its limit.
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
  lim bigint;
  added boolean;
  el bigint;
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
    lim := (c ->> 'limit_ms')::bigint; added := coalesce((c ->> 'added')::boolean, false);
    el := coalesce((c ->> 'elapsed_ms')::bigint, 0)
      + case when coalesce(resume, false) then round(extract(epoch from stamp - coalesce((c ->> 'anchor_at')::timestamptz, stamp)) * 1000)::bigint else 0 end;
    if lim is not null and not added then el := least(el, lim); end if;
    -- The period keeps its limit (0060).
    update app.match x set version = x.version + 1, clock = jsonb_build_object('running', coalesce(resume, false), 'anchor_at', stamp,
      'elapsed_ms', el, 'period', c -> 'period', 'interval', false)
      || case when lim is not null then jsonb_build_object('limit_ms', lim, 'added', added) else '{}'::jsonb end where x.id = m.id;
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

-- overlay_refresh: as in 0050, plus match.clock.limit_ms and added.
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

-- Existing rows take the new shape at once.
select app.overlay_refresh(t.id) from app.tournament t;

-- new_season: as in 0041, plus period_lengths.
create or replace function app.new_season(command_id uuid, tournament_id uuid, season_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'new_season', jsonb_build_object('tournament_id', tournament_id));
  r jsonb;
  src app.season;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  -- The lock on the Tournament row serialises two Seasons being started at once.
  perform 1 from app.tournament t where t.id = tournament_id for update;
  select * into src from app.season s where s.tournament_id = tournament_id order by s.number desc limit 1;

  if exists (select 1 from app.season s where s.id = season_id) then
    r := jsonb_build_object('ok', false, 'code', 'already_exists', 'message', 'That Season already exists.');
  elsif src.id is null or src.status <> 'finished' then
    r := jsonb_build_object('ok', false, 'code', 'season_running',
      'message', 'Season ' || coalesce(src.number, 0) || ' is still running. Finish it before starting Season ' || (coalesce(src.number, 0) + 1) || '.');
  else
    insert into app.season (id, tournament_id, number, setup_step,
      description, rules, photo_consent, venue, format_preset, periods, period_minutes, period_lengths, clock, half_time_minutes, extra_time, extra_time_periods,
      extra_time_minutes, shootout, substitutions, max_substitutions, foul_warning, timeouts_per_period, power_play_minutes,
      starters, max_bench, staff_roles, structure, group_count, teams_per_group, qualifiers_per_group, points_win, points_draw, points_loss, tiebreaks)
    select season_id, tournament_id, src.number + 1, 2,
      src.description, src.rules, src.photo_consent, src.venue, src.format_preset, src.periods, src.period_minutes, src.period_lengths, src.clock, src.half_time_minutes,
      src.extra_time, src.extra_time_periods, src.extra_time_minutes, src.shootout, src.substitutions, src.max_substitutions, src.foul_warning,
      src.timeouts_per_period, src.power_play_minutes, src.starters, src.max_bench, src.staff_roles, src.structure, src.group_count,
      src.teams_per_group, src.qualifiers_per_group, src.points_win, src.points_draw, src.points_loss, src.tiebreaks;
    insert into app.sponsor (id, tournament_id, season_id, logo_path, ad_paths, caption, sort)
    select gen_random_uuid(), x.tournament_id, season_id, x.logo_path, x.ad_paths, x.caption, x.sort
    from app.sponsor x where x.season_id = src.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Season ' || (src.number + 1) || ' started.', 'version', 1,
      'season_id', season_id, 'number', src.number + 1);
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;
