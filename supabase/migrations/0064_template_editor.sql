-- 0064_template_editor.sql: the founder's Template editor (TB-2).
-- app.am_platform_admin(): true when the signed-in user is a platform admin (the app asks, so non-admins see "unavailable" instead of an editor that fails on save).
--   Granted to authenticated, not anon; reads nothing but the caller's own row.
-- app.is_asset_member(object_name): re-created so a first folder `platform` is allowed for platform admins (template backgrounds,
--   tournament-assets/platform/backgrounds/<uuid>.webp). Every Tournament-folder rule is unchanged; the storage policies from 0004 use this helper as they are.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

create or replace function app.am_platform_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select app.is_platform_admin()
$$;
revoke all on function app.am_platform_admin() from public, anon, authenticated;
grant execute on function app.am_platform_admin() to authenticated;

create or replace function app.is_asset_member(object_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select case when f = 'platform' then app.is_platform_admin() else app.is_member(f::uuid) end
                   from (select (storage.foldername(object_name))[1] f) x
                   where f = 'platform' or f ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'), false)
$$;
revoke all on function app.is_asset_member(text) from public, anon, authenticated;
grant execute on function app.is_asset_member(text) to authenticated;
