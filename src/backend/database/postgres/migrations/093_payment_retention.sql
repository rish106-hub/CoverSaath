-- Payment retention ledger (ARCH-LEDGER D1). Household erasure keeps payment rows as pseudonymous transaction records
-- instead of deleting them; a trigger computes retain_until; payment_events becomes append-only except orphan adoption,
-- the 30-day orphan purge and the retention purge. FOR LEGAL REVIEW: retention period (verify with CA/counsel).
-- Safe to run more than once (functions are CREATE OR REPLACE, triggers are dropped first, columns and checks are guarded).
--   policy_slot_payments gains erased_at and retain_until (ISO text, like every other timestamp) and adult_id becomes nullable, so
--   erasure can clear the link to the adult and the adult row can be pruned while the money trail stays.
--   retain_until is owned by the trigger: paid orders are kept until the end of the Indian financial year of paid_at plus 8 years,
--   orders that never captured money are kept 30 days after erasure (the orphan window, so a late capture still finds its order).
--   Every check runs against the database clock (now()), never an application value or a session flag.
-- Trigger order on policy_slot_payments: BEFORE triggers fire in name order, so policy_slot_payments_rank_update (075) runs before
--   policy_slot_payments_retention_update and the retention trigger sees the derived status_rank.
-- Rollback (synthetic data only, before any live row): drop the seven triggers and four functions below (payment_retain_until_fn,
--   policy_slot_payments_retention_guard_fn, payment_events_append_only_fn, payment_no_truncate_fn), the index, the two named
--   checks, the columns erased_at and retain_until, restore adult_id NOT NULL (only if no row has it NULL), and
--   DELETE FROM schema_migrations WHERE version = '093_payment_retention.sql'. Once live rows exist: forward-only.

-- 1. Columns, then the two named checks.
ALTER TABLE public.policy_slot_payments
  ADD COLUMN IF NOT EXISTS erased_at text,
  ADD COLUMN IF NOT EXISTS retain_until text,
  ALTER COLUMN adult_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.policy_slot_payments'::regclass AND conname = 'policy_slot_payments_adult_until_erased') THEN
    ALTER TABLE public.policy_slot_payments ADD CONSTRAINT policy_slot_payments_adult_until_erased
      CHECK (adult_id IS NOT NULL OR erased_at IS NOT NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.policy_slot_payments'::regclass AND conname = 'policy_slot_payments_retain_needs_erased') THEN
    ALTER TABLE public.policy_slot_payments ADD CONSTRAINT policy_slot_payments_retain_needs_erased
      CHECK (retain_until IS NULL OR erased_at IS NOT NULL);
  END IF;
END
$$;

-- 2. The one place that holds the retention constants: 8 years after the financial year of paid_at, and 30 days for unpaid orders.
-- FOR LEGAL REVIEW: verify with CA/counsel (Companies Act 2013 s.128(5) 8 FYs; CGST Act s.36 72 months from annual-return due date).
-- The financial year runs 1 April to 31 March in Asia/Kolkata, so its end is 31 March 23:59:59.999 IST of the year in which paid_at
-- falls (this year if paid_at is in January to March, next year if in April to December); 8 years are added to that.
-- STABLE, not IMMUTABLE: text-to-timestamptz casts are not immutable. Every conversion names its zone explicitly, so the
-- session TimeZone never changes the result (proved by a test run under SET TimeZone = 'America/New_York').
CREATE OR REPLACE FUNCTION public.payment_retain_until_fn(rank smallint, paid_at text, erased_at text) RETURNS text
LANGUAGE sql STABLE SET search_path TO pg_catalog, public, pg_temp AS $$
  SELECT to_char(
    (CASE WHEN rank >= 1 AND paid_at IS NOT NULL THEN
        make_timestamptz(
          (extract(year FROM (paid_at::timestamptz AT TIME ZONE 'Asia/Kolkata'))::int
            + CASE WHEN extract(month FROM (paid_at::timestamptz AT TIME ZONE 'Asia/Kolkata')) >= 4 THEN 1 ELSE 0 END) + 8,
          3, 31, 23, 59, 59.999, 'Asia/Kolkata')
      -- The 30-day branch adds the interval to a UTC timestamp without time zone, so no DST shift applies.
      ELSE ((erased_at::timestamptz AT TIME ZONE 'UTC') + interval '30 days') AT TIME ZONE 'UTC'
    END) AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

-- 3. Refusals share one error code (restrict_violation, 23001) so callers and tests can tell them from a CHECK violation.
CREATE OR REPLACE FUNCTION public.payment_no_truncate_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END
$$;

-- 4. policy_slot_payments: identity and erasure columns are fixed, retain_until is trigger-owned, deletes wait for retain_until.
-- created_at stays writable (tests/payments-reconcile.test.mjs back-dates it) and so do the status columns, so a capture or a
-- chargeback that arrives after erasure is still applied (and extends retention, never shortens it: greatest(old, new)).
CREATE OR REPLACE FUNCTION public.policy_slot_payments_retention_guard_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
DECLARE
  now_text text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.erased_at IS NOT NULL OR NEW.retain_until IS NOT NULL THEN
      RAISE EXCEPTION 'policy_slot_payments erasure columns are set by erasure only' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.retain_until IS NOT NULL AND OLD.retain_until < now_text THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'policy_slot_payments rows are kept until retain_until' USING ERRCODE = 'restrict_violation';
  END IF;
  -- UPDATE
  IF (NEW.id, NEW.household_id, NEW.order_id, NEW.amount_paise, NEW.currency, NEW.provider, NEW.provider_mode, NEW.plan_id)
     IS DISTINCT FROM (OLD.id, OLD.household_id, OLD.order_id, OLD.amount_paise, OLD.currency, OLD.provider, OLD.provider_mode, OLD.plan_id)
     OR (OLD.paid_at IS NOT NULL AND NEW.paid_at IS DISTINCT FROM OLD.paid_at)        -- write-once: retention keys on paid_at
     OR (OLD.payment_id IS NOT NULL AND NEW.payment_id IS DISTINCT FROM OLD.payment_id)
     OR (OLD.erased_at IS NOT NULL AND NEW.erased_at IS DISTINCT FROM OLD.erased_at)
     OR (NEW.adult_id IS DISTINCT FROM OLD.adult_id AND (NEW.adult_id IS NOT NULL OR NEW.erased_at IS NULL)) THEN
    RAISE EXCEPTION 'policy_slot_payments identity and erasure columns are fixed' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.erased_at IS NULL THEN
    NEW.retain_until := NULL;
  ELSE
    NEW.retain_until := greatest(OLD.retain_until, public.payment_retain_until_fn(NEW.status_rank, NEW.paid_at, NEW.erased_at));
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS policy_slot_payments_retention_insert ON public.policy_slot_payments;
CREATE TRIGGER policy_slot_payments_retention_insert BEFORE INSERT ON public.policy_slot_payments
FOR EACH ROW EXECUTE FUNCTION public.policy_slot_payments_retention_guard_fn();
DROP TRIGGER IF EXISTS policy_slot_payments_retention_update ON public.policy_slot_payments;
CREATE TRIGGER policy_slot_payments_retention_update BEFORE UPDATE ON public.policy_slot_payments
FOR EACH ROW EXECUTE FUNCTION public.policy_slot_payments_retention_guard_fn();
DROP TRIGGER IF EXISTS policy_slot_payments_retention_delete ON public.policy_slot_payments;
CREATE TRIGGER policy_slot_payments_retention_delete BEFORE DELETE ON public.policy_slot_payments
FOR EACH ROW EXECUTE FUNCTION public.policy_slot_payments_retention_guard_fn();
DROP TRIGGER IF EXISTS policy_slot_payments_no_truncate ON public.policy_slot_payments;
CREATE TRIGGER policy_slot_payments_no_truncate BEFORE TRUNCATE ON public.policy_slot_payments
FOR EACH STATEMENT EXECUTE FUNCTION public.payment_no_truncate_fn();

-- 5. payment_events: append-only. Allowed: orphan adoption (household_id and order_row_id go from NULL to a value, nothing else
-- changes), deletion of an orphan older than 30 days, and deletion of the events of an order whose retain_until has passed.
CREATE OR REPLACE FUNCTION public.payment_events_append_only_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
DECLARE
  now_text text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.household_id IS NULL AND OLD.order_row_id IS NULL AND NEW.household_id IS NOT NULL AND NEW.order_row_id IS NOT NULL
       AND (to_jsonb(NEW) - 'household_id' - 'order_row_id') = (to_jsonb(OLD) - 'household_id' - 'order_row_id') THEN
      RETURN NEW;  -- orphan adoption (policy-slot-repository.js adoptOrphans)
    END IF;
    RAISE EXCEPTION 'payment_events is append-only' USING ERRCODE = 'restrict_violation';
  END IF;
  -- DELETE
  IF OLD.household_id IS NULL AND OLD.order_row_id IS NULL
     AND OLD.received_at < to_char((now() - interval '30 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') THEN
    RETURN OLD;  -- orphan purge
  END IF;
  IF EXISTS (SELECT 1 FROM public.policy_slot_payments o WHERE o.id = OLD.order_row_id AND o.retain_until IS NOT NULL AND o.retain_until < now_text) THEN
    RETURN OLD;  -- retention purge
  END IF;
  RAISE EXCEPTION 'payment_events is append-only' USING ERRCODE = 'restrict_violation';
END
$$;

DROP TRIGGER IF EXISTS payment_events_append_only_update ON public.payment_events;
CREATE TRIGGER payment_events_append_only_update BEFORE UPDATE ON public.payment_events
FOR EACH ROW EXECUTE FUNCTION public.payment_events_append_only_fn();
DROP TRIGGER IF EXISTS payment_events_append_only_delete ON public.payment_events;
CREATE TRIGGER payment_events_append_only_delete BEFORE DELETE ON public.payment_events
FOR EACH ROW EXECUTE FUNCTION public.payment_events_append_only_fn();
DROP TRIGGER IF EXISTS payment_events_no_truncate ON public.payment_events;
CREATE TRIGGER payment_events_no_truncate BEFORE TRUNCATE ON public.payment_events
FOR EACH STATEMENT EXECUTE FUNCTION public.payment_no_truncate_fn();

-- 6. The retention purge scans by retain_until.
CREATE INDEX IF NOT EXISTS policy_slot_payments_retain_until_idx ON public.policy_slot_payments (retain_until) WHERE retain_until IS NOT NULL;
