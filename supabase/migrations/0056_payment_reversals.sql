-- 0056_payment_reversals.sql: a payment problem never stops a Season or takes a Paid tier away mid-Season (Story 8.6).
-- app.payment_reversed(payment_id, provider_ref, reason): service role only (the Edge Function, after the provider reported a refund). A confirmed payment
--   becomes reversed and the change is logged ("Payment reversed" in the Activity log). The entitlement is never touched. A payment that is not confirmed
--   answers not_confirmed; an already reversed one answers replay; a provider_ref that is not the stored one answers mismatch. Nothing else changes.
-- Trigger entitlement_locked (before update or delete on app.entitlement): a paid_season entitlement cannot be changed or deleted while its Season is not
--   finished: it raises entitlement_locked, for every role including postgres. Inserts are unaffected. The founder can drop the trigger on purpose.
-- Payment status never gates a command: nothing in the command layer reads app.payment.
-- The founder applies this in the Supabase SQL Editor as `postgres` after 0055: test first, then live. Safe to run twice.

create or replace function app.payment_reversed(p_payment_id uuid, p_provider_ref text, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  p app.payment;
begin
  select * into p from app.payment x where x.id = p_payment_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'status', null);
  end if;
  if p.status = 'reversed' then
    return jsonb_build_object('ok', true, 'code', 'replay', 'status', p.status);
  end if;
  if p.status <> 'confirmed' then
    return jsonb_build_object('ok', false, 'code', 'not_confirmed', 'status', p.status);
  end if;
  if p_provider_ref is not null and p.provider_ref is distinct from p_provider_ref then
    return jsonb_build_object('ok', false, 'code', 'mismatch', 'status', p.status);
  end if;
  perform set_config('app.reason', left(coalesce(nullif(p_reason, ''), 'Payment reversed'), 200), true);
  update app.payment x set status = 'reversed', updated_at = now(), version = x.version + 1 where x.id = p.id;
  return jsonb_build_object('ok', true, 'code', null, 'status', 'reversed');
end $$;

revoke all on function app.payment_reversed(uuid, text, text) from public, anon, authenticated;
grant execute on function app.payment_reversed(uuid, text, text) to service_role;

create or replace function app.entitlement_locked() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.kind = 'paid_season' and exists (select 1 from app.season s where s.id = old.season_id and s.status <> 'finished') then
    raise exception 'entitlement_locked' using errcode = 'P0001', hint = 'A Paid tier stays until the Season is finished.';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;

create or replace trigger entitlement_locked before update or delete on app.entitlement
  for each row execute function app.entitlement_locked();

-- TRUNCATE skips row triggers, so it has its own: refused while any paid_season row belongs to an unfinished Season.
create or replace function app.entitlement_truncate_locked() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from app.entitlement e join app.season s on s.id = e.season_id where e.kind = 'paid_season' and s.status <> 'finished') then
    raise exception 'entitlement_locked' using errcode = 'P0001', hint = 'A Paid tier stays until the Season is finished.';
  end if;
  return null;
end $$;

create or replace trigger entitlement_truncate_locked before truncate on app.entitlement
  for each statement execute function app.entitlement_truncate_locked();
