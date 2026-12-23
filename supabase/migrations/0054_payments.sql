-- 0054_payments.sql: taking a payment, and the one path that turns it into an entitlement (Story 8.3, FR-41, AD-28).
-- app.payment: one row per attempt (id = the client's UUID, Season, product, amount_paisa and currency copied from app.price at the start, provider
--   esewa|khalti, status pending|confirmed|failed|reversed, provider_ref once the provider confirmed). Organisers of the Tournament read it (RLS);
--   no client role writes it; every change is in the Activity log (a change with no actor shows as "Payment").
-- app.start_payment(command_id, season_id, product, provider, payment_id): Organisers only. The amount is read from app.price, never from the client.
--   A Season that is already Paid is refused (already_paid); a pending payment of the same Season, product and provider younger than 30 minutes is returned
--   instead of a new row. Returns {payment_id}. The provider's redirect is made by the Edge Function (pay-esewa), which holds the merchant secret.
-- app.payment_confirmed(payment_id, provider, provider_ref, amount_paisa, currency): the only writer of payment entitlements. Callable by the
--   service role only (the Edge Function, after asking the provider). A pending (or earlier failed) payment whose provider, amount and currency all match gets the
--   entitlement (source 'payment') and becomes confirmed; the same provider_ref again changes nothing; any mismatch makes it failed, with no entitlement.
-- app.payment_failed(payment_id, reason): a pending payment becomes failed. Service role only.
-- The founder applies this in the Supabase SQL Editor as `postgres`: test first, then live. Safe to run twice.

create table if not exists app.payment (
  id uuid primary key,
  tournament_id uuid not null references app.tournament (id),
  season_id uuid not null references app.season (id),
  product text not null check (product in ('paid_season')),
  amount_paisa bigint not null check (amount_paisa > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  provider text not null check (provider in ('esewa', 'khalti')),
  status text not null default 'pending' check (status in ('pending', 'confirmed', 'failed', 'reversed')),
  provider_ref text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  version int not null default 1
);
create unique index if not exists payment_provider_ref on app.payment (provider, provider_ref) where provider_ref is not null;
create index if not exists payment_season on app.payment (season_id, product, status);

create or replace trigger log_change after insert or update or delete on app.payment
  for each row execute function app.log_change('tournament_id', '{}');

alter table app.payment enable row level security;
drop policy if exists member_read on app.payment;
create policy member_read on app.payment for select to authenticated using (app.is_member(tournament_id));
revoke all on app.payment from public, anon, authenticated;
grant select on app.payment to authenticated;
-- The Edge Function reads the stored amount before it asks the provider.
grant select on app.payment to service_role;

-- Activity log: a payment, and the entitlement it grants, made with no actor read "Payment" (a grant from the SQL Editor stays "Complimentary grant").
create or replace view app.activity_view with (security_invoker = true) as
select l.id, l.tournament_id, l.at, l.actor, l.command_id,
  case when l.actor is null and app.is_member(l.tournament_id) and (l.table_name = 'payment'
      or (l.table_name = 'entitlement' and coalesce(l.after, l.before) ->> 'source' = 'payment')) then 'Payment'
    when l.actor is null and l.table_name = 'entitlement' and app.is_member(l.tournament_id) then 'Complimentary grant'
    else app.actor_name(l.tournament_id, l.actor) end as who,
  l.table_name, l.row_id, l.op,
  l.before, l.after, l.reason, tm.team_id,
  case when l.table_name = 'match' then array_remove(array[(c.j ->> 'home_team_id')::uuid, (c.j ->> 'away_team_id')::uuid], null)
    when tm.team_id is not null then array[tm.team_id] else '{}'::uuid[] end as team_ids,
  case when l.table_name = 'match' then l.row_id end as match_id,
  case when l.table_name = 'season' then l.row_id
    else coalesce((c.j ->> 'season_id')::uuid, (select t.season_id from app.team t where t.id = tm.team_id)) end as season_id
from app.activity_log l
cross join lateral (select coalesce(l.after, l.before) as j) c
cross join lateral (select case
  when l.table_name = 'team' then l.row_id
  when l.table_name in ('squad_entry', 'staff', 'draw_slot') then (c.j ->> 'team_id')::uuid
  when l.table_name in ('player', 'eligibility_record', 'photo_consent') then coalesce(
    (select (coalesce(g.after, g.before) ->> 'team_id')::uuid from app.activity_log g
      where g.command_id = l.command_id and g.table_name = 'squad_entry' limit 1),
    (select e.team_id from app.squad_entry e
      where e.player_id = case when l.table_name = 'player' then l.row_id else (c.j ->> 'player_id')::uuid end
      order by e.created_at desc limit 1))
  end as team_id) tm;
revoke all on app.activity_view from public, anon, authenticated;
grant select on app.activity_view to authenticated;

-- Paying is possible while the Season is being set up, taking registrations or running.
insert into app.season_action (action, status) values ('start_payment', 'setup'), ('start_payment', 'registration'), ('start_payment', 'started')
on conflict do nothing;

create or replace function app.start_payment(command_id uuid, season_id uuid, product text, provider text, payment_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  actor uuid := auth.uid();
  denied text := app.authorize(actor, 'start_payment', jsonb_build_object('season_id', season_id));
  r jsonb;
  tid uuid;
  pr app.price;
  p app.payment;
begin
  if denied is not null then
    return jsonb_build_object('ok', false, 'code', denied, 'message', 'Not allowed.');
  end if;
  r := app.claim_command(actor, command_id);
  if r is not null then return r; end if;
  perform set_config('app.actor', actor::text, true), set_config('app.command_id', command_id::text, true);

  select s.tournament_id into tid from app.season s where s.id = season_id;
  select * into pr from app.price x where x.product = product;
  if product is distinct from 'paid_season' or provider is null or provider <> all (array['esewa', 'khalti']) or payment_id is null then
    r := jsonb_build_object('ok', false, 'code', 'payment_invalid', 'message', 'That payment is not valid.');
  elsif pr.product is null then
    r := jsonb_build_object('ok', false, 'code', 'price_missing', 'message', 'This product has no price yet.');
  else
    -- Two taps at once wait for each other, so only one makes the row.
    perform pg_advisory_xact_lock(hashtext('payment:' || season_id::text));
    if exists (select 1 from app.entitlement e where e.season_id = season_id and e.kind = product) then
      r := jsonb_build_object('ok', false, 'code', 'already_paid', 'message', 'This Season is already on the Paid tier.');
    else
      select * into p from app.payment x where x.season_id = season_id and x.product = product and x.status = 'pending' and x.provider = provider
        and x.created_at > now() - interval '30 minutes' order by x.created_at desc limit 1;
      if p.id is null then
        if exists (select 1 from app.payment x where x.id = payment_id) then
          r := jsonb_build_object('ok', false, 'code', 'already_exists', 'message', 'That payment already exists.');
        else
          insert into app.payment (id, tournament_id, season_id, product, amount_paisa, currency, provider)
          values (payment_id, tid, season_id, product, pr.amount_paisa, pr.currency, provider) returning * into p;
        end if;
      end if;
      if r is null then
        r := jsonb_build_object('ok', true, 'code', null, 'message', 'Payment started.', 'payment_id', p.id);
      end if;
    end if;
  end if;
  perform app.finish_command(actor, command_id, r);
  return r;
end $$;

-- The one payment-confirmed path. Service role only: no client role, Organiser or anonymous, can call it.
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
  insert into app.entitlement (season_id, kind, source) values (p.season_id, p.product, 'payment') on conflict do nothing;
  update app.payment x set status = 'confirmed', provider_ref = p_provider_ref, updated_at = now(), version = x.version + 1 where x.id = p.id;
  return jsonb_build_object('ok', true, 'code', null, 'status', 'confirmed');
end $$;

create or replace function app.payment_failed(p_payment_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  p app.payment;
begin
  select * into p from app.payment x where x.id = p_payment_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'status', null);
  end if;
  if p.status <> 'pending' then
    return jsonb_build_object('ok', false, 'code', 'not_pending', 'status', p.status);
  end if;
  perform set_config('app.reason', left(coalesce(nullif(p_reason, ''), 'Payment failed'), 200), true);
  update app.payment x set status = 'failed', updated_at = now(), version = x.version + 1 where x.id = p.id;
  return jsonb_build_object('ok', true, 'code', null, 'status', 'failed');
end $$;

revoke all on function app.start_payment(uuid, uuid, text, text, uuid), app.payment_confirmed(uuid, text, text, bigint, text),
  app.payment_failed(uuid, text) from public, anon, authenticated;
grant execute on function app.start_payment(uuid, uuid, text, text, uuid) to authenticated;
grant execute on function app.payment_confirmed(uuid, text, text, bigint, text), app.payment_failed(uuid, text) to service_role;
