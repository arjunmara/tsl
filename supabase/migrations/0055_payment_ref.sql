-- 0055_payment_ref.sql: lets the Khalti adapter note Khalti's own id (pidx) for a pending payment (Story 8.5).
-- app.payment_set_ref(payment_id, expected_ref, provider_ref): service role only, Khalti payments only. A compare-and-set: it sets provider_ref on a
--   pending payment only when the stored ref is still expected_ref (null for the first one), so two starts at once can't overwrite each other's pidx.
--   Anything else (not Khalti, not pending, another ref stored) changes nothing and answers code not_pending / ref_changed. It writes no entitlement:
--   app.payment_confirmed (0054) stays the only writer of those.
-- The founder applies this in the Supabase SQL Editor as `postgres` after 0054: test first, then live. Safe to run twice.

drop function if exists app.payment_set_ref(uuid, text);
create or replace function app.payment_set_ref(p_payment_id uuid, p_expected_ref text, p_provider_ref text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  p app.payment;
begin
  select * into p from app.payment x where x.id = p_payment_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'status', null);
  end if;
  if p.provider <> 'khalti' or p.status <> 'pending' or p_provider_ref is null or p_provider_ref = '' then
    return jsonb_build_object('ok', false, 'code', 'not_pending', 'status', p.status);
  end if;
  if p.provider_ref is distinct from p_expected_ref then
    return jsonb_build_object('ok', false, 'code', 'ref_changed', 'status', p.status);
  end if;
  update app.payment x set provider_ref = p_provider_ref, updated_at = now(), version = x.version + 1 where x.id = p.id;
  return jsonb_build_object('ok', true, 'code', null, 'status', 'pending');
end $$;

revoke all on function app.payment_set_ref(uuid, text, text) from public, anon, authenticated;
grant execute on function app.payment_set_ref(uuid, text, text) to service_role;
