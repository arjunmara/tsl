-- 0067_rotate_overlay_key.sql: an Organiser makes a new Overlay link (OV-1).
-- app.rotate_overlay_key(command_id, tournament_id): Organisers of the Tournament only (a Scorer phone and anon are refused by app.authorize,
--   which already knows no Tournament action for them, so 0060's authorize stays as it is).
--   Sets a new key with the 0046 generator, sends {} on the old topic so a page on the old link goes blank, then sends the current state on the
--   new topic even when unchanged. Logged in the Activity log with the reason "Overlay link replaced"; the key is never written there.
--   The app reads the new key through app.overlay_link as before.
-- The founder applies this in the Supabase SQL Editor as `postgres` after 0066: test first, then live. Safe to run twice.
create or replace function app.rotate_overlay_key(command_id uuid, tournament_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'rotate_overlay_key', jsonb_build_object('tournament_id', tournament_id));
  r jsonb;
  old_key text;
  new_key text;
  st jsonb;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  select o.key into old_key from app.overlay_state o where o.tournament_id = tournament_id for update;
  if not found then
    r := jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'That tournament has no Overlay link.');
  else
    new_key := translate(rtrim(encode(decode(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '='), '+/', '-_');
    update app.overlay_state o set key = new_key, updated_at = now() where o.tournament_id = tournament_id;
    perform app.overlay_refresh(tournament_id);
    select o.state into st from app.overlay_state o where o.tournament_id = tournament_id;
    -- Each send on its own: a failure on the old topic must not stop the new one.
    begin
      perform realtime.send('{}'::jsonb, 'state', 'overlay:' || old_key, false);
    exception when others then
      null;
    end;
    begin
      perform realtime.send(st, 'state', 'overlay:' || new_key, false);
    exception when others then
      null;
    end;
    -- Logged by hand: a row trigger would copy the key into the Activity log.
    insert into app.activity_log (tournament_id, actor, command_id, table_name, op, reason)
    values (tournament_id, actor, command_id, 'overlay_state', 'update', 'Overlay link replaced');
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'New Overlay link made.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;
revoke all on function app.rotate_overlay_key(uuid, uuid) from public, anon, authenticated;
grant execute on function app.rotate_overlay_key(uuid, uuid) to authenticated;
