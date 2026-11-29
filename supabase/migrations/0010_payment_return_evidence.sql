-- 0010_payment_return_evidence — S1.7, after the independent review's round 5 (finding 1): the order link that a
-- verified Checkout return earns is found again on every later read of the attempt, whatever that payment's status is
-- by then (docs/database-changes/S1.7-0010-payment-return-evidence.md;
-- docs/code-reviews/S1.7-razorpay-verification-review.md → "Implementation PR, round 5";
-- docs/TECH-ARCHITECTURE.md §4 row 0010).
--
-- Why a sixth S1.7 migration: 0005–0009 are applied on TEST and are never edited. The server hands out an order's
-- link (D-61) only once a verified payment signal stands on record for it. payment_return_state's answer counts the
-- order's payments by their rows' status, and a signed failure leaves the row failed — before the verified return or
-- after it — so that answer cannot tell the server that a return verified. Every deployed S1.7 reader parses that
-- answer strictly (src/lib/server/payments/store.ts, src/lib/schemas/order-confirmation.ts): no key may be added to
-- it. The evidence is therefore a read of its own, and no existing function changes.
--
-- What changes (one new function — no table, column, index, policy, existing function or row):
--   * payment_return_verified(text): by the SHA-256 of an attempt key, whether a verified Checkout return stands on
--     record for that attempt's order — the payment.return.verified audit row that payment_return_state alone writes
--     (actor system, reason checkout_signature), once per payment and only after the server has verified Checkout's
--     signature over the order's stored provider order id and that payment id, naming a payment row of that order.
--     NULL when no checkout attempt has that hash (the lookup payment_return_state makes). A plain read under no lock.
--
-- House style of 0004–0009: plpgsql, pinned empty search_path, never SECURITY DEFINER, EXECUTE revoked from
-- public, anon and authenticated and granted to service_role only; no BEGIN/COMMIT (the CLI applies the file as one
-- unit). The function is also STABLE — the first payment function to say so: it only reads, and Postgres refuses a
-- write inside a STABLE function. Paired with supabase/rollbacks/0010_payment_return_evidence.down.sql, which drops
-- it and deletes nothing.

create or replace function public.payment_return_verified(p_attempt_hash text)
returns boolean
language plpgsql
stable
set search_path = ''
as $fn$
begin
  if coalesce(p_attempt_hash !~ '^[0-9a-f]{64}$', true) then
    raise exception 'payment: invalid_request' using errcode = 'ZP001';
  end if;

  -- The order payment_return_state finds for this hash, through its checkout row as there; no row — no such attempt —
  -- answers NULL.
  return (
    select exists (
             -- The row payment_return_state writes once per payment, after the server has verified Checkout's signature
             -- over this order's stored provider order id and that payment id: its action, actor and reason, naming a
             -- payment row of this order. audit_log takes no update and no delete (0002), so this only accumulates.
             select 1
               from public.audit_log a
              where a.entity_type = 'order'
                and a.entity_id = o.id::text
                and a.action = 'payment.return.verified'
                and a.actor_type = 'system'
                and a.reason = 'checkout_signature'
                and exists (
                  select 1
                    from public.payment_attempts p
                   where p.order_id = o.id
                     and p.provider_order_state is null
                     and p.provider = 'razorpay'
                     and p.provider_payment_id = a.external_ref))
      from public.orders o
      join public.payment_attempts pa
        on pa.order_id = o.id and pa.provider_order_state is not null
     where o.checkout_attempt_hash = p_attempt_hash);
end;
$fn$;

comment on function public.payment_return_verified(text) is
  'S1.7 (0010): whether a verified Checkout return stands on record for the order of a checkout attempt, by the SHA-256 of its attempt key — the payment.return.verified audit row that payment_return_state alone writes (actor system, reason checkout_signature), once per payment and only after the server has verified Checkout''s signature for this order and that payment, naming a payment row of this order — whatever that payment''s status is now. The server reads it to give the order''s link (D-61) when no payment of the order is reported, authorised or captured: a signed failure, before the return or after it, leaves that payment''s row failed. NULL when no such attempt exists. A plain read under no lock: never a write, never a confirmation or a review. No personal data. EXECUTE for service_role only; pinned empty search_path; STABLE; not SECURITY DEFINER.';

revoke execute on function public.payment_return_verified(text) from public, anon, authenticated;
grant execute on function public.payment_return_verified(text) to service_role;
