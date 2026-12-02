-- 0065_deliver_template_design.sql: the founder delivers a saved design from /admin/templates (TB-3).
-- app.template_requests(): platform admins get every custom Template request, newest first:
--   [{tournament_id, tournament_name, brief, status, template_key, requested_at, delivered_at}]; everyone else []. No Organiser personal data.
-- app.deliver_template_design(command_id, tournament_id, key): platform admins only (else not_authorized; same skeleton as save_template_design, 0063).
--   key must name a saved app.template_design (else design_missing); the Tournament needs the custom_template entitlement and a request row (else not_entitled).
--   Sets status delivered, template_key and delivered_at (kept on re-delivery); logged with the reason "Custom template delivered". A second key replaces the first.
-- app.deliver_custom_template (service role, 0058) stays for hand-written files.
-- The founder applies this in the Supabase SQL Editor as `postgres` after 0064: test first, then live. Safe to run twice.

create or replace function app.template_requests() returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when app.is_platform_admin() then coalesce((select jsonb_agg(jsonb_build_object('tournament_id', c.tournament_id, 'tournament_name', t.name,
    'brief', c.brief, 'status', c.status, 'template_key', c.template_key, 'requested_at', c.requested_at, 'delivered_at', c.delivered_at)
    order by c.requested_at desc, c.tournament_id) from app.custom_template c join app.tournament t on t.id = c.tournament_id), '[]'::jsonb) else '[]'::jsonb end
$$;

create or replace function app.deliver_template_design(command_id uuid, tournament_id uuid, key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'deliver_template_design', '{}'::jsonb);
  r jsonb;
begin
  -- authorize knows no platform action: for a verified account it says not_authorized, which the platform list overrides.
  if denied is null or denied = 'not_authorized' then
    denied := case when app.is_platform_admin() then null else 'not_authorized' end;
  end if;
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  if key is null or not exists (select 1 from app.template_design d where d.key = key) then
    r := jsonb_build_object('ok', false, 'code', 'design_missing', 'message', 'That design no longer exists.');
  elsif not exists (select 1 from app.entitlement e where e.tournament_id = tournament_id and e.kind = 'custom_template' and e.season_id is null)
    or not exists (select 1 from app.custom_template c where c.tournament_id = tournament_id) then
    r := jsonb_build_object('ok', false, 'code', 'not_entitled', 'message', 'That tournament has not bought a custom template.');
  else
    perform set_config('app.reason', 'Custom template delivered', true);
    update app.custom_template c set status = 'delivered', template_key = key, delivered_at = coalesce(c.delivered_at, now()), version = c.version + 1
      where c.tournament_id = tournament_id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Design delivered.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

revoke all on function app.template_requests(), app.deliver_template_design(uuid, uuid, text) from public, anon, authenticated;
grant execute on function app.template_requests(), app.deliver_template_design(uuid, uuid, text) to authenticated;
