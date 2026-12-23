-- 0053_season_paid.sql: whether a Season is on the Paid tier (Story 8.2).
-- app.season_paid(season): true or false for a member of the Season's Tournament, null for anyone else (and for an unknown Season). It only asks
--   app.season_allows(season, 'overlay'), the one place the Paid decision is made. Graphics read it to show or drop the "Made with" mark.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

create or replace function app.season_paid(p_season_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select app.season_allows(s.id, 'overlay') is null from app.season s where s.id = p_season_id and app.is_member(s.tournament_id)
$$;
revoke all on function app.season_paid(uuid) from public, anon, authenticated;
grant execute on function app.season_paid(uuid) to authenticated;
