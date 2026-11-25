-- 0058_deliver_custom_template.sql: a delivered custom Template becomes a sixth choice (Story 8.8, FR-41).
-- app.deliver_custom_template(tournament_id, template_key): the founder marks a Tournament's request delivered from the SQL Editor (or the service role): status
--   'delivered', template_key, delivered_at. It needs the Tournament-level custom_template entitlement (0057) and a request row; otherwise it answers
--   not_entitled and writes nothing. The change is in the Activity log (the 0057 trigger). Execute for service_role and postgres only: no client role can call it.
-- app.tournament.template: the check now also accepts 'custom'.
-- app.set_template (newest version, 0040 + this): 'custom' is accepted only when that Tournament's request is delivered, else template_unavailable
--   (another Tournament's delivery never counts). A member reads the key from app.custom_template (RLS, 0057).
-- The founder applies this in the Supabase SQL Editor as `postgres` after 0057: test first, then live. Safe to run twice.

alter table app.tournament drop constraint if exists tournament_template_check;
alter table app.tournament add constraint tournament_template_check check (template in ('classic', 'split', 'minimal', 'gradient', 'spotlight', 'custom'));

create or replace function app.deliver_custom_template(p_tournament_id uuid, p_template_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if p_template_key is null or p_template_key !~ '^[a-z0-9][a-z0-9_-]{0,39}$' then
    return jsonb_build_object('ok', false, 'code', 'key_invalid');
  end if;
  if not exists (select 1 from app.entitlement e where e.tournament_id = p_tournament_id and e.kind = 'custom_template' and e.season_id is null)
    or not exists (select 1 from app.custom_template c where c.tournament_id = p_tournament_id) then
    return jsonb_build_object('ok', false, 'code', 'not_entitled');
  end if;
  perform set_config('app.reason', 'Custom template delivered', true);
  update app.custom_template c set status = 'delivered', template_key = p_template_key, delivered_at = coalesce(c.delivered_at, now()), version = c.version + 1
    where c.tournament_id = p_tournament_id;
  return jsonb_build_object('ok', true, 'code', null);
end $$;

revoke all on function app.deliver_custom_template(uuid, text) from public, anon, authenticated;
grant execute on function app.deliver_custom_template(uuid, text) to service_role;

create or replace function app.set_template(command_id uuid, tournament_id uuid, template text, expected_version int)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'set_template', jsonb_build_object('tournament_id', tournament_id));
  r jsonb;
  cur app.tournament;
  who text;
  who_at timestamptz;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into cur from app.tournament x where x.id = tournament_id for update;
  if template is null or template not in ('classic', 'split', 'minimal', 'gradient', 'spotlight', 'custom') then
    r := jsonb_build_object('ok', false, 'code', 'template_invalid', 'message', 'That template doesn''t exist.');
  elsif template = 'custom' and not exists (select 1 from app.custom_template c where c.tournament_id = tournament_id and c.status = 'delivered' and c.template_key is not null) then
    r := jsonb_build_object('ok', false, 'code', 'template_unavailable', 'message', 'That template isn''t available.');
  elsif cur.version is distinct from expected_version then
    select coalesce(split_part(u.email, '@', 1), ''), l.at into who, who_at
    from app.activity_log l left join auth.users u on u.id = l.actor
    where l.tournament_id = cur.id order by l.id desc limit 1;
    r := jsonb_build_object('ok', false, 'code', 'version_conflict', 'message', 'Someone else changed this first.',
      'conflict', jsonb_build_object('current_version', cur.version, 'current', jsonb_build_object('template', cur.template),
        'changed_by', coalesce(who, ''), 'changed_at', coalesce(who_at, now())));
  else
    update app.tournament x set template = template, version = x.version + 1 where x.id = cur.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Template saved.', 'version', cur.version + 1);
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

revoke all on function app.set_template(uuid, uuid, text, int) from public, anon, authenticated;
grant execute on function app.set_template(uuid, uuid, text, int) to authenticated;
