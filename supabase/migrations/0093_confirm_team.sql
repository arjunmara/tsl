-- 0093_confirm_team.sql: a Team that has only agreed to play can be drawn now and registered later.
-- app.confirm_team makes a Team approved without a Squad, so the Draw, Fixtures, tables and public page take it as they are, and marks it
-- squad_state 'due'. Its manager's link keeps working (authorize): sending the Squad makes it 'sent', approve_team makes every check it always
-- made and clears the mark, and return_team puts it back to 'due' without taking it out of the Draw. Null: nothing owed. A Team that never
-- comes is withdrawn: walkovers, as before (0071). squad_state means something only while status is 'approved'.
-- authorize as in 0060, approve_team as in 0043, return_team as in 0017 and submit_team as in 0086, except for that.
-- The founder applies this in the Supabase SQL Editor as `postgres`, after 0092 and before the app change goes out. Safe to run twice.
-- Works with older app versions. After running one of those files again, run this one again.

alter table app.team add column if not exists squad_state text;
alter table app.team drop constraint if exists team_squad_state_check;
alter table app.team add constraint team_squad_state_check check (squad_state in ('due', 'sent'));

create or replace function app.confirm_team(command_id uuid, team_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'review_team', jsonb_build_object('team_id', team_id));
  r jsonb;
  x app.team;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into x from app.team t where t.id = team_id for update;
  if x.status = 'withdrawn' then
    r := jsonb_build_object('ok', false, 'code', 'team_withdrawn', 'message', 'This Team was withdrawn.');
  elsif x.status = 'approved' then
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Already in the Draw.');
  else
    update app.team t set status = 'approved', squad_state = case when x.status = 'submitted' then 'sent' else 'due' end where t.id = x.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Confirmed.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;
revoke all on function app.confirm_team(uuid, uuid) from public, anon;
grant execute on function app.confirm_team(uuid, uuid) to authenticated;

create or replace function app.authorize(p_actor uuid, p_action text, p_target jsonb) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  confirmed timestamptz;
  anonymous boolean;
  t uuid := (p_target ->> 'tournament_id')::uuid;
  s uuid := (p_target ->> 'season_id')::uuid;
  tm uuid := (p_target ->> 'team_id')::uuid;
  ts uuid;
  st text;
  sq text;
  entered timestamptz;
begin
  if p_actor is null then return 'not_signed_in'; end if;
  select u.email_confirmed_at, coalesce(u.is_anonymous, false) into confirmed, anonymous from auth.users u where u.id = p_actor;
  if not found then return 'not_signed_in'; end if;
  if tm is not null then
    select x.season_id, x.status, x.squad_state into ts, st, sq from app.team x where x.id = tm;
    if ts is null or ts <> coalesce(s, ts) then return 'not_authorized'; end if;
    s := ts;
  end if;
  if anonymous then
    if p_action in ('redeem_registration_link', 'request_scorer_approval') then return null; end if;
    if p_action = 'discard_command' and t is null and s is null then return null; end if;
    if p_action in ('take_scoring', 'confirm_lineups', 'show_on_stream', 'start_clock', 'pause_clock', 'next_period', 'set_clock', 'end_match',
      'record_goal', 'add_assist', 'edit_event', 'delete_event', 'record_event', 'hand_over_scoring', 'ask_take_over', 'set_scene', 'undo_period', 'show_ad', 'add_time') then
      begin
        entered := (nullif(current_setting('request.headers', true), '')::json ->> 'x-entered-at')::timestamptz;
      exception when others then
        entered := null;
      end;
      if s is null or not app.scorer_allows(p_actor, s, least(coalesce(entered, now()), now())) then return 'not_authorized'; end if;
      return app.season_allows(s, p_action);
    end if;
    if p_action <> all (array['edit_team', 'edit_squad', 'submit_team']) or tm is null or not exists (
        select 1 from app.registration_grant g join app.registration_link l on l.id = g.link_id and l.revoked_at is null
        where g.id = p_actor and g.team_id = tm) then
      return 'not_authorized';
    end if;
    if st = 'withdrawn' then return 'team_withdrawn'; end if;
    if st = 'approved' and sq is null then return 'team_approved'; end if;
    return app.season_allows(s, p_action, tm);
  end if;
  if confirmed is null then return 'email_not_verified'; end if;
  if p_action in ('redeem_registration_link', 'request_scorer_approval') then return 'not_authorized'; end if;
  if p_action = 'create_tournament' then return null; end if;
  if p_action in ('discard_command', 'accept_invite') and t is null and s is null then return null; end if;
  if s is not null then
    select tournament_id into t from app.season where id = s;
  end if;
  if t is null or not exists (select 1 from app.organiser_membership m
                              where m.tournament_id = t and m.user_id = p_actor) then
    return 'not_authorized';
  end if;
  if st = 'withdrawn' and p_action <> 'review_team' then return 'team_withdrawn'; end if;
  if s is not null then return app.season_allows(s, p_action, null, coalesce((p_target ->> 'confirmed')::boolean, false)); end if;
  return null;
end $$;

create or replace function app.approve_team(command_id uuid, team_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'review_team', jsonb_build_object('team_id', team_id));
  r jsonb;
  x app.team;
  why text[];
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into x from app.team t where t.id = team_id for update;
  why := app.lineup_violations(x.season_id, jsonb_build_object('complete', true,
    'players', coalesce((select jsonb_agg(e.player_id) from app.squad_entry e where e.team_id = x.id), '[]'::jsonb),
    'staff', coalesce((select jsonb_agg(s.role) from app.staff s where s.team_id = x.id), '[]'::jsonb)));
  if x.status = 'approved' and x.squad_state is null then
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Already approved.');
  elsif x.status = 'withdrawn' then
    r := jsonb_build_object('ok', false, 'code', 'team_withdrawn', 'message', 'This Team was withdrawn.');
  elsif x.status <> 'submitted' and not (x.status = 'approved' and x.squad_state = 'sent') then
    r := jsonb_build_object('ok', false, 'code', 'team_not_submitted', 'message', 'This Team has not been sent for review.');
  elsif exists (select 1 from app.player p join app.squad_entry e on e.player_id = p.id
      where e.team_id = x.id and p.same_as is not null and p.merged_into is null) then
    r := jsonb_build_object('ok', false, 'code', 'same_person_pending', 'message', 'Answer each same-person question first.');
  elsif cardinality(why) > 0 then
    r := jsonb_build_object('ok', false, 'code', 'lineup_violation', 'message', array_to_string(why, ' '));
  else
    update app.team t set status = 'approved', squad_state = null where t.id = x.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Approved.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

create or replace function app.return_team(command_id uuid, team_id uuid, note text)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'review_team', jsonb_build_object('team_id', team_id));
  r jsonb;
  x app.team;
  n text := btrim(note);
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into x from app.team t where t.id = team_id for update;
  if n is null or char_length(n) not between 1 and 500 then
    r := jsonb_build_object('ok', false, 'code', 'note_invalid', 'message', 'Write a note of 1 to 500 characters.');
  elsif x.status = 'withdrawn' then
    r := jsonb_build_object('ok', false, 'code', 'team_withdrawn', 'message', 'This Team was withdrawn.');
  elsif x.status not in ('submitted', 'approved') or (x.status = 'approved' and x.squad_state = 'due') then
    r := jsonb_build_object('ok', false, 'code', 'team_not_submitted', 'message', 'This Team has not been sent for review.');
  elsif x.status = 'approved' and x.squad_state = 'sent' then
    -- Still confirmed: it keeps its place in the Draw while its manager corrects the Squad.
    update app.team t set squad_state = 'due', return_note = n where t.id = x.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Returned.');
  else
    update app.team t set status = 'returned', return_note = n where t.id = x.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Returned.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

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
  if x.status = 'approved' and x.squad_state is null then
    r := jsonb_build_object('ok', false, 'code', 'team_approved', 'message', 'This Team is already approved.');
  elsif manager and coalesce(btrim(txt), '') <> '' and (select a.terms from app.terms_acceptance a
      where a.team_id = x.id order by a.signed_at desc, a.id limit 1) is distinct from txt then
    r := jsonb_build_object('ok', false, 'code', 'terms_unsigned', 'message', 'Agree to the terms and sign before sending the Team.');
  elsif cardinality(why) > 0 then
    r := jsonb_build_object('ok', false, 'code', 'lineup_violation', 'message', array_to_string(why, ' '));
  elsif manager and exists (select 1 from app.squad_entry e where e.team_id = x.id and not exists (
      select 1 from app.eligibility_record d where d.player_id = e.player_id and d.season_id = x.season_id
        and d.document_type is not null and d.document_number is not null)) then
    r := jsonb_build_object('ok', false, 'code', 'documents_missing', 'message', 'Every Player needs a document before the Team is sent.');
  elsif manager and x.status <> 'submitted' and x.logo_path is null then
    r := jsonb_build_object('ok', false, 'code', 'logo_missing', 'message', 'Add the Team logo before sending the Team.');
  elsif manager and x.status <> 'submitted' and x.contact_phone is null and x.contact_email is null then
    r := jsonb_build_object('ok', false, 'code', 'contact_missing', 'message', 'Add a phone number or an email before sending the Team.');
  elsif x.status = 'submitted' or (x.status = 'approved' and x.squad_state = 'sent') then
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Already sent for review.');
  else
    update app.team t set status = case when x.status = 'approved' then 'approved' else 'submitted' end,
      squad_state = case when x.status = 'approved' then 'sent' end where t.id = x.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Sent for review.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;
