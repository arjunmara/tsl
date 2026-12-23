-- 0069_scorer_pack_live.sql: a Scorer phone can brand a goal of a live Match (FT-1).
-- app.scorer_pack(match_id) (0068) answered only for finished Matches; now also for a live one the phone holds or held, so the console's "Share goal" works mid-Match.
-- Same keys, no new data. app.scored_matches is unchanged (finished Matches only). Safe to run twice.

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
  where m.id = p_match_id and m.status in ('live', 'finished')
    and exists (select 1 from app.match_scorer w where w.match_id = m.id and w.user_id = auth.uid())
    and exists (select 1 from app.scorer_device d where d.user_id = auth.uid() and d.season_id = m.season_id and d.status = 'approved')
$$;

revoke all on function app.scorer_pack(uuid) from public, anon, authenticated;
grant execute on function app.scorer_pack(uuid) to anon, authenticated;
