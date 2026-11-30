-- Holdings and memory, part 5: holding_members (ADR 0032, chat-quality plan T1.2). Expand-only and safe to run more than once: one new
-- table, its scope trigger and its lockdown.
-- Who is insured under one holding, and the conditions the policy schedule lists for them. A row is either read from a document the
-- owner uploaded (source 'document': the printed name, relation, listed conditions and "insured since" as printed, with the page it came
-- from) or added by the owner when the reading found nobody or missed someone (source 'owner_added': only a link to a household member).
-- The printed name and the listed conditions are HEALTH-ADJACENT PERSONAL DATA of family members, children included.
--   printed_name_enc, listed_conditions_enc, insured_since_enc  application-encrypted (column-crypto.js, AAD
--              holding_members.<column>.<row id>); a CHECK allows only enc2 values. Never plaintext, never searched in SQL, never indexed.
--              listed_conditions_enc holds sealed JSON { ids, raw }.
--   row_key    document rows: a sha256 of page, block index and row position only (never of the name); owner-added rows: the member id.
--              UNIQUE (holding_id, row_key) lets a re-read upsert instead of duplicating.
--   state      read (as printed, unreviewed) -> confirmed | not_on_policy (the owner decided). A re-read never touches the last two.
--   conditions_answered_at, insurer_check_answered_at  answered markers of the setup steps, so "None" and "Not sure" finish a step even
--              though they write no declaration or leave declared_to_insurer null.
-- Rules this table enforces itself:
--   * holding, document, member and consent grant belong to the row's household (scope trigger).
--   * a document row carries its document, reading grant, printed name and page; an owner-added row carries its member and
--     profile_intake grant and never a printed name, page or listed conditions (row CHECK).
-- Erased with its holding and its document (ON DELETE CASCADE), and by the application erasure paths (memory-erasure.js) on
-- withdrawal of the consent grant, removal of the member, document withdrawal and household erasure. A removed household member is a hard
-- delete (no tombstone), so the member FK is ON DELETE SET NULL only as a backstop: eraseMemoryForMember deletes these rows explicitly
-- first, because a row whose member link was nulled would otherwise keep a printed name of a person who was erased.
-- Row level security is on with no policy and the Data API roles get no privileges (see 016_data_api_lockdown.sql).
-- Consent, privacy and notice wording around this store is a DRAFT. FOR LEGAL REVIEW: holding family members' names and listed
-- conditions, including children's, under the reading and profile_intake grants.
-- Rollback: expand-only. Revert the code; a synthetic-only project may drop the table (DROP TABLE public.holding_members), and the
-- next read of the holding's documents rebuilds the document rows.
CREATE TABLE IF NOT EXISTS public.holding_members (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
  household_id text NOT NULL REFERENCES public.households(id),
  holding_id text NOT NULL REFERENCES public.policy_holdings(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('document', 'owner_added')),
  document_id text REFERENCES public.document_uploads(id) ON DELETE CASCADE,
  consent_grant_id text REFERENCES public.consent_grants(id),
  row_key text NOT NULL CHECK (length(row_key) BETWEEN 1 AND 100),
  printed_name_enc text CHECK (printed_name_enc IS NULL OR printed_name_enc ~ '^enc2[.]'),
  relation_printed text CHECK (relation_printed IS NULL OR relation_printed IN ('self', 'spouse', 'son', 'daughter', 'mother', 'father', 'sibling', 'in_law', 'other')),
  listed_conditions_enc text CHECK (listed_conditions_enc IS NULL OR listed_conditions_enc ~ '^enc2[.]'),
  insured_since_enc text CHECK (insured_since_enc IS NULL OR insured_since_enc ~ '^enc2[.]'),
  page integer CHECK (page IS NULL OR page BETWEEN 1 AND 5000),
  block_index integer CHECK (block_index IS NULL OR block_index >= 0),
  member_id text REFERENCES public.household_members(id) ON DELETE SET NULL,
  relation_to_owner text CHECK (relation_to_owner IS NULL OR relation_to_owner IN ('self', 'spouse', 'son', 'daughter', 'mother', 'father', 'sibling', 'in_law', 'other')),
  state text NOT NULL CHECK (state IN ('read', 'confirmed', 'not_on_policy')),
  conditions_answered_at text,
  insurer_check_answered_at text,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at text NOT NULL,
  updated_at text NOT NULL,
  UNIQUE (holding_id, row_key),
  CONSTRAINT holding_members_source_shape CHECK (
    (source = 'document' AND document_id IS NOT NULL AND consent_grant_id IS NOT NULL AND printed_name_enc IS NOT NULL AND page IS NOT NULL)
    OR (source = 'owner_added' AND member_id IS NOT NULL AND consent_grant_id IS NOT NULL
      AND printed_name_enc IS NULL AND page IS NULL AND listed_conditions_enc IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS holding_members_household_idx ON public.holding_members (household_id, holding_id);
CREATE INDEX IF NOT EXISTS holding_members_document_idx ON public.holding_members (document_id) WHERE document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS holding_members_consent_idx ON public.holding_members (consent_grant_id) WHERE consent_grant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS holding_members_member_idx ON public.holding_members (member_id) WHERE member_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.holding_members_scope_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.policy_holdings AS holding WHERE holding.id = NEW.holding_id AND holding.household_id = NEW.household_id
  ) THEN
    RAISE EXCEPTION 'holding member must match a holding of its household';
  END IF;
  IF NEW.document_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.document_uploads AS document WHERE document.id = NEW.document_id AND document.household_id = NEW.household_id
  ) THEN
    RAISE EXCEPTION 'holding member must match a document of its household';
  END IF;
  IF NEW.member_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.household_members AS member WHERE member.id = NEW.member_id AND member.household_id = NEW.household_id
  ) THEN
    RAISE EXCEPTION 'holding member must match a member of its household';
  END IF;
  IF NEW.consent_grant_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.consent_grants AS grant_record WHERE grant_record.id = NEW.consent_grant_id AND grant_record.household_id = NEW.household_id
  ) THEN
    RAISE EXCEPTION 'holding member must use a consent grant of its household';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS holding_members_scope_insert ON public.holding_members;
CREATE TRIGGER holding_members_scope_insert
BEFORE INSERT ON public.holding_members
FOR EACH ROW EXECUTE FUNCTION public.holding_members_scope_fn();
DROP TRIGGER IF EXISTS holding_members_scope_update ON public.holding_members;
CREATE TRIGGER holding_members_scope_update
BEFORE UPDATE OF household_id, holding_id, document_id, member_id, consent_grant_id ON public.holding_members
FOR EACH ROW EXECUTE FUNCTION public.holding_members_scope_fn();

ALTER TABLE public.holding_members ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.holding_members FROM %I', api_role);
    END IF;
  END LOOP;
  REVOKE ALL ON TABLE public.holding_members FROM PUBLIC;
END
$$;
