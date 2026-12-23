-- 0083_team_logo_contact.sql: every Team has a logo, and a phone number or an email (FT-17).
-- * app.team.logo_path (a file in the new public bucket team-logos, <tournament_id>/<team_id>/<uuid>.webp), contact_phone, contact_email.
--   Contacts are personal: logged by name only, read by the Team's own link and the Organisers, never on the public page.
-- * set_team_profile(command_id, team_id, logo_path, phone, email): the Team manager or an Organiser; null leaves a field, '' clears it;
--   the last contact can't be cleared (contact_required).
-- * apply_team takes a phone number, an email or both. applied_contact (0080) still marks a Team that registered itself, now with either.
-- * submit_team refuses a Team manager without a logo (logo_missing) or a contact (contact_missing). An Organiser entering a paper Team
--   isn't asked, and a Team already sent or approved stays so.
-- * A returning Team brings its logo and contacts. public_page also gives each Team's logo path.
-- * logos_to_delete: logos no Team points to, a day old, for the hourly delete-scans job, which must be redeployed once.
-- Apply after 0082 and BEFORE the app that needs it; older app versions keep working, but their Team managers can't send a Team without a
-- logo. The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.
-- After running 0080 or an earlier file again, run this one again: 0080 puts back the old apply_team, constraint and log masking.

alter table app.team add column if not exists logo_path text, add column if not exists contact_phone text, add column if not exists contact_email text;
alter table app.team drop constraint if exists team_contact;
alter table app.team add constraint team_contact check (contact_phone ~ '^\+?[0-9]([ -]?[0-9]){5,18}$'
  and (contact_email is null or (contact_email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' and char_length(contact_email) <= 254)));
alter table app.team drop constraint if exists team_applied_contact;
alter table app.team add constraint team_applied_contact check (applied_contact ~ '^\+?[0-9]([ -]?[0-9]){5,18}$' or applied_contact ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$');
create or replace trigger log_change after insert or update or delete on app.team
  for each row execute function app.log_change('tournament_id', '{applied_contact,contact_phone,contact_email}');
-- The number a Team registered itself with (0080) is its phone.
update app.team t set contact_phone = t.applied_contact where t.contact_phone is null and t.contact_email is null and t.applied_contact !~ '@';

-- Storage ----------------------------------------------------------------------------------------

insert into storage.buckets (id, name, public, allowed_mime_types, file_size_limit)
values ('team-logos', 'team-logos', true, '{image/webp,image/png,image/jpeg}', 1048576)
on conflict (id) do update set public = true, allowed_mime_types = excluded.allowed_mime_types, file_size_limit = excluded.file_size_limit;

-- RLS helper: as can_upload_signature (0077), and at most 20 files a Team, since the bucket is public and a sign-up link is open. Write-free.
create or replace function app.can_upload_logo(object_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((
    select case
      when coalesce(array_length(f, 1), 0) <> 2 or object_name !~ '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$' or exists (select 1 from unnest(f) p
        where p !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then false
      when (select count(*) from storage.objects o where o.bucket_id = 'team-logos' and o.name like f[1] || '/' || f[2] || '/%') >= 20 then false
      when app.is_member(f[1]::uuid) then true
      else exists (select 1 from app.registration_grant g
        join app.registration_link l on l.id = g.link_id and l.revoked_at is null
        where g.id = auth.uid() and g.tournament_id = f[1]::uuid and g.team_id = f[2]::uuid
          and app.season_allows(g.season_id, 'edit_squad') is null)
    end
    from (select storage.foldername(object_name) f) x), false)
$$;
drop policy if exists team_logos_insert on storage.objects;
create policy team_logos_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'team-logos' and app.can_upload_logo(name));

create or replace function app.logos_to_delete(p_limit int default 500) returns setof text
language sql stable security definer set search_path = '' as $$
  select o.name from storage.objects o
  where o.bucket_id = 'team-logos' and o.created_at < now() - interval '1 day'
    and not exists (select 1 from app.team t where t.logo_path = o.name)
  order by o.created_at, o.name
  limit p_limit
$$;

-- A Team pre-filled from last Season (add_returning_teams) keeps its logo and contacts.
create or replace function app.team_returns() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  select t.logo_path, t.contact_phone, t.contact_email into new.logo_path, new.contact_phone, new.contact_email
  from app.team t where t.id = new.returning_from;
  return new;
end $$;
create or replace trigger team_returns before insert on app.team
  for each row when (new.returning_from is not null and new.logo_path is null) execute function app.team_returns();

-- Commands ---------------------------------------------------------------------------------------

create or replace function app.set_team_profile(command_id uuid, team_id uuid, logo_path text default null, phone text default null, email text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'edit_team', jsonb_build_object('team_id', team_id));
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

-- submit_team: as in 0079, plus the logo and the contact.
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

-- apply_team: as in 0080, with a phone number, an email or both. The old signature goes, so a call without email finds this one.
drop function if exists app.apply_team(uuid, text, uuid, text, text, uuid, text);
create or replace function app.apply_team(
  command_id uuid, key text, team_id uuid, name text, contact text, link_id uuid, token_hash text, email text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  -- authorize: any anonymous session and nobody else, as for opening a Registration link (there is no Team or Season to check yet).
  denied text := app.authorize(actor, 'redeem_registration_link', '{}'::jsonb);
  r jsonb;
  sn app.season;
  n text := regexp_replace(name, '^\s+|\s+$', '', 'g');
  ph text := nullif(btrim(contact), '');
  em text := nullif(btrim(email), '');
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
  elsif ph is null and em is null then
    r := jsonb_build_object('ok', false, 'code', 'contact_required', 'message', 'A Team needs a phone number or an email.');
  elsif em !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' or char_length(em) > 254 then
    r := jsonb_build_object('ok', false, 'code', 'contact_email_invalid', 'message', 'The email address is not valid.');
  elsif ph !~ '^\+?[0-9]([ -]?[0-9]){5,18}$' then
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
        insert into app.team (id, tournament_id, season_id, name, code, applied_contact, contact_phone, contact_email)
        values (team_id, sn.tournament_id, sn.id, n, c, coalesce(ph, em), ph, em);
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

-- public_page: as in 0076, plus each Team's logo.
create or replace function app.public_page(p_key text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  k app.public_page_key;
  s app.season;
  tn text;
begin
  select * into k from app.public_page_key x where (x.key = p_key or x.name = lower(p_key)) and x.enabled;
  if not found then return null; end if;
  select t.name into tn from app.tournament t where t.id = k.tournament_id;
  select * into s from app.season x where x.tournament_id = k.tournament_id and x.status <> 'setup' order by x.number desc limit 1;
  if not found then return jsonb_build_object('key', k.key, 'tournament', tn, 'season', null); end if;
  return jsonb_build_object(
    'key', k.key,
    'tournament', tn,
    'season', jsonb_build_object('number', s.number, 'status', s.status, 'starts_on', s.starts_on, 'venue', s.venue),
    'teams', (select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'code', t.code, 'kit', t.kit_colour, 'logo', t.logo_path,
        'withdrawn', t.status = 'withdrawn') order by t.name), '[]')
      from app.team t where t.season_id = s.id and t.status in ('approved', 'withdrawn')),
    'matches', case when s.fixtures_published_at is null then '[]'::jsonb else (select coalesce(jsonb_agg(jsonb_build_object(
        'id', m.id, 'ord', m.ord, 'stage', m.stage, 'round', m.round, 'label', m.label, 'home', r.home_team_id, 'away', r.away_team_id,
        'home_src', r.home_src, 'away_src', r.away_src, 'kick_off', m.kick_off, 'status', m.status, 'hg', m.hg, 'ag', m.ag,
        'home_pens', m.home_pens, 'away_pens', m.away_pens, 'walkover', m.walkover,
        'forfeit_to', m.forfeit_to) order by m.ord), '[]')
      from app.match m join app.match_resolve(s.id) r on r.match_id = m.id
      where m.season_id = s.id) end,
    'standings', (select coalesce(jsonb_agg(jsonb_build_object('grp', c.grp, 'pos', c.pos, 'team', c.team_id, 'p', c.p, 'w', c.w, 'd', c.d, 'l', c.l,
        'gf', c.gf, 'ga', c.ga, 'gd', c.gd, 'pts', c.pts, 'provisional', c.provisional, 'withdrawn', (select t.status = 'withdrawn' from app.team t where t.id = c.team_id)) order by c.grp, c.pos), '[]')
      from app.standings_calc(s.id) c),
    -- As season_top_scorers (0071), without its Organiser check; the top 30.
    'scorers', (select coalesce(jsonb_agg(jsonb_build_object('name', app.public_name(g.pid, s.id), 'team', g.team_id, 'goals', g.goals, 'withdrawn', (select t.status = 'withdrawn' from app.team t where t.id = g.team_id))
        order by g.goals desc, g.pid), '[]')
      from (select coalesce((select y.player_id from app.squad_entry y join app.team m on m.id = y.team_id
            where m.season_id = s.id and app.player_root(y.player_id) = h.root order by y.created_at desc, y.player_id limit 1), h.root) as pid,
          h.team_id, h.goals
        from (select app.player_root(e.player_id) as root, (array_agg(e.team_id order by e.entered_at desc))[1] as team_id, count(*)::int as goals
          from app.match_event e
          where e.season_id = s.id and e.kind = 'goal' and e.deleted_at is null and e.player_id is not null and not e.own_goal
          group by app.player_root(e.player_id)) h
        order by h.goals desc, h.root limit 30) g),
    'events', case when s.fixtures_published_at is null then '[]'::jsonb else (select coalesce(jsonb_agg(jsonb_build_object(
        'match_id', e.match_id, 'kind', e.kind, 'card', e.card, 'own_goal', e.own_goal, 'minute', e.minute, 'team', e.team_id,
        'name', app.public_name(e.player_id, s.id)) order by e.match_id, e.minute, e.entered_at), '[]')
      from app.match_event e where e.season_id = s.id and e.kind in ('goal', 'card') and e.deleted_at is null) end);
end $$;

revoke all on function app.can_upload_logo(text), app.logos_to_delete(int), app.team_returns(), app.set_team_profile(uuid, uuid, text, text, text),
  app.apply_team(uuid, text, uuid, text, text, uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function app.can_upload_logo(text), app.set_team_profile(uuid, uuid, text, text, text),
  app.apply_team(uuid, text, uuid, text, text, uuid, text, text) to authenticated;
grant execute on function app.logos_to_delete(int) to service_role;
