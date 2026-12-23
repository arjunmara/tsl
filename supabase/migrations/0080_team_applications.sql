-- 0080_team_applications.sql: Teams register themselves from one open link per Season (FT-12).
-- app.apply_key: at most one row per Season, made when an Organiser first turns the link on: a server-generated key (12 random hex characters;
--   the link /register?apply=<key> carries it) and `enabled`. No client role reads or writes the table. Turning the link on or off is logged
--   by hand, so the key never reaches the Activity log.
-- app.set_apply_link(command_id, season_id, enabled): Organisers, while the Season is in setup or registration (manage_teams).
-- app.apply_link(season): an Organiser reads {key, enabled} (key null until first turned on).
-- app.apply_info(key): anon-readable; null for a wrong key or a link that is off, else the Tournament's name, the Season's number and deadline,
--   and `open` (registration is open and the deadline day has not ended in Asia/Kathmandu).
-- app.apply_team(command_id, key, team_id, name, contact, link_id, token_hash): any anonymous session (they sit behind the sign-in CAPTCHA). Adds
--   an invited Team with its Registration link, as add_team does for an Organiser (the token is made on the applicant's phone; only its hash
--   arrives); the applicant then opens /register#<token> like any Team manager. The Team code is made here from the name (as the app's
--   suggestCode), numbered when taken. Refusals: link_dead (wrong key, or off), season_<status>, registration_closed, name_invalid,
--   contact_invalid, token_invalid, apply_limit (this session already made 3 Teams in the Season), apply_full (40 self-registered Teams are
--   still 'invited': the Organiser reviews or deletes some), team_name_taken (a Team of that name is in the Season, any letter case),
--   team_code_taken, already_exists.
-- app.team.applied_contact: the applicant's phone number; not null marks a Team that registered itself. Personal: logged by name only.
-- Nothing else changes: the Organiser still approves, returns, withdraws or deletes (0078) the Team.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

alter table app.team add column if not exists applied_contact text;
alter table app.team drop constraint if exists team_applied_contact;
alter table app.team add constraint team_applied_contact check (applied_contact ~ '^\+?[0-9]([ -]?[0-9]){5,18}$');
create or replace trigger log_change after insert or update or delete on app.team
  for each row execute function app.log_change('tournament_id', '{applied_contact}');

create table if not exists app.apply_key (
  season_id uuid primary key references app.season (id) on delete cascade,
  key text not null unique default substr(replace(gen_random_uuid()::text, '-', ''), 1, 12),
  enabled boolean not null default false
);
alter table app.apply_key enable row level security;
revoke all on app.apply_key from public, anon, authenticated;

insert into app.season_action values ('apply_team', 'registration') on conflict do nothing;

create or replace function app.apply_link(p_season_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('key', k.key, 'enabled', coalesce(k.enabled, false))
  from app.season s left join app.apply_key k on k.season_id = s.id
  where s.id = p_season_id and app.is_member(s.tournament_id)
$$;

create or replace function app.apply_info(p_key text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('tournament', t.name, 'season', s.number, 'deadline', s.registration_deadline,
    'open', app.season_allows(s.id, 'apply_team') is null
      and (s.registration_deadline is null or now() < ((s.registration_deadline + 1)::timestamp at time zone 'Asia/Kathmandu')))
  from app.apply_key k join app.season s on s.id = k.season_id join app.tournament t on t.id = s.tournament_id
  where k.key = p_key and k.enabled
$$;

create or replace function app.set_apply_link(command_id uuid, season_id uuid, enabled boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'manage_teams', jsonb_build_object('season_id', season_id));
  r jsonb;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);
  if enabled is null then
    r := jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Choose on or off.');
  else
    insert into app.apply_key as k (season_id, enabled) values (season_id, enabled)
    on conflict on constraint apply_key_pkey do update set enabled = excluded.enabled where k.enabled is distinct from excluded.enabled;
    -- Logged by hand: a row trigger would copy the key into the Activity log.
    insert into app.activity_log (tournament_id, actor, command_id, table_name, op, reason)
    select s.tournament_id, actor, command_id, 'apply_key', 'update',
      case when enabled then 'Team sign-up link turned on' else 'Team sign-up link turned off' end
    from app.season s where s.id = season_id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', case when enabled then 'The sign-up link is on.' else 'The sign-up link is off.' end);
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

create or replace function app.apply_team(
  command_id uuid, key text, team_id uuid, name text, contact text, link_id uuid, token_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  -- authorize: any anonymous session and nobody else, as for opening a Registration link (there is no Team or Season to check yet).
  denied text := app.authorize(actor, 'redeem_registration_link', '{}'::jsonb);
  r jsonb;
  sn app.season;
  n text := regexp_replace(name, '^\s+|\s+$', '', 'g');
  ph text := regexp_replace(contact, '^\s+|\s+$', '', 'g');
  c text;
  k text;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  -- The key's row is locked, so the Season's applications run one at a time and the limits below hold.
  select s.* into sn from app.apply_key a join app.season s on s.id = a.season_id where a.key = key and a.enabled for update of a;
  if not found then
    r := jsonb_build_object('ok', false, 'code', 'link_dead', 'message', 'This link no longer works.');
  elsif app.season_allows(sn.id, 'apply_team') is not null then
    r := jsonb_build_object('ok', false, 'code', app.season_allows(sn.id, 'apply_team'), 'message', 'Registration is not open.');
  elsif sn.registration_deadline is not null and now() >= ((sn.registration_deadline + 1)::timestamp at time zone 'Asia/Kathmandu') then
    r := jsonb_build_object('ok', false, 'code', 'registration_closed', 'message', 'Registration has closed.');
  elsif n is null or char_length(n) not between 1 and 80 or n ~ '[\u0001-\u001f\u007f-\u009f\u2028\u2029]' then
    r := jsonb_build_object('ok', false, 'code', 'name_invalid', 'message', 'Name must be 1 to 80 characters.');
  elsif ph is null or ph !~ '^\+?[0-9]([ -]?[0-9]){5,18}$' then
    r := jsonb_build_object('ok', false, 'code', 'contact_invalid', 'message', 'Phone number must be 6 to 19 digits.');
  elsif team_id is null or link_id is null or token_hash is null or token_hash !~ '^[0-9a-f]{64}$' then
    r := jsonb_build_object('ok', false, 'code', 'token_invalid', 'message', 'The link is not valid.');
  elsif (select count(*) from app.registration_link l join app.team x on x.id = l.team_id
         where l.created_by = actor and x.season_id = sn.id) >= 3 then
    r := jsonb_build_object('ok', false, 'code', 'apply_limit', 'message', 'This phone already registered 3 Teams.');
  elsif (select count(*) from app.team x where x.season_id = sn.id and x.applied_contact is not null and x.status = 'invited') >= 40 then
    r := jsonb_build_object('ok', false, 'code', 'apply_full', 'message', 'Too many Teams are waiting for the Organiser.');
  elsif exists (select 1 from app.team x where x.season_id = sn.id and lower(x.name) = lower(n) and x.status <> 'withdrawn') then
    r := jsonb_build_object('ok', false, 'code', 'team_name_taken', 'message', 'A Team with that name is already in this Season.');
  else
    -- The Team code, as suggestCode in the app: each word's first letter, a number kept whole, at most 5; else the first 3 letters or
    -- digits; else TM (a name with no Latin letters). A taken code ends in the first free number from 2.
    select left(string_agg(case when w ~ '^[0-9]+$' then w else left(w, 1) end, '' order by i), 5), left(string_agg(w, '' order by i), 3)
    into c, k from regexp_split_to_table(upper(n), '[^A-Z0-9]+') with ordinality as p(w, i) where w <> '';
    if coalesce(char_length(c), 0) < 2 then c := k; end if;
    if coalesce(char_length(c), 0) < 2 then c := 'TM'; end if;
    select q.code into c
    from (select i, case when i = 1 then c else left(c, 5 - char_length(i::text)) || i end as code from generate_series(1, 99) i) q
    where not exists (select 1 from app.team x where x.season_id = sn.id and x.code = q.code) order by q.i limit 1;
    if c is null then
      r := jsonb_build_object('ok', false, 'code', 'team_code_taken', 'message', 'No Team code is free for that name.');
    else
      begin
        insert into app.team (id, tournament_id, season_id, name, code, applied_contact) values (team_id, sn.tournament_id, sn.id, n, c, ph);
        insert into app.registration_link (id, tournament_id, team_id, token_hash, created_by)
        values (link_id, sn.tournament_id, team_id, token_hash, actor);
        r := jsonb_build_object('ok', true, 'code', null, 'message', 'Team registered.');
      exception when unique_violation then
        get stacked diagnostics k = constraint_name;
        r := case when k = 'team_season_code_idx'
          then jsonb_build_object('ok', false, 'code', 'team_code_taken', 'message', 'That Team code is already used in this Season.')
          else jsonb_build_object('ok', false, 'code', 'already_exists', 'message', 'That id is already used.') end;
      end;
    end if;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

revoke all on function app.apply_link(uuid), app.apply_info(text), app.set_apply_link(uuid, uuid, boolean),
  app.apply_team(uuid, text, uuid, text, text, uuid, text) from public, anon, authenticated;
grant execute on function app.apply_info(text) to anon, authenticated;
grant execute on function app.apply_link(uuid), app.set_apply_link(uuid, uuid, boolean),
  app.apply_team(uuid, text, uuid, text, text, uuid, text) to authenticated;
