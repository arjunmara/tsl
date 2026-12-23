-- 0077_registration_terms.sql: a Team manager reads the Season's rules, agrees and signs before sending the Team (FT-10).
-- The terms are the Season's own `rules` text (0005). Signing keeps a copy of that text, the signer's name and a PNG of the
-- signature (private bucket registration-signatures, path <tournament_id>/<team_id>/<uuid>.png). submit_team refuses a
-- Registration link's Team until its latest acceptance equals the current rules, so rules changed after signing need a new
-- signature. An Organiser's own sending (paper sheets) and a Season with no rules need no signature. Every acceptance is
-- kept as history. The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

-- Table ------------------------------------------------------------------------------------------

create table if not exists app.terms_acceptance (
  id uuid primary key default gen_random_uuid(),
  tournament_id uuid not null references app.tournament (id),
  team_id uuid not null references app.team (id) on delete cascade,
  season_id uuid not null references app.season (id),
  signer_name text not null check (char_length(signer_name) between 2 and 100 and signer_name = btrim(signer_name)),
  terms text not null,
  signature_path text not null,
  signed_by uuid references auth.users (id) on delete set null,
  signed_at timestamptz not null default now()
);
create index if not exists terms_acceptance_team_idx on app.terms_acceptance (team_id, signed_at desc);

create or replace trigger log_change after insert or update or delete on app.terms_acceptance
  for each row execute function app.log_change('tournament_id', '{signer_name,signature_path}');

-- The Tournament's Organisers and the Team's own grant read; nobody writes except accept_terms.
alter table app.terms_acceptance enable row level security;
drop policy if exists member_read on app.terms_acceptance;
create policy member_read on app.terms_acceptance for select to authenticated
  using (app.is_member(tournament_id) or team_id = app.granted_team());
revoke all on app.terms_acceptance from public, anon, authenticated;
grant select on app.terms_acceptance to authenticated;

-- Storage ----------------------------------------------------------------------------------------

insert into storage.buckets (id, name, public, allowed_mime_types, file_size_limit)
values ('registration-signatures', 'registration-signatures', false, '{image/png}', 262144)
on conflict (id) do update set public = false, allowed_mime_types = excluded.allowed_mime_types, file_size_limit = excluded.file_size_limit;

-- RLS helper for adding a signature: the path is <tournament_id>/<team_id>/<file>, and the caller organises that
-- Tournament, or holds a live grant for exactly that Team whose Season still takes changes. Write-free.
create or replace function app.can_upload_signature(object_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((
    select case
      when coalesce(array_length(f, 1), 0) <> 2 or object_name !~ '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$' or exists (select 1 from unnest(f) p
        where p !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then false
      when app.is_member(f[1]::uuid) then true
      else exists (select 1 from app.registration_grant g
        join app.registration_link l on l.id = g.link_id and l.revoked_at is null
        where g.id = auth.uid() and g.tournament_id = f[1]::uuid and g.team_id = f[2]::uuid
          and app.season_allows(g.season_id, 'edit_squad') is null)
    end
    from (select storage.foldername(object_name) f) x), false)
$$;
revoke all on function app.can_upload_signature(text) from public, anon, authenticated;
grant execute on function app.can_upload_signature(text) to authenticated;

-- Organisers of the Tournament read; a grant reads only its own Team's folder. No update, no delete for clients.
drop policy if exists registration_signatures_select on storage.objects;
drop policy if exists registration_signatures_insert on storage.objects;
create policy registration_signatures_select on storage.objects for select to authenticated
  using (bucket_id = 'registration-signatures' and (app.is_asset_member(name) or (storage.foldername(name))[2] = app.granted_team()::text));
create policy registration_signatures_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'registration-signatures' and app.can_upload_signature(name));

-- Reads ------------------------------------------------------------------------------------------

-- The Season's rules for the grant's Team: the terms to agree to. A new function, since 0013 redefines registration_rules()
-- when the migrations run again and a changed return type would stop it. One row for a live grant, none otherwise.
create or replace function app.registration_terms() returns table (rules text)
language sql stable security definer set search_path = '' as $$
  select s.rules from app.team x join app.season s on s.id = x.season_id where x.id = app.granted_team()
$$;
revoke all on function app.registration_terms() from public, anon, authenticated;
grant execute on function app.registration_terms() to authenticated;

-- Commands ---------------------------------------------------------------------------------------

-- Records that the signer agreed to the Season's rules for the Team. The server takes the terms text from the Season,
-- never from the client. The PNG must already be in the bucket under the Team's own folder. Refused: terms_missing (the
-- Season has no rules), signer_invalid (2 to 100 characters), signature_missing.
create or replace function app.accept_terms(command_id uuid, team_id uuid, signer_name text, signature_path text, terms text)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'submit_team', jsonb_build_object('team_id', team_id));
  r jsonb;
  x app.team;
  txt text;
  n text := regexp_replace(signer_name, '^\s+|\s+$', '', 'g');
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into x from app.team t where t.id = team_id;
  select s.rules into txt from app.season s where s.id = x.season_id;
  if coalesce(btrim(txt), '') = '' then
    r := jsonb_build_object('ok', false, 'code', 'terms_missing', 'message', 'This Season has no rules to agree to yet.');
  elsif terms is distinct from txt then
    -- The signer agrees to the rules they read: refuse when the Organiser changed them since the page loaded.
    r := jsonb_build_object('ok', false, 'code', 'terms_changed', 'message', 'The rules changed while you were reading. Reload the page and read them again.');
  elsif n is null or char_length(n) not between 2 and 100 or n ~ '[\u0001-\u001f\u007f-\u009f\u2028\u2029]' then
    r := jsonb_build_object('ok', false, 'code', 'signer_invalid', 'message', 'Type your full name, 2 to 100 characters.');
  elsif signature_path is null or signature_path !~ ('^' || x.tournament_id || '/' || x.id || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$')
      or not exists (select 1 from storage.objects o where o.bucket_id = 'registration-signatures' and o.name = signature_path) then
    r := jsonb_build_object('ok', false, 'code', 'signature_missing', 'message', 'The signature did not upload.');
  else
    insert into app.terms_acceptance (tournament_id, team_id, season_id, signer_name, terms, signature_path, signed_by)
    values (x.tournament_id, x.id, x.season_id, n, txt, signature_path, actor);
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Agreed and signed.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;
revoke all on function app.accept_terms(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function app.accept_terms(uuid, uuid, text, text, text) to authenticated;

-- As 0013, plus: a Registration link's Team with a Season that has rules needs its latest acceptance to equal them
-- (terms_unsigned). An Organiser sending a Team from paper is not asked.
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
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select * into x from app.team t where t.id = team_id for update;
  select s.rules into txt from app.season s where s.id = x.season_id;
  why := app.lineup_violations(x.season_id, jsonb_build_object('complete', true,
    'players', coalesce((select jsonb_agg(e.player_id) from app.squad_entry e where e.team_id = x.id), '[]'::jsonb),
    'staff', coalesce((select jsonb_agg(s.role) from app.staff s where s.team_id = x.id), '[]'::jsonb)));
  if x.status = 'approved' then
    r := jsonb_build_object('ok', false, 'code', 'team_approved', 'message', 'This Team is already approved.');
  elsif app.granted_team() = x.id and coalesce(btrim(txt), '') <> '' and (select a.terms from app.terms_acceptance a
      where a.team_id = x.id order by a.signed_at desc, a.id limit 1) is distinct from txt then
    r := jsonb_build_object('ok', false, 'code', 'terms_unsigned', 'message', 'Agree to the terms and sign before sending the Team.');
  elsif cardinality(why) > 0 then
    r := jsonb_build_object('ok', false, 'code', 'lineup_violation', 'message', array_to_string(why, ' '));
  elsif x.status = 'submitted' then
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Already sent for review.');
  else
    update app.team t set status = 'submitted' where t.id = x.id;
    r := jsonb_build_object('ok', true, 'code', null, 'message', 'Sent for review.');
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;
