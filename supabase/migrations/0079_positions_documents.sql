-- 0079_positions_documents.sql: Player positions, and a document for every Player before a Team is sent (FT-11).
-- squad_entry.positions: the positions a Player plays for this Team, any of GK (Goalkeeper), DF (Defender), MF (Midfielder) and
-- FW (Forward), none to all four; set by set_positions, which a Team manager (grant) or an Organiser may send whenever they may
-- edit the Squad (Season action edit_squad). submit_team now refuses documents_missing until every Player in the Squad has an
-- eligibility record for the Season with a document type and number, and, when a Team manager sends it, a scan (or the record is
-- already verified: verifying deletes the scan). An Organiser sending a paper sheet needs no scan. Same signatures as before.
-- The founder applies this in the Supabase SQL Editor as `postgres`: tsl-test first. Safe to run twice.

alter table app.squad_entry add column if not exists positions text[] not null default '{}';
alter table app.squad_entry drop constraint if exists squad_entry_positions_check;
alter table app.squad_entry add constraint squad_entry_positions_check
  check (positions <@ array['GK', 'DF', 'MF', 'FW']::text[] and cardinality(positions) <= 4);

-- set_positions: replaces the Player's positions in this Team (duplicates dropped, kept in GK, DF, MF, FW order).
create or replace function app.set_positions(command_id uuid, team_id uuid, player_id uuid, positions text[], confirmed boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'edit_squad', jsonb_build_object('team_id', team_id, 'confirmed', confirmed));
  r jsonb;
  p text[] := array(select x from unnest(array['GK', 'DF', 'MF', 'FW']) with ordinality o(x, i) where x = any(coalesce(positions, '{}')) order by i);
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  if positions is null or not (positions <@ array['GK', 'DF', 'MF', 'FW']::text[]) then
    r := jsonb_build_object('ok', false, 'code', 'positions_invalid', 'message', 'Choose from Goalkeeper, Defender, Midfielder and Forward.');
  elsif not exists (select 1 from app.squad_entry e where e.team_id = team_id and e.player_id = player_id) then
    r := jsonb_build_object('ok', false, 'code', 'player_missing', 'message', 'That Player is not in this Team.');
  else
    update app.squad_entry e set positions = p where e.team_id = team_id and e.player_id = player_id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Positions saved.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

revoke all on function app.set_positions(uuid, uuid, uuid, text[], boolean) from public, anon, authenticated;
grant execute on function app.set_positions(uuid, uuid, uuid, text[], boolean) to authenticated;

-- submit_team: as in 0077, plus documents_missing after the Line-up rules.
create or replace function app.submit_team(command_id uuid, team_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'submit_team', jsonb_build_object('team_id', team_id));
  r jsonb;
  x app.team;
  why text[];
  txt text;
  manager boolean;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into x from app.team t where t.id = team_id for update;
  manager := app.granted_team() is not distinct from x.id;
  select s.rules into txt from app.season s where s.id = x.season_id;
  why := app.lineup_violations(x.season_id, jsonb_build_object('complete', true,
    'players', coalesce((select jsonb_agg(e.player_id) from app.squad_entry e where e.team_id = x.id), '[]'::jsonb),
    'staff', coalesce((select jsonb_agg(s.role) from app.staff s where s.team_id = x.id), '[]'::jsonb)));
  if x.status = 'approved' then
    r := jsonb_build_object('ok', false, 'code', 'team_approved', 'message', 'This Team is already approved.');
  elsif manager and coalesce(btrim(txt), '') <> '' and (select a.terms from app.terms_acceptance a
      where a.team_id = x.id order by a.signed_at desc, a.id limit 1) is distinct from txt then
    r := jsonb_build_object('ok', false, 'code', 'terms_unsigned', 'message', 'Agree to the terms and sign before sending the Team.');
  elsif cardinality(why) > 0 then
    r := jsonb_build_object('ok', false, 'code', 'lineup_violation', 'message', array_to_string(why, ' '));
  elsif exists (select 1 from app.squad_entry e where e.team_id = x.id and not exists (
      select 1 from app.eligibility_record d where d.player_id = e.player_id and d.season_id = x.season_id
        and d.document_type is not null and d.document_number is not null
        and (d.scan_path is not null or d.verified_at is not null or not manager))) then
    r := jsonb_build_object('ok', false, 'code', 'documents_missing', 'message', 'Every Player needs a document before the Team is sent.');
  elsif x.status = 'submitted' then
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Already sent for review.');
  else
    update app.team t set status = 'submitted' where t.id = x.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Sent for review.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;
