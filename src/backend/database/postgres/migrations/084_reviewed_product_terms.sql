-- Reviewed product terms (FS1, ADR 0048): insurer terms that the owner has read on the printed wording, quote-checked and imported. A
-- PRODUCT-level, GLOBAL table, like network_hospitals (055): there is no household, member, case, holding or consent column and it must
-- never get one. The values are public product terms printed in an insurer's wording, with no link to any person, so they are not sealed.
-- FOR LEGAL REVIEW.
--   fss_version_id   the reference service's product version id (opaque text, no foreign key). There is deliberately NO UIN column: the UIN
--                    stays in the import file only.
--   document_sha256  sha of the wording document the quote was read from; a reader serves a row only while the linked pack has the same sha.
--   fact_key         registry-shaped fact name (waiting_ped, room_rent_limit, ...).
--   headline         true only for an unqualified term (no conditions, no exceptions); only headline rows are ever served as a plain answer.
--   quote, quote2    the printed words that back the value (second span optional); page_number and page_sha256 locate them.
--   review_hash      hash of the reviewed sheet row, so a later import can tell a changed review from a repeat.
--   reviewed_by      always 'owner'. reviewed_at, superseded_at, created_at are ISO-8601 text, like the other stores.
--   import_batch     the importer's batch label; retiring a batch stamps superseded_at on its current rows.
-- Append-only: a row is never edited. The only change a trigger allows is stamping superseded_at once on a current row. DELETE stays allowed
-- (retire a product). At most one current row exists per (fss_version_id, fact_key).
-- Row level security on with no policy; Data API roles hold nothing (see 016_data_api_lockdown.sql).
-- Rollback: expand-only. Turn the reader flag off (T4), or retire the batch (stamp superseded_at). A synthetic-only project may
--   DROP TABLE public.reviewed_product_terms and DELETE FROM schema_migrations WHERE version = '084_reviewed_product_terms.sql'.
CREATE TABLE IF NOT EXISTS public.reviewed_product_terms (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100 AND id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]*$'),
  fss_version_id text NOT NULL CHECK (length(fss_version_id) BETWEEN 1 AND 100),
  document_sha256 char(64) NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
  fact_key text NOT NULL CHECK (fact_key ~ '^[a-z][a-z0-9_]{2,63}$'),
  value_json jsonb NOT NULL,
  headline boolean NOT NULL,
  conditions text[] NOT NULL DEFAULT '{}',
  exceptions text[] NOT NULL DEFAULT '{}',
  scope_note text CHECK (scope_note IS NULL OR length(scope_note) <= 300),
  page_number integer NOT NULL CHECK (page_number > 0),
  page_sha256 char(64) NOT NULL CHECK (page_sha256 ~ '^[0-9a-f]{64}$'),
  quote text NOT NULL CHECK (length(quote) BETWEEN 12 AND 200),
  quote2 text CHECK (quote2 IS NULL OR length(quote2) BETWEEN 3 AND 200),
  review_hash char(64) NOT NULL CHECK (review_hash ~ '^[0-9a-f]{64}$'),
  reviewed_by text NOT NULL CHECK (reviewed_by = 'owner'),
  reviewed_at text NOT NULL CHECK (length(reviewed_at) BETWEEN 10 AND 40),
  import_batch text NOT NULL CHECK (length(import_batch) BETWEEN 1 AND 100),
  superseded_at text CHECK (superseded_at IS NULL OR length(superseded_at) BETWEEN 10 AND 40),
  created_at text NOT NULL CHECK (length(created_at) BETWEEN 10 AND 40),
  CHECK (NOT headline OR (cardinality(conditions) = 0 AND cardinality(exceptions) = 0))
);
CREATE UNIQUE INDEX IF NOT EXISTS reviewed_product_terms_one_current ON public.reviewed_product_terms (fss_version_id, fact_key) WHERE superseded_at IS NULL;
CREATE INDEX IF NOT EXISTS reviewed_product_terms_batch_idx ON public.reviewed_product_terms (import_batch);

-- Append-only: the one allowed UPDATE stamps superseded_at on a current row, and nothing else changes.
CREATE OR REPLACE FUNCTION public.reviewed_product_terms_immutable_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.superseded_at IS NULL AND NEW.superseded_at IS NOT NULL
     AND (to_jsonb(NEW) - 'superseded_at') = (to_jsonb(OLD) - 'superseded_at') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'reviewed product term is append-only: only superseded_at may be stamped, once';
END;
$$;
DROP TRIGGER IF EXISTS reviewed_product_terms_immutable ON public.reviewed_product_terms;
CREATE TRIGGER reviewed_product_terms_immutable BEFORE UPDATE ON public.reviewed_product_terms FOR EACH ROW EXECUTE FUNCTION public.reviewed_product_terms_immutable_fn();

ALTER TABLE public.reviewed_product_terms ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.reviewed_product_terms FROM %I', api_role);
    END IF;
  END LOOP;
  REVOKE ALL ON TABLE public.reviewed_product_terms FROM PUBLIC;
END
$$;
