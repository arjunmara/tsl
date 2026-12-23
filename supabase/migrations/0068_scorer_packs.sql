-- 0068_scorer_packs.sql: Scorer phones see the Post-match packs of the Matches they scored (SC-1, FR-3).
-- app.match_scorer records every phone that ever held scoring of a Match (take, hand-over, take-over), filled by a trigger on app.match.scoring_device and
--   backfilled once from the current holder and scoring_prev. No client policy: phones read it only through the two functions below.
-- app.scorer_pack(match_id): for a finished Match, to a phone that held it and is still an approved Scorer phone of the Season, exactly what the pack needs:
--   {tournament {id, name, logo_path, brand_primary, brand_secondary, template, delivered}, season {id, venue, paid}, sponsors [{id, caption, logo_path, ad_paths}],
--   design {layout, background_path} or null}. Anyone else (an Organiser too: they use the normal reads) gets null. No emails, names, payments or photos.
-- app.scored_matches(season_id): the approved phone's finished scored Matches, newest first [{match_id, round, label, home_code, away_code, hg, ag, at}]; else [].
-- (0029's app.scorer_matches, the Matches a phone can score now, is unchanged.) Safe to run twice.

create table if not exists app.match_scorer (
  match_id uuid not null references app.match (id) on delete cascade,
  user_id uuid not null,
  first_at timestamptz not null default now(),
  primary key (match_id, user_id)
);
alter table app.match_scorer enable row level security;
revoke all on app.match_scorer from public, anon, authenticated;

create or replace function app.match_scorer_record() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.scoring_device is not null then
    insert into app.match_scorer (match_id, user_id) values (new.id, new.scoring_device) on conflict do nothing;
  end if;
  return new;
end $$;

drop trigger if exists match_scorer_record on app.match;
create trigger match_scorer_record after insert or update of scoring_device on app.match
  for each row execute function app.match_scorer_record();

-- Backfill (again on a second run: on conflict do nothing).
insert into app.match_scorer (match_id, user_id)
select m.id, m.scoring_device from app.match m where m.scoring_device is not null
union select m.id, m.scoring_prev_device from app.match m where m.scoring_prev_device is not null
union select m.id, (e ->> 'device')::uuid from app.match m, jsonb_array_elements(m.scoring_prev) e where e ->> 'device' is not null
on conflict do nothing;

create or replace function app.scorer_pack(p_match_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'tournament', jsonb_build_object('id', t.id, 'name', t.name, 'logo_path', t.logo_path, 'brand_primary', t.brand_primary,
      'brand_secondary', t.brand_secondary, 'template', t.template, 'delivered', c.template_key),
    'season', jsonb_build_object('id', s.id, 'venue', s.venue, 'paid', app.season_allows(s.id, 'overlay') is null),
    'sponsors', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'caption', x.caption, 'logo_path', x.logo_path, 'ad_paths', x.ad_paths)
        order by x.sort, x.created_at, x.id) from app.sponsor x where x.season_id = s.id), '[]'::jsonb),
    'design', (select jsonb_build_object('layout', d.layout, 'background_path', d.background_path) from app.template_design d where d.key = c.template_key))
  from app.match m
  join app.season s on s.id = m.season_id
  join app.tournament t on t.id = m.tournament_id
  left join app.custom_template c on c.tournament_id = t.id and c.status = 'delivered'
  where m.id = p_match_id and m.status = 'finished'
    and exists (select 1 from app.match_scorer w where w.match_id = m.id and w.user_id = auth.uid())
    and exists (select 1 from app.scorer_device d where d.user_id = auth.uid() and d.season_id = m.season_id and d.status = 'approved')
$$;

create or replace function app.scored_matches(p_season_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('match_id', m.id, 'round', m.round, 'label', m.label, 'home_code', h.code, 'away_code', a.code,
      'hg', m.hg, 'ag', m.ag, 'at', m.kick_off) order by m.kick_off desc nulls last, m.ord desc), '[]'::jsonb)
  from app.match m
  join app.match_resolve(p_season_id) r on r.match_id = m.id
  left join app.team h on h.id = r.home_team_id
  left join app.team a on a.id = r.away_team_id
  where m.season_id = p_season_id and m.status = 'finished'
    and exists (select 1 from app.match_scorer w where w.match_id = m.id and w.user_id = auth.uid())
    and exists (select 1 from app.scorer_device d where d.user_id = auth.uid() and d.season_id = p_season_id and d.status = 'approved')
$$;

revoke all on function app.match_scorer_record(), app.scorer_pack(uuid), app.scored_matches(uuid) from public, anon, authenticated;
grant execute on function app.scorer_pack(uuid), app.scored_matches(uuid) to anon, authenticated;
