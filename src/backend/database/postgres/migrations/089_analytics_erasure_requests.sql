-- Analytics erasure queue (DPDP gap B23): one row per household whose product-analytics data must be deleted at the provider (PostHog).
-- Why: household erasure and withdrawal of the analytics grant delete the local outbox, but events already sent live on at the provider.
-- A worker drains this queue: it sets the person, then asks the provider to delete the person and their events.
-- No household column on purpose: the row must survive the erasure it serves, and it holds only the keyed distinct-id hash
-- (HMAC-SHA256 with ANALYTICS_DISTINCT_ID_SALT, the id the provider already knows), a closed state, a counter and times.
-- At most one open request per hash (partial unique index). Requested and given-up rows are purged 30 days later by the drain.
-- Rollback: DROP TABLE public.analytics_erasure_requests (synthetic-only database; a dropped queue only means unrequested deletions).
CREATE TABLE IF NOT EXISTS public.analytics_erasure_requests (
  id text PRIMARY KEY,
  distinct_id_hash text NOT NULL CHECK (distinct_id_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('pending', 'person_set', 'requested', 'gave_up')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at text NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS analytics_erasure_requests_open_hash_idx ON public.analytics_erasure_requests (distinct_id_hash) WHERE state IN ('pending', 'person_set');
CREATE INDEX IF NOT EXISTS analytics_erasure_requests_due_idx ON public.analytics_erasure_requests (state, next_attempt_at);

ALTER TABLE public.analytics_erasure_requests ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.analytics_erasure_requests FROM %I', api_role);
    END IF;
  END LOOP;
END
$$;
