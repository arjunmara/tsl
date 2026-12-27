-- 0085_matchday_team_updates.sql: an Organiser completes a Team when it arrives (a Team from afar brings its papers on the day).
-- * submit_team: an Organiser may send a Team whose Players still need documents, so it can be approved, drawn and the Season started.
--   A Team manager's own link still needs a type, number and scan for every Player.
-- * set_team_profile: an Organiser may also change the logo and contacts after the start (new action edit_profile). A Registration link
--   still acts under edit_team, so it stays closed after the start, the deadline and approval. Name, code and kit colour stay fixed.
-- * verify_eligibility: allowed after the start, so a document added on the day is checked and its scan deleted.
-- Apply after 0084; works with older app versions. The founder applies this in the Supabase SQL Editor as `postgres`: test first, then
-- live. Safe to run twice. After running 0083 or an earlier file again, run this one again: 0083 puts back the older functions.

insert into app.season_action (action, status) values ('edit_profile', 'setup'), ('edit_profile', 'registration'), ('edit_profile', 'started'),
  ('verify_eligibility', 'started') on conflict do nothing;

-- As in 0083, except the action an Organiser acts under.
create or replace function app.set_team_profile(command_id uuid, team_id uuid, logo_path text default null, phone text default null, email text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, case when app.granted_team() is null then 'edit_profile' else 'edit_team' end, jsonb_build_object('team_id', team_id));
  r jsonb;
  x app.team;
  ph text := btrim(phone);
  em text := btrim(email);
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into x from app.team t where t.id = team_id for update;
  if ph <> '' and ph !~ '^\+?[0-9]([ -]?[0-9]){5,18}$' then
    r := jsonb_build_object('ok', false, 'code', 'contact_invalid', 'message', 'Phone number must be 6 to 19 digits.');
  elsif em <> '' and (em !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' or char_length(em) > 254) then
    r := jsonb_build_object('ok', false, 'code', 'contact_email_invalid', 'message', 'The email address is not valid.');
  elsif (ph = '' or em = '') and coalesce(nullif(coalesce(ph, x.contact_phone), ''), nullif(coalesce(em, x.contact_email), '')) is null then
    r := jsonb_build_object('ok', false, 'code', 'contact_required', 'message', 'A Team needs a phone number or an email.');
  elsif logo_path is not null and (logo_path !~ ('^' || x.tournament_id || '/' || x.id || '/[0-9a-f-]{36}\.webp$')
      or not exists (select 1 from storage.objects o where o.bucket_id = 'team-logos' and o.name = logo_path)) then
    r := jsonb_build_object('ok', false, 'code', 'logo_invalid', 'message', 'The logo was not uploaded.');
  else
    update app.team t set logo_path = coalesce(logo_path, x.logo_path),
      contact_phone = nullif(coalesce(ph, x.contact_phone), ''), contact_email = nullif(coalesce(em, x.contact_email), ''),
      -- Still marks a Team that registered itself, and follows its contact so the Teams list never shows an old number.
      applied_contact = case when x.applied_contact is not null then coalesce(nullif(coalesce(ph, x.contact_phone), ''), nullif(coalesce(em, x.contact_email), ''), x.applied_contact) end
      where t.id = x.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Team updated.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- As in 0083, except that only a Team manager needs every document first.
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
        and (d.scan_path is not null or d.verified_at is not null))) then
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
