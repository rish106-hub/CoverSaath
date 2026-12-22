-- Product term reads (TPR W2): machine reads (rule reader, model A, model B) of PUBLIC insurer wording, one row per reader per term per
-- document. GLOBAL and product-level like reviewed_product_terms (084): no household, holding, member, case, consent or document-owner column,
-- and it must never get one. Values are public product terms, so nothing is sealed. A machine row is never 'reviewed': only the owner import
-- into reviewed_product_terms unlocks a plain answer. FOR LEGAL REVIEW.
--   read group  (fss_version_id, document_sha256, term_key, catalogue_version); every reader row of a group is written in one call.
--   read_hash   sha of the row's read content, so a repeat write is told apart from a changed read.
-- Append-only: the only change allowed is stamping superseded_at once on a current row. DELETE stays allowed (retire a product).
-- Rollback: expand-only. Nothing reads it in S1. A synthetic-only project may DROP TABLE public.product_term_reads and
--   DELETE FROM schema_migrations WHERE version = '096_product_term_reads.sql'.
CREATE TABLE IF NOT EXISTS public.product_term_reads (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100 AND id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]*$'),
  fss_version_id text NOT NULL CHECK (length(fss_version_id) BETWEEN 1 AND 100),
  document_sha256 char(64) NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
  term_key text NOT NULL CHECK (length(term_key) BETWEEN 3 AND 80 AND term_key ~ '^[a-z]+(\.[a-z0-9_]+){1,2}$'),
  status text NOT NULL CHECK (status IN ('covered', 'covered_with_limit', 'covered_after_wait', 'optional_addon', 'not_covered', 'not_stated', 'unclear')),
  trust text NOT NULL CHECK (trust IN ('extracted_unverified', 'conflicting', 'unknown')),
  reader text NOT NULL CHECK (reader IN ('rule', 'model_a', 'model_b')),
  agree_count smallint NOT NULL CHECK (agree_count BETWEEN 1 AND 3),
  guard_flags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(guard_flags) <= 6 AND guard_flags <@ ARRAY['waiver_line', 'buyback_line',
    'variant_qualifier', 'exception_list', 'negation_near', 'narrowing_line']::text[]),
  value_json jsonb NOT NULL CHECK (jsonb_typeof(value_json) = 'object' AND octet_length(value_json::text) <= 2000),
  headline boolean NOT NULL,
  conditions text[] NOT NULL DEFAULT '{}',
  exceptions text[] NOT NULL DEFAULT '{}',
  scope_note text CHECK (scope_note IS NULL OR length(scope_note) <= 300),
  page_number integer NOT NULL CHECK (page_number > 0),
  page_sha256 char(64) NOT NULL CHECK (page_sha256 ~ '^[0-9a-f]{64}$'),
  quote text NOT NULL CHECK (length(quote) BETWEEN 12 AND 200),
  quote2 text CHECK (quote2 IS NULL OR length(quote2) BETWEEN 3 AND 200),
  char_start integer NOT NULL CHECK (char_start >= 0),
  char_end integer NOT NULL,
  catalogue_version text NOT NULL CHECK (length(catalogue_version) BETWEEN 1 AND 40 AND catalogue_version ~ '^[a-z0-9][a-z0-9._/-]*$'),
  read_hash char(64) NOT NULL CHECK (read_hash ~ '^[0-9a-f]{64}$'),
  read_batch text NOT NULL CHECK (length(read_batch) BETWEEN 1 AND 100),
  superseded_at text CHECK (superseded_at IS NULL OR length(superseded_at) BETWEEN 10 AND 40),
  created_at text NOT NULL CHECK (length(created_at) BETWEEN 10 AND 40),
  CHECK (NOT headline OR (cardinality(conditions) = 0 AND cardinality(exceptions) = 0)),
  CHECK (char_end > char_start)
);
CREATE UNIQUE INDEX IF NOT EXISTS product_term_reads_one_current
  ON public.product_term_reads (fss_version_id, document_sha256, reader, term_key, catalogue_version) WHERE superseded_at IS NULL;
CREATE INDEX IF NOT EXISTS product_term_reads_batch_idx ON public.product_term_reads (read_batch);

CREATE OR REPLACE FUNCTION public.product_term_reads_immutable_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.superseded_at IS NULL AND NEW.superseded_at IS NOT NULL
     AND (to_jsonb(NEW) - 'superseded_at') = (to_jsonb(OLD) - 'superseded_at') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'product term read is append-only: only superseded_at may be stamped, once';
END;
$$;
DROP TRIGGER IF EXISTS product_term_reads_immutable ON public.product_term_reads;
CREATE TRIGGER product_term_reads_immutable BEFORE UPDATE ON public.product_term_reads FOR EACH ROW EXECUTE FUNCTION public.product_term_reads_immutable_fn();

ALTER TABLE public.product_term_reads ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.product_term_reads FROM %I', api_role);
    END IF;
  END LOOP;
  REVOKE ALL ON TABLE public.product_term_reads FROM PUBLIC;
END
$$;
