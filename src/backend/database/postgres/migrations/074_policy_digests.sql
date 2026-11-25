-- 074: policy digests (W2, ADR 0040). One sealed digest per holding, replaced in place on rebuild.
-- The digest text and its line index are sealed (enc2, AAD policy_digests.<column>.<id>) and never searched in SQL.
-- build_stats_json holds counts only. The table is derived data: its erasure paths are in memory-erasure.js.
-- Expand-only and idempotent.

CREATE TABLE IF NOT EXISTS public.policy_digests (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
  household_id text NOT NULL REFERENCES public.households(id),
  holding_id text NOT NULL REFERENCES public.policy_holdings(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('ready','partial','failed')),
  digest_md_enc text CHECK (digest_md_enc IS NULL OR digest_md_enc ~ '^enc2[.]'),
  line_index_enc text CHECK (line_index_enc IS NULL OR line_index_enc ~ '^enc2[.]'),
  CHECK ((status = 'failed') = (digest_md_enc IS NULL AND line_index_enc IS NULL)),
  source_fingerprint text NOT NULL CHECK (source_fingerprint ~ '^[0-9a-f]{64}$'),
  fss_version_id text NOT NULL CHECK (length(fss_version_id) BETWEEN 1 AND 128),
  pack_signature text NOT NULL CHECK (pack_signature ~ '^[0-9a-f]{64}$'),
  own_document_ids text[] NOT NULL,
  own_consent_grant_ids text[] NOT NULL,
  model_consent_grant_id text REFERENCES public.consent_grants(id),
  prompt_version text NOT NULL CHECK (prompt_version ~ '^[a-z0-9.-]{1,40}$'),
  model_id text NOT NULL CHECK (length(model_id) BETWEEN 1 AND 120),
  sections_built text[] NOT NULL,
  line_ids text[] NOT NULL DEFAULT '{}',
  build_stats_json text NOT NULL DEFAULT '{}',
  built_at text NOT NULL,
  updated_at text NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS policy_digests_holding_uq ON public.policy_digests (household_id, holding_id);
CREATE INDEX IF NOT EXISTS policy_digests_docs_idx ON public.policy_digests USING gin (own_document_ids);
CREATE INDEX IF NOT EXISTS policy_digests_grants_idx ON public.policy_digests USING gin (own_consent_grant_ids);
CREATE INDEX IF NOT EXISTS policy_digests_model_grant_idx ON public.policy_digests (model_consent_grant_id);

CREATE OR REPLACE FUNCTION public.policy_digests_scope_insert_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.policy_holdings AS holding WHERE holding.id = NEW.holding_id AND holding.household_id = NEW.household_id
  ) THEN
    RAISE EXCEPTION 'policy digest must match a holding of its household';
  END IF;
  IF NEW.model_consent_grant_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.consent_grants AS grant_record WHERE grant_record.id = NEW.model_consent_grant_id AND grant_record.household_id = NEW.household_id
  ) THEN
    RAISE EXCEPTION 'policy digest must use a consent grant of its household';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS policy_digests_scope_insert ON public.policy_digests;
CREATE TRIGGER policy_digests_scope_insert BEFORE INSERT ON public.policy_digests
FOR EACH ROW EXECUTE FUNCTION public.policy_digests_scope_insert_fn();

DROP TRIGGER IF EXISTS policy_digests_scope_update ON public.policy_digests;
CREATE TRIGGER policy_digests_scope_update BEFORE UPDATE OF household_id, holding_id, model_consent_grant_id ON public.policy_digests
FOR EACH ROW EXECUTE FUNCTION public.policy_digests_scope_insert_fn();

ALTER TABLE public.policy_digests ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', 'policy_digests', api_role);
    END IF;
  END LOOP;
  EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', 'policy_digests');
END
$$;

COMMENT ON COLUMN public.policy_digests.own_consent_grant_ids IS 'document_processing + chat grants';
