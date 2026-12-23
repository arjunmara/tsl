-- 0070_release_scoring.sql: the holder lets go of scoring of a Match that has not started (FT-3).
-- The console sends it when its holder leaves a scheduled Match, so a phone that only looked does not block the real Scorer.
-- Same authorization as take_scoring. Not the holder, or a live or finished Match: ok, nothing changes. scoring_prev and the version are untouched.
-- Safe to run twice.

create or replace function app.release_scoring(command_id uuid, season_id uuid, match_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'take_scoring', jsonb_build_object('season_id', season_id));
  r jsonb;
  m app.match;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into m from app.match x where x.id = match_id and x.season_id = season_id for update;
  if not found then
    r := jsonb_build_object('ok', false, 'code', 'match_missing', 'message', 'That Match no longer exists.');
  elsif m.scoring_device is distinct from actor then
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Not scoring this match.');
  elsif m.status <> 'scheduled' then
    -- Not a refusal: a release queued just before kick-off (or sent from another tab) must not show the user a hand-back. Nothing changes.
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'This Match has started, so scoring stays with this phone.');
  else
    update app.match x set scoring_device = null where x.id = m.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Scoring released.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

revoke all on function app.release_scoring(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function app.release_scoring(uuid, uuid, uuid) to authenticated;
