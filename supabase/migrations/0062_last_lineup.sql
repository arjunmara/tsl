-- 0062_last_lineup.sql (LINEUP-1): app.console_match as in 0060, plus per Team last_lineup = {starters, bench, kit_colour, match_label}: the Team's
-- latest confirmed line-up in another Match (by confirmed_at), else its returning_from Team's; match_label is that Match's round and the opponent's
-- code ("QF · ISM"); null when there is none. Same signature, callers and grants as 0060; no personal fields. Safe to run twice.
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

