-- 0059_scene_resets_with_on_air.sql (UX-4): a manual scene belongs to the Match it was picked on.
-- Changing the On-air Match clears scene_override and scene_stamp, so the Overlay goes back to Auto for the new Match.
-- Before this, two Matches both at period 0 shared the stamp, and a "Starting soon" picked on one held the next.
-- Apply on tsl-test first, then live; safe to run twice. Changes no data and no other function.

create or replace function app.live_state_scene_reset() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.on_air_match_id is distinct from old.on_air_match_id then
    new.scene_override := null;
    new.scene_stamp := null;
  end if;
  return new;
end $$;

revoke all on function app.live_state_scene_reset() from public, anon, authenticated;

create or replace trigger scene_reset before update on app.live_state
  for each row execute function app.live_state_scene_reset();
