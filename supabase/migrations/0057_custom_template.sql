-- 0057_custom_template.sql: buying a custom Template (Story 8.7, FR-41).
-- app.entitlement: season_id may now be null and kind may be 'custom_template': a Tournament-level entitlement (season null, one per Tournament).
--   season_allows and the 0056 lock only look at paid_season rows, so they ignore it.
-- app.custom_template: one request per Tournament (tournament_id, brief up to 1000 characters, status in_progress|delivered, template_key null until delivered,
--   requested_at, delivered_at, version). Organisers of the Tournament read it (RLS); no client role writes it; every change is in the Activity log.
--   Only app.payment_confirmed writes it (the founder marks it delivered in the SQL Editor, Story 8.8).
-- app.payment.brief: the brief, kept on the payment until it is confirmed (custom_template payments only).
-- app.start_payment(command_id, season_id, product, provider, payment_id, brief): now also product 'custom_template' (a brief of 1 to 1000 characters is
--   required): any Season status, no Paid tier needed. A Tournament that already has a request answers already_requested. The amount is still read from app.price.
--   A Season that is finished still cannot buy paid_season (season_finished).
-- app.payment_confirmed: as in 0054; a custom_template payment writes the Tournament-level entitlement and the request row (in_progress, with the brief).
--   It is still the only writer of entitlements. The founder applies this in the Supabase SQL Editor as `postgres` after 0056: test first, then live. Safe to run twice.

-- Entitlement: Tournament-level rows ------------------------------------------------------------
alter table app.entitlement alter column season_id drop not null;
alter table app.entitlement drop constraint if exists entitlement_kind_check;
alter table app.entitlement add constraint entitlement_kind_check check (kind in ('paid_season', 'custom_template'));
alter table app.entitlement drop constraint if exists entitlement_level;
alter table app.entitlement add constraint entitlement_level check ((kind = 'custom_template') = (season_id is null));
create unique index if not exists entitlement_tournament_kind on app.entitlement (tournament_id, kind) where season_id is null;

create or replace function app.entitlement_tournament() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.season_id is not null then
    select s.tournament_id into new.tournament_id from app.season s where s.id = new.season_id;
  end if;
  return new;
end $$;

-- The request -----------------------------------------------------------------------------------
create table if not exists app.custom_template (
  tournament_id uuid primary key references app.tournament (id),
  brief text not null check (char_length(brief) between 1 and 1000),
  status text not null default 'in_progress' check (status in ('in_progress', 'delivered')),
  template_key text,
  requested_at timestamptz not null default now(),
  delivered_at timestamptz,
  version int not null default 1
);

create or replace trigger log_change after insert or update or delete on app.custom_template
  for each row execute function app.log_change('tournament_id', '{}');

alter table app.custom_template enable row level security;
drop policy if exists member_read on app.custom_template;
create policy member_read on app.custom_template for select to authenticated using (app.is_member(tournament_id));
revoke all on app.custom_template from public, anon, authenticated;
grant select on app.custom_template to authenticated;

-- Payments --------------------------------------------------------------------------------------
alter table app.payment add column if not exists brief text;
alter table app.payment drop constraint if exists payment_product_check;
alter table app.payment add constraint payment_product_check check (product in ('paid_season', 'custom_template'));
alter table app.payment drop constraint if exists payment_brief_required;
alter table app.payment add constraint payment_brief_required check (product <> 'custom_template' or brief is not null);
alter table app.payment drop constraint if exists payment_brief_check;
alter table app.payment add constraint payment_brief_check check (brief is null or (product = 'custom_template' and char_length(brief) between 1 and 1000));

-- A custom Template can be bought in any Season status; paid_season is still refused on a finished Season inside the command.
insert into app.season_action (action, status) values ('start_payment', 'finished') on conflict do nothing;

drop function if exists app.start_payment(uuid, uuid, text, text, uuid);
create or replace function app.start_payment(command_id uuid, season_id uuid, product text, provider text, payment_id uuid, brief text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'start_payment', jsonb_build_object('season_id', season_id));
  r jsonb;
  tid uuid;
  sstatus text;
  pr app.price;
  p app.payment;
  b text := nullif(btrim(brief), '');
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select s.tournament_id, s.status into tid, sstatus from app.season s where s.id = season_id;
  select * into pr from app.price x where x.product = product;
  if product is null or product <> all (array['paid_season', 'custom_template']) or provider is null or provider <> all (array['esewa', 'khalti'])
    or payment_id is null or (product = 'custom_template' and (b is null or char_length(b) > 1000)) then
    r := jsonb_build_object('ok', false, 'code', 'payment_invalid', 'message', 'That payment is not valid.');
  elsif product = 'paid_season' and sstatus = 'finished' then
    r := jsonb_build_object('ok', false, 'code', 'season_finished', 'message', 'Not allowed.');
  elsif pr.product is null then
    r := jsonb_build_object('ok', false, 'code', 'price_missing', 'message', 'This product has no price yet.');
  else
    -- Two taps at once wait for each other, so only one makes the row (a custom Template is one per Tournament, a Paid tier one per Season).
    perform pg_advisory_xact_lock(hashtext('payment:' || case when product = 'custom_template' then tid else season_id end::text));
    if product = 'paid_season' and exists (select 1 from app.entitlement e where e.season_id = season_id and e.kind = product) then
      r := jsonb_build_object('ok', false, 'code', 'already_paid', 'message', 'This Season is already on the Paid tier.');
    elsif product = 'custom_template' and (exists (select 1 from app.custom_template c where c.tournament_id = tid)
        or exists (select 1 from app.entitlement e where e.tournament_id = tid and e.kind = product)) then
      r := jsonb_build_object('ok', false, 'code', 'already_requested', 'message', 'A custom template is already requested for this Tournament.');
    else
      select * into p from app.payment x where x.product = product and x.status = 'pending' and x.provider = provider
        and (case when product = 'custom_template' then x.tournament_id = tid else x.season_id = season_id end)
        and x.created_at > now() - interval '30 minutes' order by x.created_at desc limit 1;
      if p.id is null then
        if exists (select 1 from app.payment x where x.id = payment_id) then
          r := jsonb_build_object('ok', false, 'code', 'already_exists', 'message', 'That payment already exists.');
        else
          insert into app.payment (id, tournament_id, season_id, product, amount_paisa, currency, provider, brief)
          values (payment_id, tid, season_id, product, pr.amount_paisa, pr.currency, provider, case when product = 'custom_template' then b end) returning * into p;
        end if;
      end if;
      if p.id is not null and product = 'custom_template' and p.brief is distinct from b then
        update app.payment x set brief = b, updated_at = now(), version = x.version + 1 where x.id = p.id returning * into p; -- a reused pending payment carries the newest brief
      end if;
      if r is null then
        r := jsonb_build_object('ok', true, 'code', null, 'message', 'Payment started.', 'payment_id', p.id);
      end if;
    end if;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- The one payment-confirmed path (0054), now also for a custom Template. Service role only.
create or replace function app.payment_confirmed(p_payment_id uuid, p_provider text, p_provider_ref text, p_amount_paisa bigint, p_currency text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  p app.payment;
begin
  select * into p from app.payment x where x.id = p_payment_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'status', null);
  end if;
  if p.status = 'confirmed' and p.provider_ref is not distinct from p_provider_ref then
    return jsonb_build_object('ok', true, 'code', 'replay', 'status', p.status);
  end if;
  -- A failed payment (an early NOT_FOUND, a cancelled tab) is revived by an exact later answer from the provider; confirmed and reversed never are.
  if p.status not in ('pending', 'failed') then
    return jsonb_build_object('ok', false, 'code', 'not_pending', 'status', p.status);
  end if;
  if p_provider_ref is null or p_provider_ref = '' or p.provider is distinct from p_provider or p.amount_paisa is distinct from p_amount_paisa
    or p.currency is distinct from p_currency
    or exists (select 1 from app.payment x where x.provider = p_provider and x.provider_ref = p_provider_ref and x.id <> p.id) then
    if p.status = 'pending' then
      perform set_config('app.reason', 'Provider answer did not match the payment', true);
      update app.payment x set status = 'failed', updated_at = now(), version = x.version + 1 where x.id = p.id;
    end if;
    return jsonb_build_object('ok', false, 'code', 'mismatch', 'status', 'failed');
  end if;
  if p.product = 'custom_template' then
    insert into app.entitlement (tournament_id, season_id, kind, source) values (p.tournament_id, null, 'custom_template', 'payment') on conflict do nothing;
    insert into app.custom_template (tournament_id, brief) values (p.tournament_id, p.brief) on conflict do nothing;
  else
    insert into app.entitlement (season_id, kind, source) values (p.season_id, p.product, 'payment') on conflict do nothing;
  end if;
  update app.payment x set status = 'confirmed', provider_ref = p_provider_ref, updated_at = now(), version = x.version + 1 where x.id = p.id;
  return jsonb_build_object('ok', true, 'code', null, 'status', 'confirmed');
end $$;

revoke all on function app.start_payment(uuid, uuid, text, text, uuid, text), app.payment_confirmed(uuid, text, text, bigint, text) from public, anon, authenticated;
grant execute on function app.start_payment(uuid, uuid, text, text, uuid, text) to authenticated;
grant execute on function app.payment_confirmed(uuid, text, text, bigint, text) to service_role;
