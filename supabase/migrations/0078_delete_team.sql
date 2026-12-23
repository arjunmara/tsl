-- 0078_delete_team.sql: an Organiser deletes a Team added by mistake (a typo, a wrong email invite) while the Season is in setup or
-- registration (FT-11). Only an empty Team can go: anything that points at it (a Player or Staff entry, a Draw slot, a Match, a later
-- Season's returning Team, a signed acceptance) refuses with team_not_empty, so no registration data is ever deleted with it; such a Team
-- is withdrawn instead. Its Registration links and the grants made from them go with it. The founder applies this in the Supabase SQL
-- Editor as `postgres`: test first, then live. Safe to run twice.

insert into app.season_action (action, status) values ('delete_team', 'setup'), ('delete_team', 'registration') on conflict do nothing;

create or replace function app.delete_team(command_id uuid, team_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  -- authorize: an Organiser of the Team's Tournament, the Season in setup or registration. A withdrawn
  -- Team (team_withdrawn) can go too: withdrawing a typo was the only way to clear it before.
  denied text := app.authorize(actor, 'delete_team', jsonb_build_object('team_id', team_id));
  r jsonb;
begin
  -- A resent delete finds no Team: it gets its stored answer, not the not_authorized a missing Team gives.
  select c.result into r from app.command_result c where c.actor = actor and c.command_id = command_id and c.result is not null;
  if r is not null then return r; end if;
  if denied is not null and denied <> 'team_withdrawn' then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  if exists (select 1 from app.terms_acceptance a where a.team_id = team_id) then -- cascades, so checked here
    r := jsonb_build_object('ok', false, 'code', 'team_not_empty', 'message', 'This Team already has registration details. Withdraw it instead.');
  else
    begin
      delete from app.registration_grant g where g.team_id = team_id;
      delete from app.registration_link l where l.team_id = team_id;
      delete from app.team x where x.id = team_id;
      r := jsonb_build_object('ok', true, 'code', null, 'message', 'Team deleted.');
    exception when foreign_key_violation then
      r := jsonb_build_object('ok', false, 'code', 'team_not_empty', 'message', 'This Team already has registration details. Withdraw it instead.');
    end;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

revoke all on function app.delete_team(uuid, uuid) from public, anon, authenticated;
grant execute on function app.delete_team(uuid, uuid) to authenticated;
