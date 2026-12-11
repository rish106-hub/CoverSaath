-- Payment retention ledger (ARCH-LEDGER D1). Household erasure keeps payment rows as pseudonymous transaction records
-- instead of deleting them; a trigger computes retain_until; payment_events becomes append-only except orphan adoption,
-- the 30-day orphan purge and the retention purge. FOR LEGAL REVIEW: retention period (verify with CA/counsel).
-- WHO CAN BYPASS THIS: an owner or superuser of the table can DISABLE the triggers below (ALTER TABLE ... DISABLE TRIGGER) or
--   rewrite rows with session_replication_role. These guarantees therefore hold only once the API connects as the S1 runtime role
--   (knowvia_runtime, see docs/reference/runbooks/db-roles.md), which owns nothing and holds no such right. Prod probe 2026-12-11:
--   the API database role is a superuser (rolsuper = t), so until that cutover the protection is NOT in force. LIVE BLOCKER.
-- DB-stamped basis: erased_at is set to the database clock when it goes from NULL to a value (an application value is ignored), and
--   paid_recorded_at is stamped from the database clock when the order first reaches rank 1 (set once). The retention basis is the
--   latest of paid_at, paid_recorded_at, the earliest capture fact and erased_at, so a backdated paid_at or erased_at cannot shorten retention.
-- Captured money is always kept long: an order with ANY capture fact (payment.captured or order.paid) in payment_events takes the
--   financial-year branch even when it stayed unpaid (a mismatched amount leaves status_rank 0 while money moved, payment-state.js).
--   Remaining gap: a capture that arrives after an unpaid, erased order was already purged (day 31) has no order row left and is
--   stored as an orphan; it is purged by age after 30 days.
-- Safe to run more than once (functions are CREATE OR REPLACE, triggers are dropped first, columns and checks are guarded).
--   policy_slot_payments gains erased_at, retain_until and paid_recorded_at (ISO text, like every other timestamp) and adult_id becomes nullable, so
--   erasure can clear the link to the adult and the adult row can be pruned while the money trail stays.
--   retain_until is owned by the trigger: orders that captured money are kept until the end of the Indian financial year of the
--   retention basis plus 8 years, orders that never captured money are kept 30 days after erasure (the orphan window, so a late capture still finds its order).
--   Every check runs against the database clock (now()), never an application value or a session flag.
-- Trigger order on policy_slot_payments: BEFORE triggers fire in name order, so policy_slot_payments_rank_update (075) runs before
--   policy_slot_payments_retention_update and the retention trigger sees the derived status_rank.
-- Rollback (synthetic data only, before any live row): drop the seven triggers and five functions below (payment_retain_until_fn, payment_order_retention_end,
--   policy_slot_payments_retention_guard_fn, payment_events_append_only_fn, payment_no_truncate_fn), the index, the two named
--   checks, the columns erased_at, retain_until and paid_recorded_at, restore adult_id NOT NULL (only if no row has it NULL), and
--   DELETE FROM schema_migrations WHERE version = '093_payment_retention.sql'. Once live rows exist: forward-only.

-- 1. Columns, then the two named checks.
ALTER TABLE public.policy_slot_payments
  ADD COLUMN IF NOT EXISTS erased_at text,
  ADD COLUMN IF NOT EXISTS retain_until text,
  ADD COLUMN IF NOT EXISTS paid_recorded_at text,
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

-- 2. The one place that holds the retention constants: 8 years after the financial year of the basis, and 30 days for orders that
-- never captured money.
-- FOR LEGAL REVIEW: verify with CA/counsel (Companies Act 2013 s.128(5) 8 FYs; CGST Act s.36 72 months from annual-return due date).
-- Basis (orders that captured money only) = the latest of paid_at (rank 1 only), paid_recorded_at (database clock when the order first
-- became paid), the earliest capture fact of the order and erased_at (database clock), so retention is never before the financial
-- year of the erasure plus 8 years, whatever dates the provider facts carry. The financial year runs 1 April to 31 March in Asia/Kolkata, so its end is 31 March 23:59:59.999 IST
-- of the year in which the basis falls (this year if January to March, next year if April to December); 8 years are added.
-- STABLE, not IMMUTABLE: text-to-timestamptz casts are not immutable and it reads payment_events. Every conversion names its zone
-- explicitly, so the session TimeZone never changes the result (proved by a test run under SET TimeZone = 'America/New_York').
CREATE OR REPLACE FUNCTION public.payment_retain_until_fn(p_order_row_id text, p_rank smallint, p_paid_at text, p_paid_recorded_at text, p_erased_at text) RETURNS text
LANGUAGE sql STABLE SET search_path TO pg_catalog, public, pg_temp AS $$
  SELECT to_char(
    (CASE WHEN basis.at IS NOT NULL THEN
        make_timestamptz(
          (extract(year FROM (basis.at::timestamptz AT TIME ZONE 'Asia/Kolkata'))::int
            + CASE WHEN extract(month FROM (basis.at::timestamptz AT TIME ZONE 'Asia/Kolkata')) >= 4 THEN 1 ELSE 0 END) + 8,
          3, 31, 23, 59, 59.999, 'Asia/Kolkata')
      -- The 30-day branch adds the interval to a UTC timestamp without time zone, so no DST shift applies.
      ELSE ((p_erased_at::timestamptz AT TIME ZONE 'UTC') + interval '30 days') AT TIME ZONE 'UTC'
    END) AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  FROM (SELECT CASE WHEN captured.at IS NOT NULL THEN greatest(captured.at, p_erased_at) END AS at FROM (SELECT greatest(
    CASE WHEN p_rank >= 1 THEN p_paid_at END,
    p_paid_recorded_at,
    (SELECT min(e.received_at) FROM public.payment_events e WHERE e.order_row_id = p_order_row_id AND e.event_type IN ('payment.captured', 'order.paid'))
  ) AS at) AS captured) AS basis
$$;

-- The retention end of an erased order as it stands NOW: the stored value, or a later one if a capture fact arrived after erasure
-- (an after-erasure capture can leave the order row untouched, so retain_until alone can be stale). NULL for an order that is not erased.
-- Every delete check and the retention purge use this, never the stored value alone.
CREATE OR REPLACE FUNCTION public.payment_order_retention_end(p_order_row_id text) RETURNS text
LANGUAGE sql STABLE SET search_path TO pg_catalog, public, pg_temp AS $$
  SELECT greatest(o.retain_until, public.payment_retain_until_fn(o.id, o.status_rank, o.paid_at, o.paid_recorded_at, o.erased_at))
  FROM public.policy_slot_payments o WHERE o.id = p_order_row_id AND o.erased_at IS NOT NULL
$$;

-- 3. Refusals share one error code (restrict_violation, 23001) so callers and tests can tell them from a CHECK violation.
CREATE OR REPLACE FUNCTION public.payment_no_truncate_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END
$$;

-- Orders that were already paid before this migration have no recorded time; the migration time is the conservative stand-in
-- (a later basis only lengthens retention). Runs before the triggers below exist on a first run.
UPDATE public.policy_slot_payments
SET paid_recorded_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
WHERE status_rank >= 1 AND paid_recorded_at IS NULL;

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
    -- status_rank is already derived (policy_slot_payments_rank_insert fires first). An application value is never kept.
    NEW.paid_recorded_at := CASE WHEN NEW.status_rank >= 1 THEN now_text END;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF public.payment_order_retention_end(OLD.id) < now_text THEN RETURN OLD; END IF;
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
  -- Database clock only: a caller cannot backdate erasure or payment to shorten retention. Both columns are write-once.
  IF OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL THEN NEW.erased_at := now_text; END IF;
  IF OLD.paid_recorded_at IS NOT NULL THEN NEW.paid_recorded_at := OLD.paid_recorded_at;
  ELSIF OLD.status_rank = 0 AND NEW.status_rank >= 1 THEN NEW.paid_recorded_at := now_text;
  ELSE NEW.paid_recorded_at := NULL;  -- a row that was already paid before migration 093 has no recorded time
  END IF;
  IF NEW.erased_at IS NULL THEN
    NEW.retain_until := NULL;
  ELSE
    NEW.retain_until := greatest(OLD.retain_until, public.payment_retain_until_fn(NEW.id, NEW.status_rank, NEW.paid_at, NEW.paid_recorded_at, NEW.erased_at));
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
  IF public.payment_order_retention_end(OLD.order_row_id) < now_text THEN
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
