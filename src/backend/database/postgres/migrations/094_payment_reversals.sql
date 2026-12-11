-- Provider-side refunds, disputes and chargebacks (ARCH-LEDGER D2). Knowvia never starts a refund; it records what Razorpay reports.
--   policy_slot_payments gains two terminal statuses of rank 2, 'refunded' and 'charged_back', plus refunded_paise, dispute_state and
--   reversed_at. payment_events gains provider_object_id (the refund or dispute id, used to count each refund once) and accepts the
--   refund and dispute event types. The slot counting rule lives in policy-slot-repository.js counts(): status = 'paid' and no open or
--   lost dispute. A partial refund keeps status 'paid' and the slot; only the amount is recorded.
--   dispute_state is NULL (no dispute), 'open', 'won', 'lost' or 'closed' (closed without a lost outcome).
-- The rank guard keeps ranks from falling: paid (1) can become refunded or charged_back (2), never the other way back.
-- 075's rank-range check and its event_type check were created unnamed; they are found by definition (as 075 did for 067's checks), dropped
--   and re-added by name so later migrations can match them by name.
-- Safe to run more than once (columns and named checks are guarded, the function is CREATE OR REPLACE).
-- Rollback (synthetic data only, before any live reversal row): drop the added columns, the index and the named checks below, restore 075's
--   checks and rank function body, DELETE FROM schema_migrations WHERE version = '094_payment_reversals.sql'. Once live rows exist: forward-only.

-- 1. Columns. refunded_paise and dispute_state are plain values recomputed from every stored fact (payment-state.js).
ALTER TABLE public.policy_slot_payments
  ADD COLUMN IF NOT EXISTS refunded_paise integer NOT NULL DEFAULT 0 CHECK (refunded_paise >= 0),
  ADD COLUMN IF NOT EXISTS dispute_state text CHECK (dispute_state IS NULL OR dispute_state IN ('open', 'won', 'lost', 'closed')),
  ADD COLUMN IF NOT EXISTS reversed_at text;

ALTER TABLE public.payment_events
  ADD COLUMN IF NOT EXISTS provider_object_id text CHECK (provider_object_id IS NULL OR provider_object_id ~ '^[A-Za-z0-9_]{1,100}$');

-- 2. Checks. Only constraint definitions change here, never rows, so the append-only trigger of 093 is not involved.
DO $$
DECLARE
  old_check record;
BEGIN
  -- 075's auto-named "status_rank BETWEEN 0 AND 1", matched by definition (pg_get_constraintdef normalises BETWEEN).
  FOR old_check IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.policy_slot_payments'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ~ 'status_rank'
      AND conname NOT IN ('policy_slot_payments_status_values', 'policy_slot_payments_status_rank_agree',
                          'policy_slot_payments_paid_needs_payment', 'policy_slot_payments_status_rank_range')
  LOOP
    EXECUTE format('ALTER TABLE public.policy_slot_payments DROP CONSTRAINT %I', old_check.conname);
  END LOOP;

  ALTER TABLE public.policy_slot_payments DROP CONSTRAINT IF EXISTS policy_slot_payments_status_values;
  ALTER TABLE public.policy_slot_payments DROP CONSTRAINT IF EXISTS policy_slot_payments_status_rank_agree;
  ALTER TABLE public.policy_slot_payments ADD CONSTRAINT policy_slot_payments_status_values
    CHECK (status IN ('created', 'attempted', 'failed', 'paid', 'refunded', 'charged_back'));
  ALTER TABLE public.policy_slot_payments ADD CONSTRAINT policy_slot_payments_status_rank_agree
    CHECK (status_rank = CASE status WHEN 'paid' THEN 1 WHEN 'refunded' THEN 2 WHEN 'charged_back' THEN 2 ELSE 0 END);
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.policy_slot_payments'::regclass AND conname = 'policy_slot_payments_status_rank_range') THEN
    ALTER TABLE public.policy_slot_payments ADD CONSTRAINT policy_slot_payments_status_rank_range CHECK (status_rank BETWEEN 0 AND 2);
  END IF;

  -- 075's unnamed event_type check, matched by definition on 'checkout.verified'.
  FOR old_check IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.payment_events'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ~ 'checkout\.verified' AND conname <> 'payment_events_event_type_values'
  LOOP
    EXECUTE format('ALTER TABLE public.payment_events DROP CONSTRAINT %I', old_check.conname);
  END LOOP;
  ALTER TABLE public.payment_events DROP CONSTRAINT IF EXISTS payment_events_event_type_values;
  ALTER TABLE public.payment_events ADD CONSTRAINT payment_events_event_type_values CHECK (event_type IN (
    'payment.authorized', 'payment.captured', 'payment.failed', 'order.paid', 'checkout.verified',
    'refund.created', 'refund.processed', 'refund.failed', 'refund.speed_changed',
    'payment.dispute.created', 'payment.dispute.won', 'payment.dispute.lost', 'payment.dispute.closed',
    'payment.dispute.under_review', 'payment.dispute.action_required'));
END
$$;

-- 3. Rank function: refunded and charged_back are rank 2. Same shape as 075, so the two existing triggers keep working.
CREATE OR REPLACE FUNCTION public.policy_slot_payments_rank_guard_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.status_rank := CASE NEW.status WHEN 'paid' THEN 1 WHEN 'refunded' THEN 2 WHEN 'charged_back' THEN 2 ELSE 0 END;
  IF TG_OP = 'UPDATE' AND NEW.status_rank < OLD.status_rank THEN
    RAISE EXCEPTION 'policy_slot_payments status rank cannot decrease' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE INDEX IF NOT EXISTS payment_events_provider_object_idx ON public.payment_events (provider_object_id) WHERE provider_object_id IS NOT NULL;
