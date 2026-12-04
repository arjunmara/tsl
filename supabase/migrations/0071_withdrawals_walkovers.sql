-- 0071_withdrawals_walkovers.sql (FT-5): withdrawals and walkovers by standard competition rules.
-- A Team withdrawn while its group (or any League) is still being played has its results null and void (app.team.results_void): the
-- table, the group positions and the top scorers leave them out. A Team withdrawn after its group is complete keeps its place and results, so
-- the qualifiers do not reshuffle. A group is done when none of its Fixtures between members is unfinished (it may have none left).
-- A forfeit or no-show is a walkover: the side that is present wins 3-0 (three unknown-scorer goals, so the score is still derived from goals,
-- never typed into hg or ag) and app.match.walkover is true. A withdrawn Team's league and group results are null and void: standings_calc
-- leaves it out (a League already did; the groups now do too), its unplayed league and group Fixtures are deleted, and a scheduled knockout
-- Match with both sides known is a walkover to the opponent. A knockout Match whose other side is still a source label is left for the
-- Organiser. Finished Matches are never changed. withdraw_team now also works once the Season has started (new Season action withdraw_team,
-- setup, registration and started); review_team (approve, return) is still refused after the start. Withdrawing a Team that is in a live Match
-- answers match_live; a withdrawal that would change a side already frozen in a started knockout Match answers downstream_started. New
-- Organiser-only command award_walkover (authorized as type_result): a scheduled Match with both sides known; match_live, match_finished,
-- team_invalid, version_conflict, downstream_started. console_match gains walkover on match. The founder applies this in the Supabase SQL
-- Editor as `postgres`: test first, then live. Safe to run twice.

alter table app.match add column if not exists walkover boolean not null default false;
alter table app.team add column if not exists results_void boolean not null default false;

-- A goal added, changed or deleted on a walkover makes it an ordinary result (a correction): the flag follows the goals.
create or replace function app.match_walkover_clear() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(new.kind, old.kind) = 'goal' then
    update app.match x set walkover = false where x.id = case when tg_op = 'DELETE' then old.match_id else new.match_id end and x.walkover;
  end if;
  return null;
end $$;
create or replace trigger match_walkover_clear after insert or update or delete on app.match_event
  for each row execute function app.match_walkover_clear();

insert into app.season_action (action, status) values ('withdraw_team', 'setup'), ('withdraw_team', 'registration'), ('withdraw_team', 'started')
  on conflict do nothing;

-- standings_calc as in 0023, but: a draw_slot member counts while its Team is approved, or withdrawn with its results kept (a League already
-- left out every non-approved Team); a group is done when no Fixture between its members is unfinished, once the Season has group Fixtures.
create or replace function app.standings_calc(p_season_id uuid)
returns table (grp int, pos int, team_id uuid, p int, w int, d int, l int, gf int, ga int, gd int, pts int,
  group_done boolean, provisional boolean, shootout_with uuid)
language sql stable security definer set search_path = '' as $$
  with sn as (
    select s.*, case when s.structure = 'league' then 'league' else 'group' end as st from app.season s where s.id = p_season_id),
  mem as (
    select ds.grp, ds.team_id from app.draw_slot ds join app.team t on t.id = ds.team_id and (t.status = 'approved' or (t.status = 'withdrawn' and not t.results_void)), sn
    where ds.season_id = sn.id and sn.structure = 'groups_knockout' and ds.grp >= 1
    union all
    select 0, t.id from app.team t, sn where t.season_id = sn.id and t.status = 'approved' and sn.structure = 'league'),
  g as (
    select hm.grp, m.home_team_id as h, m.away_team_id as a, m.hg, m.ag
    from app.match m, sn, mem hm, mem am
    where m.season_id = sn.id and m.stage = sn.st and m.status = 'finished' and m.hg is not null and m.ag is not null
      and hm.team_id = m.home_team_id and am.team_id = m.away_team_id and am.grp = hm.grp),
  done as (
    select distinct mm.grp from mem mm, sn where exists (select 1 from app.match m0 where m0.season_id = sn.id and m0.stage = sn.st) and not exists (
      select 1 from app.match m2, mem a2, mem b2 where m2.season_id = sn.id and m2.stage = sn.st and m2.status <> 'finished'
        and a2.team_id = m2.home_team_id and b2.team_id = m2.away_team_id and a2.grp = mm.grp and b2.grp = mm.grp)),
  side as (
    select grp, h as team_id, a as opp, hg as f, ag as c from g union all select grp, a, h, ag, hg from g),
  tt as (
    select mm.grp, mm.team_id, count(s.opp)::int as p,
      (count(*) filter (where s.f > s.c))::int as w, (count(*) filter (where s.f = s.c))::int as d,
      (count(*) filter (where s.f < s.c))::int as l,
      coalesce(sum(s.f), 0)::int as gf, coalesce(sum(s.c), 0)::int as ga
    from mem mm left join side s on s.team_id = mm.team_id and s.grp = mm.grp group by mm.grp, mm.team_id),
  tp as (
    select t.*, t.gf - t.ga as gd, t.w * sn.points_win + t.d * sn.points_draw + t.l * sn.points_loss as pts from tt t, sn),
  h2h as (
    select a.team_id,
      coalesce(sum(case when s.f > s.c then sn.points_win when s.f = s.c then sn.points_draw else sn.points_loss end), 0)::int as hp,
      coalesce(sum(s.f - s.c), 0)::int as hd
    from tp a cross join sn
      left join side s on s.team_id = a.team_id and s.grp = a.grp
        and s.opp in (select o.team_id from tp o where o.grp = a.grp and o.pts = a.pts)
    group by a.team_id),
  so as (
    select a.team_id, count(x.id)::int as n
    from tp a left join app.tiebreak_shootout x on x.season_id = p_season_id and x.winner_team_id = a.team_id
      and x.loser_team_id in (select o.team_id from tp o where o.grp = a.grp and o.pts = a.pts)
    group by a.team_id),
  k as (
    select a.*, nm.name, h.hp, h.hd, so.n,
      (select coalesce(array_agg(case u.c when 'h2h_points' then h.hp when 'h2h_goal_difference' then h.hd when 'h2h_shootout' then so.n
          when 'goal_difference' then a.gd when 'goals_scored' then a.gf else 0 end order by u.o), '{}'::int[])
        from sn, unnest(sn.tiebreaks) with ordinality u (c, o)) as keys,
      (select coalesce(array_agg(case u.c when 'h2h_points' then h.hp when 'h2h_goal_difference' then h.hd when 'h2h_shootout' then so.n
          when 'goal_difference' then a.gd when 'goals_scored' then a.gf else 0 end order by u.o), '{}'::int[])
        from sn, unnest(sn.tiebreaks) with ordinality u (c, o)
        where u.o <= (select z.o from sn s2, unnest(s2.tiebreaks) with ordinality z (c, o) where z.c = 'h2h_shootout' order by z.o limit 1)) as pkeys,
      (select 'h2h_shootout' = any (sn.tiebreaks) from sn) as hs
    from tp a join h2h h on h.team_id = a.team_id join so on so.team_id = a.team_id join app.team nm on nm.id = a.team_id),
  r as (
    select k.*, row_number() over (partition by k.grp order by k.pts desc, k.keys desc, lower(k.name), k.name)::int as rk from k)
  select r.grp, r.rk, r.team_id, r.p, r.w, r.d, r.l, r.gf, r.ga, r.gd, r.pts,
    r.grp in (select dn.grp from done dn), x.t is not null, x.t
  from r left join lateral (
    select o.team_id as t from r o
    where r.hs and r.grp in (select dn.grp from done dn) and o.grp = r.grp and o.team_id <> r.team_id and o.pts = r.pts and o.pkeys = r.pkeys
      and not exists (select 1 from app.tiebreak_shootout z where z.season_id = p_season_id
        and ((z.winner_team_id = r.team_id and z.loser_team_id = o.team_id) or (z.winner_team_id = o.team_id and z.loser_team_id = r.team_id)))
    order by (o.rk < r.rk), abs(o.rk - r.rk) limit 1) x on true
  order by r.grp, r.rk
$$;


-- console_match as in 0062, plus walkover on match. Same signature, callers and grants.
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



-- The one walkover step, after the caller's checks and with the Match locked: three unknown-scorer goals for the winner (the goal trigger
-- sets hg and ag), then finished with walkover true. The freeze check runs once, on the final state: an error 'downstream_started' is the caller's to catch.
create or replace function app.walkover_step(p_match_id uuid, p_winner uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare m app.match;
begin
  select * into m from app.match x where x.id = p_match_id;
  set constraints app.match_freeze deferred;
  insert into app.match_event (id, tournament_id, season_id, match_id, kind, period, minute, entered_at, team_id)
  select gen_random_uuid(), m.tournament_id, m.season_id, m.id, 'goal', 1, 0, now(), p_winner from generate_series(1, 3);
  update app.match x set status = 'finished', walkover = true, version = x.version + 1 where x.id = m.id;
  set constraints app.match_freeze immediate;
end $$;

-- award_walkover: the side that turned up wins 3-0. Organisers only; a scheduled Match with both sides known.
create or replace function app.award_walkover(command_id uuid, season_id uuid, match_id uuid, winner_team_id uuid, expected_version int)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'type_result', jsonb_build_object('season_id', season_id));
  r jsonb;
  m app.match;
  rs record;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  select * into m from app.match x where x.id = match_id and x.season_id = season_id for update;
  select x.home_team_id as h, x.away_team_id as a into rs from app.match_resolve(season_id) x where x.match_id = m.id;
  if m.id is null then
    r := jsonb_build_object('ok', false, 'code', 'match_missing', 'message', 'That Match no longer exists.');
  elsif m.status = 'live' then
    r := jsonb_build_object('ok', false, 'code', 'match_live', 'message', 'This Match is live. Finish it from the console.');
  elsif m.status = 'finished' then
    r := jsonb_build_object('ok', false, 'code', 'match_finished', 'message', 'This Match is already finished.');
  elsif m.version is distinct from expected_version then
    r := app.conflict(m.tournament_id, 'match', m.id, m.version, jsonb_build_object('hg', m.hg, 'ag', m.ag, 'walkover', m.walkover));
  elsif rs.h is null or rs.a is null or winner_team_id is null or winner_team_id not in (rs.h, rs.a)
      or exists (select 1 from app.team w where w.id = winner_team_id and w.status = 'withdrawn') then
    r := jsonb_build_object('ok', false, 'code', 'team_invalid', 'message', 'Pick one of the two Teams of this Match.');
  else
    begin
      perform app.walkover_step(m.id, winner_team_id);
      r := jsonb_build_object('ok', true, 'code', null, 'message', 'Walkover awarded.', 'version', m.version + 1);
    exception when raise_exception then
      if sqlerrm <> 'downstream_started' then raise; end if;
      r := jsonb_build_object('ok', false, 'code', 'downstream_started', 'message', 'This can''t change: the next round has already started.');
    end;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- withdraw_team: as in 0017 (status withdrawn, any status, again is ok), now also after the start, and with its consequences in the same
-- transaction. results_void is set when its group is not complete (always in a League). The knockout ties it is in with both sides known
-- (found before the status changes, so a group label such as B1 that resolves to it counts) become walkovers to the opponent, after its unplayed
-- league and group Fixtures are deleted; so does a tie whose other side is a position its done group no longer has (a group left with fewer
-- Teams than qualifiers): the known side wins. A later such tie is awarded by the Organiser once its other side is known. Same signature as before.
create or replace function app.withdraw_team(command_id uuid, team_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'withdraw_team', jsonb_build_object('team_id', team_id));
  r jsonb;
  x app.team;
  k record;
  ids uuid[];
  tie_ids uuid[];
  tie_wins uuid[];
  walkovers int := 0;
  voided boolean;
begin
  -- A withdrawn Team answers team_withdrawn after the membership check: withdrawing again is ok.
  if denied is not null and denied <> 'team_withdrawn' then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into x from app.team t where t.id = team_id for update;
  perform 1 from app.season s where s.id = x.season_id for update;
  if x.status = 'withdrawn' then
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Withdrawn.');
  elsif exists (select 1 from app.match m where m.season_id = x.season_id and m.status = 'live' and team_id in (m.home_team_id, m.away_team_id)) then
    r := jsonb_build_object('ok', false, 'code', 'match_live', 'message', 'This Team is in a live Match. Finish it first.');
  else
    begin
      voided := (select s.structure = 'league' from app.season s where s.id = x.season_id)
        or not coalesce((select s.group_done from app.standings_calc(x.season_id) s where s.team_id = x.id), false);
      select coalesce(array_agg(m.id order by m.ord), '{}'), coalesce(array_agg(case when q.home_team_id = x.id then q.away_team_id else q.home_team_id end order by m.ord), '{}')
      into tie_ids, tie_wins from app.match m join app.match_resolve(x.season_id) q on q.match_id = m.id
      where m.season_id = x.season_id and m.status = 'scheduled' and m.stage = 'knockout' and x.id in (q.home_team_id, q.away_team_id)
        and q.home_team_id is not null and q.away_team_id is not null
        and not exists (select 1 from app.team o where o.status = 'withdrawn' and o.id = case when q.home_team_id = x.id then q.away_team_id else q.home_team_id end);
      update app.team t set status = 'withdrawn', results_void = voided where t.id = x.id;
      select coalesce(array_agg(m.id), '{}') into ids from app.match m join app.match_resolve(x.season_id) q on q.match_id = m.id
      where m.season_id = x.season_id and m.status = 'scheduled' and m.stage <> 'knockout' and team_id in (q.home_team_id, q.away_team_id);
      delete from app.takeover_request y where y.match_id = any (ids);
      delete from app.match m where m.id = any (ids);
      for i in 1..cardinality(tie_ids) loop
        perform app.walkover_step(tie_ids[i], tie_wins[i]);
        walkovers := walkovers + 1;
      end loop;
      for k in select m.id, coalesce(q.home_team_id, q.away_team_id) as w from app.match m join app.match_resolve(x.season_id) q on q.match_id = m.id
        cross join lateral (select case when q.home_team_id is null then m.home_src else m.away_src end as src) l
        where m.season_id = x.season_id and m.status = 'scheduled' and m.stage = 'knockout' and (q.home_team_id is null) <> (q.away_team_id is null)
          and l.src ~ '^[A-Z][0-9]{1,2}$'
          and exists (select 1 from app.standings_calc(x.season_id) s where s.group_done and s.grp = ascii(l.src) - 64)
          and not exists (select 1 from app.standings_calc(x.season_id) s where s.grp = ascii(l.src) - 64 and s.pos = substr(l.src, 2)::int)
          and not exists (select 1 from app.team o where o.status = 'withdrawn' and o.id = coalesce(q.home_team_id, q.away_team_id)) order by m.ord loop
        perform app.walkover_step(k.id, k.w);
        walkovers := walkovers + 1;
      end loop;
      -- A side already frozen in a started knockout Match must not now resolve to another Team.
      if exists (select 1 from app.match m join app.match_resolve(x.season_id) q on q.match_id = m.id where m.season_id = x.season_id and m.status <> 'scheduled'
          and ((m.home_team_id is not null and m.home_team_id is distinct from q.home_resolved) or (m.away_team_id is not null and m.away_team_id is distinct from q.away_resolved))) then
        raise exception 'downstream_started';
      end if;
      r := jsonb_build_object('ok', true, 'code', null, 'message', format('Withdrawn. %s Fixtures cancelled, %s walkovers.', cardinality(ids), walkovers));
    exception when raise_exception then
      if sqlerrm <> 'downstream_started' then raise; end if;
      r := jsonb_build_object('ok', false, 'code', 'downstream_started', 'message', 'This can''t change: the next round has already started.');
    end;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- season_top_scorers as in 0043, without the goals of league and group Matches that a Team withdrawn with void results played in.
create or replace function app.season_top_scorers(p_season_id uuid)
returns table (player_id uuid, team_id uuid, goals int)
language sql stable security definer set search_path = '' as $$
  select coalesce((select s.player_id from app.squad_entry s join app.team m on m.id = s.team_id
      where m.season_id = p_season_id and app.player_root(s.player_id) = g.root order by s.created_at desc, s.player_id limit 1), g.root), g.team_id, g.goals
  from (
    select app.player_root(e.player_id) as root, (array_agg(e.team_id order by e.entered_at desc))[1] as team_id, count(*)::int as goals
    from app.match_event e
    where e.season_id = p_season_id and e.kind = 'goal' and e.deleted_at is null and e.player_id is not null and not e.own_goal
      and app.is_member((select x.tournament_id from app.season x where x.id = p_season_id))
      and not exists (select 1 from app.match m join app.team t on t.id in (m.home_team_id, m.away_team_id)
        where m.id = e.match_id and m.stage <> 'knockout' and t.status = 'withdrawn' and t.results_void)
    group by app.player_root(e.player_id)) g
$$;

revoke all on function app.walkover_step(uuid, uuid), app.match_walkover_clear(), app.season_top_scorers(uuid), app.award_walkover(uuid, uuid, uuid, uuid, int), app.withdraw_team(uuid, uuid) from public, anon, authenticated;
grant execute on function app.award_walkover(uuid, uuid, uuid, uuid, int), app.withdraw_team(uuid, uuid), app.season_top_scorers(uuid) to authenticated;
