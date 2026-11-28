-- Payment events and a derived order status (ADR 0042, CoverSaath #204). Extends 067 in place. Safe to run more than once.
--   policy_slot_payments gains plan_id, status_rank, attempted_at, superseded_at and updated_at, and its status takes four values
--   (created, attempted, failed, paid). payment_events is one row per accepted provider fact (webhook, checkout verify, reconcile),
--   deduplicated by provider_event_id and by body_sha256. CoverSaath never refunds (ADR 0042 Amendment 2026-11-27), so no refund
--   table, column, trigger or status exists.
--   Ids, amounts, currency, enums, a body hash and timestamps only: no raw provider body, no e-mail, phone, VPA or card field.
-- Paid payment id: the existing UNIQUE payment_id column is reused (no paid_payment_id). It is already written by the 067 code, already
--   classified in the column audit and already in the fixtures; rank 1 ties it, with paid_at, to a paid order.
-- Rank: status_rank is derived from status by BEFORE INSERT and BEFORE UPDATE triggers (paid 1, every other status 0) and the trigger
--   raises when an update would lower it, so a paid order can never be walked back to unpaid. Old writers that set only status keep working.
-- Order of work (matters): drop 067's two auto-named checks -> add columns -> backfill rank -> supersede duplicate open rows -> add named
--   checks -> partial unique index -> trigger. The index is last of the data steps because 067 never made create idempotent, so several
--   'created' rows for one household can already exist; building the index first would fail on them.
-- Row level security on with no policy on payment_events; anon, authenticated and PUBLIC hold nothing (see 016_data_api_lockdown.sql).
-- Household-linked, so household erasure deletes events, then orders (src/contracts/data-lifecycle.js). Events with a NULL
--   household_id are orphans (a signed event for an unknown order); they hold ids and amounts only and are purged by age.
-- Rollback: migrations are append-only and the project holds synthetic data only, so rollback is destructive: DROP TABLE
--   public.payment_events; drop the triggers policy_slot_payments_rank_insert / _update and the function
--   policy_slot_payments_rank_guard_fn; drop the index policy_slot_payments_one_open_order and the named checks; drop the added
--   columns (plan_id, status_rank, attempted_at, superseded_at, updated_at) from policy_slot_payments; restore 067's two checks;
--   then DELETE FROM schema_migrations WHERE version = '075_payment_events.sql'. Rows hold no real data in test mode.

-- 1. Drop 067's auto-named checks, found by definition (their names were generated). The named checks added below are skipped by name.
DO $$
DECLARE
  old_check record;
BEGIN
  FOR old_check IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.policy_slot_payments'::regclass AND contype = 'c'
      AND conname NOT IN ('policy_slot_payments_status_values', 'policy_slot_payments_status_rank_agree', 'policy_slot_payments_paid_needs_payment')
      AND (pg_get_constraintdef(oid) ~ '''created''.*''paid'''
        OR pg_get_constraintdef(oid) ~ 'payment_id IS NOT NULL.*paid_at IS NOT NULL')
  LOOP
    EXECUTE format('ALTER TABLE public.policy_slot_payments DROP CONSTRAINT %I', old_check.conname);
  END LOOP;
END
$$;

-- 2. New columns. Defaults keep every 067 insert valid.
ALTER TABLE public.policy_slot_payments
  ADD COLUMN IF NOT EXISTS plan_id text NOT NULL DEFAULT 'policy_slot' CHECK (plan_id ~ '^[a-z][a-z0-9_]{0,63}$'),
  ADD COLUMN IF NOT EXISTS status_rank smallint NOT NULL DEFAULT 0 CHECK (status_rank BETWEEN 0 AND 1),
  ADD COLUMN IF NOT EXISTS attempted_at text,
  ADD COLUMN IF NOT EXISTS superseded_at text,
  ADD COLUMN IF NOT EXISTS updated_at text;

-- 3. Backfill the rank from every status value (not only 'paid'), so a second run never pushes a paid row back to 0.
UPDATE public.policy_slot_payments
SET status_rank = CASE status WHEN 'paid' THEN 1 ELSE 0 END
WHERE status_rank <> CASE status WHEN 'paid' THEN 1 ELSE 0 END;

UPDATE public.policy_slot_payments SET updated_at = COALESCE(paid_at, created_at) WHERE updated_at IS NULL;

-- 4. Keep only the newest open row per household and plan. Older open rows (duplicate creates under 067) are marked superseded
--    before the unique index exists. A superseded order can still be paid later; it just no longer counts as "the open order".
UPDATE public.policy_slot_payments AS older
SET superseded_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE older.status_rank = 0 AND older.superseded_at IS NULL
  AND EXISTS (
    SELECT 1 FROM public.policy_slot_payments AS newer
    WHERE newer.household_id = older.household_id AND newer.plan_id = older.plan_id
      AND newer.status_rank = 0 AND newer.superseded_at IS NULL
      AND (newer.created_at, newer.id) > (older.created_at, older.id));

-- 5. Named checks (added only after the backfill, which would otherwise violate them).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.policy_slot_payments'::regclass AND conname = 'policy_slot_payments_status_values') THEN
    ALTER TABLE public.policy_slot_payments ADD CONSTRAINT policy_slot_payments_status_values
      CHECK (status IN ('created', 'attempted', 'failed', 'paid'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.policy_slot_payments'::regclass AND conname = 'policy_slot_payments_status_rank_agree') THEN
    ALTER TABLE public.policy_slot_payments ADD CONSTRAINT policy_slot_payments_status_rank_agree
      CHECK (status_rank = CASE status WHEN 'paid' THEN 1 ELSE 0 END);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.policy_slot_payments'::regclass AND conname = 'policy_slot_payments_paid_needs_payment') THEN
    ALTER TABLE public.policy_slot_payments ADD CONSTRAINT policy_slot_payments_paid_needs_payment
      CHECK ((status_rank >= 1) = (payment_id IS NOT NULL AND paid_at IS NOT NULL));
  END IF;
END
$$;

-- 6. One open (unpaid, not superseded) order per household and plan. The repository inserts with ON CONFLICT ... DO NOTHING against this
--    exact predicate and re-selects the winner; a caught 23505 would abort the surrounding transaction.
CREATE UNIQUE INDEX IF NOT EXISTS policy_slot_payments_one_open_order
  ON public.policy_slot_payments (household_id, plan_id) WHERE status_rank = 0 AND superseded_at IS NULL;

-- 7. Rank guard: derive the rank from the status on every write and refuse any update that would lower it.
CREATE OR REPLACE FUNCTION public.policy_slot_payments_rank_guard_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.status_rank := CASE NEW.status WHEN 'paid' THEN 1 ELSE 0 END;
  IF TG_OP = 'UPDATE' AND NEW.status_rank < OLD.status_rank THEN
    RAISE EXCEPTION 'policy_slot_payments status rank cannot decrease' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- One event per trigger (the catalog parity test requires exactly one), both running the same function.
DROP TRIGGER IF EXISTS policy_slot_payments_rank_guard ON public.policy_slot_payments;
DROP TRIGGER IF EXISTS policy_slot_payments_rank_insert ON public.policy_slot_payments;
CREATE TRIGGER policy_slot_payments_rank_insert BEFORE INSERT ON public.policy_slot_payments
FOR EACH ROW EXECUTE FUNCTION public.policy_slot_payments_rank_guard_fn();
DROP TRIGGER IF EXISTS policy_slot_payments_rank_update ON public.policy_slot_payments;
CREATE TRIGGER policy_slot_payments_rank_update BEFORE UPDATE ON public.policy_slot_payments
FOR EACH ROW EXECUTE FUNCTION public.policy_slot_payments_rank_guard_fn();

-- 8. payment_events: one row per accepted provider fact. No raw body and no personal field (ADR 0042 D4).
CREATE TABLE IF NOT EXISTS public.payment_events (
  id text PRIMARY KEY,
  household_id text REFERENCES public.households(id),
  order_row_id text REFERENCES public.policy_slot_payments(id),
  provider_event_id text NOT NULL UNIQUE CHECK (provider_event_id ~ '^[A-Za-z0-9_:.-]{1,128}$'),
  body_sha256 text UNIQUE CHECK (body_sha256 IS NULL OR body_sha256 ~ '^[0-9a-f]{64}$'),
  event_type text NOT NULL CHECK (event_type IN ('payment.authorized', 'payment.captured', 'payment.failed', 'order.paid', 'checkout.verified')),
  source text NOT NULL CHECK (source IN ('webhook', 'checkout', 'reconcile')),
  order_id text CHECK (order_id IS NULL OR length(order_id) BETWEEN 1 AND 100),
  payment_id text CHECK (payment_id IS NULL OR length(payment_id) BETWEEN 1 AND 100),
  amount_paise integer CHECK (amount_paise IS NULL OR amount_paise >= 0),
  currency text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  provider_status text CHECK (provider_status IS NULL OR provider_status ~ '^[a-z_]{1,32}$'),
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[A-Z_]{1,64}$'),
  received_at text NOT NULL
);

CREATE INDEX IF NOT EXISTS payment_events_order_id_idx ON public.payment_events (order_id);
CREATE INDEX IF NOT EXISTS payment_events_household_idx ON public.payment_events (household_id);
CREATE INDEX IF NOT EXISTS payment_events_order_row_idx ON public.payment_events (order_row_id);
CREATE INDEX IF NOT EXISTS payment_events_payment_id_idx ON public.payment_events (payment_id);
CREATE INDEX IF NOT EXISTS payment_events_received_at_idx ON public.payment_events (received_at) WHERE household_id IS NULL;

-- 9. Row level security and revokes, in the same migration as the tables (tests/rls-coverage.test.mjs).
ALTER TABLE public.payment_events ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['payment_events'] LOOP
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', table_name, api_role);
      END IF;
    END LOOP;
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', table_name);
  END LOOP;
END
$$;
