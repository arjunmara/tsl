-- 0086_emis_no_scan.sql: a Team manager may send a Team whose Players have an EMIS number without a scan, for now: the Organiser checks the
-- number by hand on the government website. Every other document type still needs its scan.
-- Apply after 0085; works with older app versions. The founder applies this in the Supabase SQL Editor as `postgres`: test first, then
-- live. Safe to run twice. After running 0085 or an earlier file again, run this one again. To ask for the scan again, run 0085 again.

-- As in 0085, except that an EMIS number needs no scan.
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
  elsif manager and exists (select 1 from app.squad_entry e where e.team_id = x.id and not exists (
      select 1 from app.eligibility_record d where d.player_id = e.player_id and d.season_id = x.season_id
        and d.document_type is not null and d.document_number is not null
        and (d.document_type = 'emis' or d.scan_path is not null or d.verified_at is not null))) then
    r := jsonb_build_object('ok', false, 'code', 'documents_missing', 'message', 'Every Player needs a document before the Team is sent.');
  elsif manager and x.status <> 'submitted' and x.logo_path is null then
    r := jsonb_build_object('ok', false, 'code', 'logo_missing', 'message', 'Add the Team logo before sending the Team.');
  elsif manager and x.status <> 'submitted' and x.contact_phone is null and x.contact_email is null then
    r := jsonb_build_object('ok', false, 'code', 'contact_missing', 'message', 'Add a phone number or an email before sending the Team.');
  elsif x.status = 'submitted' then
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Already sent for review.');
  else
    update app.team t set status = 'submitted' where t.id = x.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Sent for review.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;
