-- 0076_withdrawn_forfeits.sql (FT-9): a withdrawn Team stays in the table, greyed out, and its played league and group Matches are 3-0 forfeits to the opponent.
-- Replaces FT-5's void rule (0071) with the tournament's own. app.match.forfeit_to (a Team, null by default) marks a finished league or group Match of a withdrawn
-- Team: standings_calc counts it 3-0 to forfeit_to whatever hg and ag say, and its goals and cards are untouched (top scorers and suspensions keep the real record;
-- hg and ag are never written). withdraw_team no longer voids: it deletes the Team's unplayed league and group Fixtures as before, sets forfeit_to on its finished
-- ones whose opponent is not also withdrawn (two withdrawn Teams keep the real result), and a knockout tie with both sides stored goes to the opponent as a walkover
-- (FT-5). A group position the withdrawn Team held goes to the next Team: it sorts last in its group and is skipped when positions resolve (match_resolve), so a
-- tie whose side was a group label now meets that next Team. standings_calc and season_top_scorers keep their columns (the app greys a row from the Team's
-- status); app.public_page drops the void flags and adds forfeit_to and a withdrawn flag on standings and scorers. Backfill: a Team withdrawn with void results gets forfeit_to on its finished Matches and results_void
-- false (the column stays). Message: "Withdrawn. N Fixtures cancelled, F results now 3-0 forfeits, M walkovers."
-- The founder applies this in the Supabase SQL Editor as `postgres` after 0075: test first, then live. Safe to run twice.

alter table app.match add column if not exists forfeit_to uuid references app.team(id);

create or replace function app.standings_calc(p_season_id uuid)
returns table (grp int, pos int, team_id uuid, p int, w int, d int, l int, gf int, ga int, gd int, pts int,
  group_done boolean, provisional boolean, shootout_with uuid)
language sql stable security definer set search_path = '' as $$
  with sn as (
    select s.*, case when s.structure = 'league' then 'league' else 'group' end as st from app.season s where s.id = p_season_id),
  mem as (
    select ds.grp, ds.team_id from app.draw_slot ds join app.team t on t.id = ds.team_id and t.status in ('approved', 'withdrawn'), sn
    where ds.season_id = sn.id and sn.structure = 'groups_knockout' and ds.grp >= 1
    union all
    select 0, t.id from app.team t, sn where t.season_id = sn.id and t.status in ('approved', 'withdrawn') and sn.structure = 'league'),
  g as (
    select hm.grp, m.home_team_id as h, m.away_team_id as a,
      case when m.forfeit_to is null then m.hg when m.forfeit_to = m.home_team_id then 3 else 0 end as hg,
      case when m.forfeit_to is null then m.ag when m.forfeit_to = m.home_team_id then 0 else 3 end as ag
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
    select a.*, nm.name, nm.status = 'withdrawn' as wd, h.hp, h.hd, so.n,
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
    select k.*, row_number() over (partition by k.grp order by k.wd, k.pts desc, k.keys desc, lower(k.name), k.name)::int as rk from k)
  select r.grp, r.rk, r.team_id, r.p, r.w, r.d, r.l, r.gf, r.ga, r.gd, r.pts,
    r.grp in (select dn.grp from done dn), x.t is not null, x.t
  from r left join lateral (
    select o.team_id as t from r o
    where r.hs and not r.wd and r.grp in (select dn.grp from done dn) and o.grp = r.grp and o.team_id <> r.team_id and not o.wd and o.pts = r.pts and o.pkeys = r.pkeys
      and not exists (select 1 from app.tiebreak_shootout z where z.season_id = p_season_id
        and ((z.winner_team_id = r.team_id and z.loser_team_id = o.team_id) or (z.winner_team_id = o.team_id and z.loser_team_id = r.team_id)))
    order by (o.rk < r.rk), abs(o.rk - r.rk) limit 1) x on true
  order by r.grp, r.rk
$$;

-- match_resolve as in 0023, but a group position never resolves to a withdrawn Team (the next Team takes its place).
create or replace function app.match_resolve(p_season_id uuid)
returns table (match_id uuid, home_team_id uuid, away_team_id uuid, home_src text, away_src text, home_resolved uuid, away_resolved uuid)
language plpgsql stable security definer set search_path = '' as $$
declare
  gmap jsonb;
  eff jsonb := '{}';
  prev jsonb;
  m app.match;
  w app.match;
  sides jsonb;
  fh uuid; fa uuid; eh uuid; ea uuid;
begin
  select coalesce(jsonb_object_agg(chr(64 + s.grp) || s.pos, s.team_id), '{}') into gmap
  from app.standings_calc(p_season_id) s where s.group_done and s.grp >= 1 and not exists (select 1 from app.team wt where wt.id = s.team_id and wt.status = 'withdrawn');
  for pass in 1..12 loop
    prev := eff;
    for m in select x.* from app.match x where x.season_id = p_season_id order by x.ord loop
      fh := m.home_team_id; fa := m.away_team_id;
      for i in 1..2 loop
        declare
          src text := case i when 1 then m.home_src else m.away_src end;
          got uuid;
          isrc boolean := false;
        begin
          if src ~ '^[A-Z][0-9]{1,2}$' then
            isrc := true; got := (gmap ->> src)::uuid;
          elsif src ~ '^Winner .' then
            isrc := true;
            select x.* into w from app.match x where x.season_id = p_season_id and x.stage = 'knockout'
              and x.label = substr(src, 8) and x.status = 'finished' limit 1;
            if found then
              sides := eff -> w.id::text;
              got := (sides ->> case when w.hg > w.ag then 'h' when w.ag > w.hg then 'a'
                when w.home_pens is not null then case when w.home_pens > w.away_pens then 'h' else 'a' end end)::uuid;
            end if;
          end if;
          if isrc then
            if i = 1 then fh := got; else fa := got; end if;
          end if;
        end;
      end loop;
      -- A frozen side (Match live or finished) is the stored Team; before that, the resolved one.
      eh := case when m.status <> 'scheduled' and m.home_team_id is not null then m.home_team_id else coalesce(fh, m.home_team_id) end;
      ea := case when m.status <> 'scheduled' and m.away_team_id is not null then m.away_team_id else coalesce(fa, m.away_team_id) end;
      eff := eff || jsonb_build_object(m.id::text, jsonb_build_object('h', eh, 'a', ea, 'fh', fh, 'fa', fa));
    end loop;
    exit when eff = prev;
  end loop;
  for m in select x.* from app.match x where x.season_id = p_season_id order by x.ord loop
    match_id := m.id; home_src := m.home_src; away_src := m.away_src;
    home_team_id := (eff -> m.id::text ->> 'h')::uuid; away_team_id := (eff -> m.id::text ->> 'a')::uuid;
    home_resolved := (eff -> m.id::text ->> 'fh')::uuid; away_resolved := (eff -> m.id::text ->> 'fa')::uuid;
    return next;
  end loop;
end $$;

-- withdraw_team as in 0071 with the forfeit rule: no results_void; its finished league and group Matches get forfeit_to; the knockout ties it is in are found after the
-- status change (a group label that resolved to it meets the next Team instead). Same signature, grants and refusals.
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
  forfeits int := 0;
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
      update app.team t set status = 'withdrawn' where t.id = x.id;
      select coalesce(array_agg(m.id), '{}') into ids from app.match m join app.match_resolve(x.season_id) q on q.match_id = m.id
      where m.season_id = x.season_id and m.status = 'scheduled' and m.stage <> 'knockout' and team_id in (q.home_team_id, q.away_team_id);
      delete from app.takeover_request y where y.match_id = any (ids);
      delete from app.match m where m.id = any (ids);
      -- Its finished league and group Matches become 3-0 forfeits to the opponent (the goals and cards stay); against a Team that is also withdrawn the real result stands.
      update app.match m set forfeit_to = case when o.s = 'withdrawn' then null else o.id end, version = m.version + 1
      from (select y.id as mid, z.id, z.status as s from app.match y join app.team z on z.id = case when y.home_team_id = x.id then y.away_team_id else y.home_team_id end
        where y.season_id = x.season_id and y.status = 'finished' and y.stage <> 'knockout' and x.id in (y.home_team_id, y.away_team_id)) o
      where m.id = o.mid and m.forfeit_to is distinct from case when o.s = 'withdrawn' then null else o.id end;
      select count(*) into forfeits from app.match m where m.season_id = x.season_id and m.status = 'finished' and m.stage <> 'knockout'
        and m.forfeit_to is not null and x.id in (m.home_team_id, m.away_team_id);
      -- Knockout ties with both sides known now (a group label that resolved to it now meets the next Team) go to the opponent.
      select coalesce(array_agg(m.id order by m.ord), '{}'), coalesce(array_agg(case when q.home_team_id = x.id then q.away_team_id else q.home_team_id end order by m.ord), '{}')
      into tie_ids, tie_wins from app.match m join app.match_resolve(x.season_id) q on q.match_id = m.id
      where m.season_id = x.season_id and m.status = 'scheduled' and m.stage = 'knockout' and x.id in (q.home_team_id, q.away_team_id)
        and q.home_team_id is not null and q.away_team_id is not null
        and not exists (select 1 from app.team o where o.status = 'withdrawn' and o.id = case when q.home_team_id = x.id then q.away_team_id else q.home_team_id end);
      for i in 1..cardinality(tie_ids) loop
        perform app.walkover_step(tie_ids[i], tie_wins[i]);
        walkovers := walkovers + 1;
      end loop;
      for k in select m.id, coalesce(q.home_team_id, q.away_team_id) as w from app.match m join app.match_resolve(x.season_id) q on q.match_id = m.id
        cross join lateral (select case when q.home_team_id is null then m.home_src else m.away_src end as src) l
        where m.season_id = x.season_id and m.status = 'scheduled' and m.stage = 'knockout' and (q.home_team_id is null) <> (q.away_team_id is null)
          and l.src ~ '^[A-Z][0-9]{1,2}$'
          and exists (select 1 from app.standings_calc(x.season_id) s where s.group_done and s.grp = ascii(l.src) - 64)
          and not exists (select 1 from app.standings_calc(x.season_id) s where s.grp = ascii(l.src) - 64 and s.pos = substr(l.src, 2)::int and not exists (select 1 from app.team w where w.id = s.team_id and w.status = 'withdrawn'))
          and not exists (select 1 from app.team o where o.status = 'withdrawn' and o.id = coalesce(q.home_team_id, q.away_team_id)) order by m.ord loop
        perform app.walkover_step(k.id, k.w);
        walkovers := walkovers + 1;
      end loop;
      -- A side already frozen in a started knockout Match must not now resolve to another Team.
      if exists (select 1 from app.match m join app.match_resolve(x.season_id) q on q.match_id = m.id where m.season_id = x.season_id and m.status <> 'scheduled'
          and ((m.home_team_id is not null and m.home_team_id is distinct from q.home_resolved) or (m.away_team_id is not null and m.away_team_id is distinct from q.away_resolved))) then
        raise exception 'downstream_started';
      end if;
      r := jsonb_build_object('ok', true, 'code', null, 'message', format('Withdrawn. %s Fixtures cancelled, %s results now 3–0 forfeits, %s walkovers.', cardinality(ids), forfeits, walkovers));
    exception when raise_exception then
      if sqlerrm <> 'downstream_started' then raise; end if;
      r := jsonb_build_object('ok', false, 'code', 'downstream_started', 'message', 'This can''t change: the next round has already started.');
    end;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- season_top_scorers as in 0071 without the void exclusion: a withdrawn Team's players stay (the app greys them out from the Team's status).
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
    group by app.player_root(e.player_id)) g
$$;

-- public_page as in 0075 without the void flags: a withdrawn Team's Matches show as played, with forfeit_to; standings and scorers carry `withdrawn`.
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
        'home_src', r.home_src, 'away_src', r.away_src, 'kick_off', m.kick_off, 'status', m.status, 'hg', m.hg, 'ag', m.ag,
        'home_pens', m.home_pens, 'away_pens', m.away_pens, 'walkover', m.walkover,
        'forfeit_to', m.forfeit_to) order by m.ord), '[]')
      from app.match m join app.match_resolve(s.id) r on r.match_id = m.id
      where m.season_id = s.id) end,
    'standings', (select coalesce(jsonb_agg(jsonb_build_object('grp', c.grp, 'pos', c.pos, 'team', c.team_id, 'p', c.p, 'w', c.w, 'd', c.d, 'l', c.l,
        'gf', c.gf, 'ga', c.ga, 'gd', c.gd, 'pts', c.pts, 'provisional', c.provisional, 'withdrawn', (select t.status = 'withdrawn' from app.team t where t.id = c.team_id)) order by c.grp, c.pos), '[]')
      from app.standings_calc(s.id) c),
    -- As season_top_scorers (0071), without its Organiser check; the top 30.
    'scorers', (select coalesce(jsonb_agg(jsonb_build_object('name', app.public_name(g.pid, s.id), 'team', g.team_id, 'goals', g.goals, 'withdrawn', (select t.status = 'withdrawn' from app.team t where t.id = g.team_id))
        order by g.goals desc, g.pid), '[]')
      from (select coalesce((select y.player_id from app.squad_entry y join app.team m on m.id = y.team_id
            where m.season_id = s.id and app.player_root(y.player_id) = h.root order by y.created_at desc, y.player_id limit 1), h.root) as pid,
          h.team_id, h.goals
        from (select app.player_root(e.player_id) as root, (array_agg(e.team_id order by e.entered_at desc))[1] as team_id, count(*)::int as goals
          from app.match_event e
          where e.season_id = s.id and e.kind = 'goal' and e.deleted_at is null and e.player_id is not null and not e.own_goal
          group by app.player_root(e.player_id)) h
        order by h.goals desc, h.root limit 30) g),
    'events', case when s.fixtures_published_at is null then '[]'::jsonb else (select coalesce(jsonb_agg(jsonb_build_object(
        'match_id', e.match_id, 'kind', e.kind, 'card', e.card, 'own_goal', e.own_goal, 'minute', e.minute, 'team', e.team_id,
        'name', app.public_name(e.player_id, s.id)) order by e.match_id, e.minute, e.entered_at), '[]')
      from app.match_event e where e.season_id = s.id and e.kind in ('goal', 'card') and e.deleted_at is null) end);
end $$;

-- Backfill: a Team withdrawn with void results (0071) gets forfeit_to on its finished league and group Matches (not against another withdrawn Team); then the flag goes.
update app.match m set forfeit_to = o.id, version = m.version + 1
from app.team x join lateral (select y.id as mid, z.id from app.match y join app.team z on z.id = case when y.home_team_id = x.id then y.away_team_id else y.home_team_id end
    where y.season_id = x.season_id and y.status = 'finished' and y.stage <> 'knockout' and x.id in (y.home_team_id, y.away_team_id) and z.status <> 'withdrawn') o on true
where x.status = 'withdrawn' and x.results_void and m.id = o.mid and m.forfeit_to is null;
update app.team set results_void = false where results_void;

