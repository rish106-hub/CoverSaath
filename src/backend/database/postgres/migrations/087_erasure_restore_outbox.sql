-- Restore ledger outbox (DPDP gap B17): one row per erasure, written in the same transaction as the erasure.
-- Why: a backup restore brings erased households back. A host timer ships these rows to the off-database ledger
-- (S3, prefix erasure-ledger/api/) and a re-apply script erases every match after a restore.
-- No household column on purpose: the row must survive the erasure it records, and it holds only a keyed hash
-- (HMAC-SHA256 with ERASURE_RESTORE_LEDGER_SALT), a closed kind and reason, and a time. Never an id or text.
-- Rows are deleted by the host shipper after upload.
-- Rollback: DROP TABLE public.erasure_restore_outbox (synthetic-only database; shipped entries live in the ledger).
CREATE TABLE IF NOT EXISTS public.erasure_restore_outbox (
  id text PRIMARY KEY CHECK (id ~ '^rledger-[0-9a-f-]{36}$'),
  kind text NOT NULL CHECK (kind IN ('household', 'case', 'member', 'document', 'consent_grant')),
  id_hash text NOT NULL CHECK (id_hash ~ '^[0-9a-f]{64}$'),
  reason text NOT NULL CHECK (reason IN ('data_subject_request', 'retention_expired')),
  occurred_at text NOT NULL
);

CREATE INDEX IF NOT EXISTS erasure_restore_outbox_occurred_idx ON public.erasure_restore_outbox (occurred_at, id);

ALTER TABLE public.erasure_restore_outbox ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.erasure_restore_outbox FROM %I', api_role);
    END IF;
  END LOOP;
END
$$;
