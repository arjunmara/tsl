-- 0082_delete_reset.sql: an Organiser deletes a Team with everything in it, or resets the whole Season (FT-16).
-- * delete_team (as in 0078, setup and registration only) no longer refuses a Team with Players, Staff, documents or a Draw place: they go
--   with it. If the Team is in the Draw or the Fixtures, the Season's Fixtures are cleared and unpublished, to be suggested again.
-- * reset_season(command_id, season_id, tournament_name): deletes the Season's Teams, Players, Staff, documents, Draw, Fixtures, results and
--   awards; a started Season goes back to registration. Settings, rules, Sponsors, Organisers, Scorer phones, payments, other Seasons and the
--   Activity log stay. A finished Season refuses (season_finished). The typed name must be the Tournament's (name_mismatch).
-- A Player who is also in another Season, or in another Team of this one, stays there. Files are queued in app.file_to_delete and deleted by
-- the hourly delete-scans job, which must be redeployed once for the signatures. Nightly backup copies expire as in 0019.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

insert into app.season_action (action, status) values ('reset_season', 'setup'), ('reset_season', 'registration'), ('reset_season', 'started')
on conflict do nothing;

-- Signatures can be queued too; only queued ones are deleted.
alter table app.file_to_delete drop constraint if exists file_to_delete_bucket_id_check;
alter table app.file_to_delete add constraint file_to_delete_bucket_id_check
  check (bucket_id in ('player-photos', 'eligibility-scans', 'registration-signatures'));
create or replace function app.signatures_to_delete(p_limit int default 500) returns setof text
language sql stable security definer set search_path = '' as $$
  select o.name from storage.objects o
  where o.bucket_id = 'registration-signatures' and app.file_queued(o.bucket_id, o.name)
    and not exists (select 1 from app.terms_acceptance a where a.signature_path = o.name)
  order by o.created_at, o.name
  limit p_limit
$$;

-- As in 0002, plus: reset_season alone (it names the Season in app.reset_season) may take a started Season back to registration.
create or replace function app.season_status_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status <> old.status and not exists (select 1 from app.season_transition t
      where t.from_status = old.status and t.to_status = new.status)
    and not (old.status = 'started' and new.status = 'registration'
      and current_setting('app.reset_season', true) is not distinct from old.id::text) then
    raise exception 'season status cannot change from % to %', old.status, new.status;
  end if;
  return new;
end $$;

-- As in 0046 and 0073, but quiet during a delete or a reset, which refresh both once at the end: once per deleted row took a big Season close to
-- the 8 seconds Supabase gives a request.
create or replace function app.overlay_after() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(current_setting('app.reset_season', true), '') <> '' then return null; end if;
  perform app.overlay_refresh((to_jsonb(coalesce(new, old)) ->> case tg_table_name when 'tournament' then 'id' else 'tournament_id' end)::uuid);
  return null;
end $$;
create or replace function app.public_live_after() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(current_setting('app.reset_season', true), '') <> '' then return null; end if;
  perform app.public_live_refresh((to_jsonb(coalesce(new, old)) ->> 'tournament_id')::uuid);
  return null;
end $$;

-- Deletes these Teams of one Season with everything that belongs to them. The caller has authorised, and deleted the Matches naming them.
create or replace function app.wipe_teams(p_season_id uuid, p_teams uuid[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  t uuid := (select s.tournament_id from app.season s where s.id = p_season_id);
  players uuid[];
  out_ uuid[]; -- Players no longer in any Team of this Season
  gone uuid[] := '{}'; -- Players deleted altogether
  p record;
  secrets text[];
begin
  -- Locked, so a Player or Staff member being added meanwhile waits and then finds no Team.
  perform 1 from app.team x where x.id = any (p_teams) order by x.id for update;
  select coalesce(array_agg(distinct e.player_id), '{}') into players from app.squad_entry e where e.team_id = any (p_teams);
  perform 1 from app.player x where x.id = any (players) order by x.id for update;

  delete from app.draw_slot d where d.team_id = any (p_teams);
  delete from app.terms_acceptance a where a.team_id = any (p_teams);
  delete from app.staff s where s.team_id = any (p_teams);
  delete from app.squad_entry e where e.team_id = any (p_teams);

  -- This Season's consent and documents, for Players no longer in any Team of it.
  select coalesce(array_agg(x), '{}') into out_ from unnest(players) x
    where not exists (select 1 from app.squad_entry e join app.team tm on tm.id = e.team_id where e.player_id = x and tm.season_id = p_season_id);
  select coalesce(array_agg(v), '{}') into secrets from (
    select er.document_number v from app.eligibility_record er where er.season_id = p_season_id and er.player_id = any (out_)
    union select pc.given_by from app.photo_consent pc where pc.season_id = p_season_id and pc.player_id = any (out_)) x where v is not null;
  delete from app.photo_consent pc where pc.season_id = p_season_id and pc.player_id = any (out_);
  delete from app.eligibility_record er where er.season_id = p_season_id and er.player_id = any (out_);

  -- The Player too, when in no Team of any Season. Merged ones first, then the person they point to; one that another Season still points to stays.
  for p in select x.id, x.date_of_birth from app.player x where x.id = any (players)
      and not exists (select 1 from app.squad_entry e where e.player_id = x.id) order by x.merged_into is null, x.id loop
    begin
      delete from app.photo_consent pc where pc.player_id = p.id;
      delete from app.eligibility_record er where er.player_id = p.id;
      delete from app.player x where x.id = p.id;
      gone := gone || p.id;
      secrets := secrets || p.date_of_birth::text;
    exception when foreign_key_violation then
      null;
    end;
  end loop;

  delete from app.registration_grant g where g.team_id = any (p_teams);
  delete from app.registration_link l where l.team_id = any (p_teams);
  update app.team x set returning_from = null where x.returning_from = any (p_teams);
  delete from app.team x where x.id = any (p_teams);

  -- Every file in these Teams' or Players' folders that nothing points to any more.
  insert into app.file_to_delete (bucket_id, name)
    select o.bucket_id, o.name from storage.objects o
    where o.bucket_id in ('player-photos', 'eligibility-scans', 'registration-signatures') and split_part(o.name, '/', 1) = t::text
      and (split_part(o.name, '/', 2) = any (p_teams::text[]) or split_part(o.name, '/', 3) = any (gone::text[]))
      and not exists (select 1 from app.player x where x.photo_path = o.name)
      and not exists (select 1 from app.staff x where x.photo_path = o.name)
      and not exists (select 1 from app.eligibility_record x where x.scan_path = o.name)
    on conflict do nothing;
  -- Copies of the deleted personal values in stored conflict answers, by value as in 0019.
  update app.command_result c set result = c.result #- '{conflict,current}'
    where c.result -> 'conflict' -> 'current' is not null
      and (c.result -> 'conflict' -> 'current' ->> 'date_of_birth' = any (secrets)
        or c.result -> 'conflict' -> 'current' ->> 'given_by' = any (secrets)
        or c.result -> 'conflict' -> 'current' ->> 'document_number' = any (secrets));
end $$;

create or replace function app.delete_team(command_id uuid, team_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  -- authorize: an Organiser of the Team's Tournament, the Season in setup or registration. A withdrawn Team (team_withdrawn) can go too,
  -- but authorize answers that before it looks at the Season, so the Season is asked here.
  denied text := app.authorize(actor, 'delete_team', jsonb_build_object('team_id', team_id));
  sid uuid := (select t.season_id from app.team t where t.id = team_id);
  r jsonb;
begin
  -- A resent delete finds no Team: it gets its stored answer, not the not_authorized a missing Team gives.
  select c.result into r from app.command_result c where c.actor = actor and c.command_id = command_id and c.result is not null;
  if r is not null then return r; end if;
  if denied is null or denied = 'team_withdrawn' then
    -- Locked before the Season is asked, so it can't start in between (no key update: a Player being added elsewhere isn't held up).
    perform 1 from app.season s where s.id = sid for no key update;
    denied := app.season_allows(sid, 'delete_team');
  end if;
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  perform set_config('app.reset_season', sid::text, true);
  if exists (select 1 from app.draw_slot d where d.team_id = team_id)
      or exists (select 1 from app.match m where m.season_id = sid and team_id in (m.home_team_id, m.away_team_id, m.forfeit_to)) then
    delete from app.match m where m.season_id = sid;
    update app.season s set fixtures_published_at = null where s.id = sid and s.fixtures_published_at is not null;
  end if;
  perform app.wipe_teams(sid, array[team_id]);
  perform set_config('app.reset_season', '', true);
  perform app.overlay_refresh(s.tournament_id), app.public_live_refresh(s.tournament_id) from app.season s where s.id = sid;
  r := jsonb_build_object('ok', true, 'code', null, 'message', 'Team deleted.');
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

create or replace function app.reset_season(command_id uuid, season_id uuid, tournament_name text)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text;
  r jsonb;
begin
  -- Locked first, so it can't be started or finished in between.
  perform 1 from app.season s where s.id = season_id and app.is_member(s.tournament_id) for no key update;
  denied := app.authorize(actor, 'reset_season', jsonb_build_object('season_id', season_id));
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  if not exists (select 1 from app.season s join app.tournament t on t.id = s.tournament_id
      where s.id = season_id and lower(btrim(t.name)) = lower(btrim(tournament_name))) then
    r := jsonb_build_object('ok', false, 'code', 'name_mismatch', 'message', 'That is not the name of this tournament.');
  else
    perform set_config('app.reset_season', season_id::text, true);
    delete from app.season_awards a where a.season_id = season_id;
    delete from app.takeover_request q where q.season_id = season_id;
    delete from app.match m where m.season_id = season_id;
    delete from app.tiebreak_shootout x where x.season_id = season_id;
    perform app.wipe_teams(season_id, (select coalesce(array_agg(t.id), '{}') from app.team t where t.season_id = season_id));
    update app.season s set fixtures_published_at = null, status = case s.status when 'started' then 'registration' else s.status end where s.id = season_id;
    perform set_config('app.reset_season', '', true);
    perform app.overlay_refresh(s.tournament_id), app.public_live_refresh(s.tournament_id) from app.season s where s.id = season_id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Tournament reset.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

revoke all on function app.wipe_teams(uuid, uuid[]), app.signatures_to_delete(int), app.delete_team(uuid, uuid), app.reset_season(uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function app.delete_team(uuid, uuid), app.reset_season(uuid, uuid, text) to authenticated;
grant execute on function app.signatures_to_delete(int) to service_role;
