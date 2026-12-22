-- 0084_deleted_team_logos.sql: a deleted Team's logos go on the next hourly delete-scans run, like its other files (FT-18).
-- logos_to_delete, as in 0083, no longer waits a day when the Team whose folder the logo is in is gone. A logo another Team still uses
-- (a returning Team of the next Season) stays. The delete-scans function doesn't change: 0083's version is enough.
-- Apply after 0083, and again after running 0083 again. The founder applies this in the Supabase SQL Editor as `postgres`. Safe to run twice.

create or replace function app.logos_to_delete(p_limit int default 500) returns setof text
language sql stable security definer set search_path = '' as $$
  select o.name from storage.objects o
  where o.bucket_id = 'team-logos' and not exists (select 1 from app.team t where t.logo_path = o.name)
    and (o.created_at < now() - interval '1 day' or not exists (select 1 from app.team t where t.id::text = split_part(o.name, '/', 2)))
  order by o.created_at, o.name
  limit p_limit
$$;
revoke all on function app.logos_to_delete(int) from public, anon, authenticated;
grant execute on function app.logos_to_delete(int) to service_role;
