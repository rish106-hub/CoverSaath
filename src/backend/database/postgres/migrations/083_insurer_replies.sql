-- Insurer replies (T425a, ADR 0047): the text a household owner pastes from their insurer's e-mail reply to a Depends answer, kept beside that answer.
-- The reply is content the person supplied, so provenance is only 'user_pasted' and status only 'extracted_unverified': CoverSaath cannot tell the
-- insurer wrote it, and it never changes a verdict and never reaches a model. Both free-text columns are application-sealed (enc2., AAD
-- insurer_replies.<column>.<row id>, ADR 0013); the reply text is masked (identifiers and contact values removed) BEFORE it is sealed, by
-- src/features/insurer-reply/mask.js. They are opened only in InsurerReplyRepository and never searched in SQL: matching uses holding_id and
-- topic_keys (registry names, not personal data) only. Written under the owner's own profile_intake grant (consent_grant_id), so revoking
-- that grant, erasing the holding, a member (member_ids) or the household deletes the row (memory-erasure.js). The row is immutable: replacing
-- a reply is delete then insert. The one allowed UPDATE is the foreign-key SET NULL when the source chat turn is deleted (the reply is the person's
-- own addition and stays tied to the holding). Adults and the consent grant keep the default (no action) foreign key, like member_declarations.
-- Expand-only and safe to run more than once. Rollback: revert the code (nothing reads the table yet); a synthetic-only project may drop the table.
CREATE TABLE IF NOT EXISTS public.insurer_replies (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
  household_id text NOT NULL REFERENCES public.households(id),
  holding_id text NOT NULL REFERENCES public.policy_holdings(id) ON DELETE CASCADE,
  source_turn_id text REFERENCES public.chat_turns(id) ON DELETE SET NULL,
  -- Plain member row ids (no `member:` prefix): member erasure matches the id exactly, so a prefixed id would never be erased.
  member_ids text[] NOT NULL DEFAULT '{}' CHECK (cardinality(member_ids) <= 10 AND array_to_string(member_ids, ',') !~ ':'),
  topic_keys text[] NOT NULL CHECK (cardinality(topic_keys) <= 8),
  provenance text NOT NULL CHECK (provenance IN ('user_pasted')),
  status text NOT NULL CHECK (status = 'extracted_unverified'),
  question_enc text NOT NULL CHECK (question_enc ~ '^enc2[.]'),
  reply_text_enc text NOT NULL CHECK (reply_text_enc ~ '^enc2[.]'),
  received_on text CHECK (received_on IS NULL OR received_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  masked_count integer NOT NULL CHECK (masked_count >= 0),
  consent_grant_id text NOT NULL REFERENCES public.consent_grants(id),
  created_by_adult_id text NOT NULL REFERENCES public.adult_users(id),
  created_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS insurer_replies_holding_idx ON public.insurer_replies (household_id, holding_id);
CREATE INDEX IF NOT EXISTS insurer_replies_consent_idx ON public.insurer_replies (consent_grant_id);
CREATE INDEX IF NOT EXISTS insurer_replies_adult_idx ON public.insurer_replies (created_by_adult_id);
CREATE UNIQUE INDEX IF NOT EXISTS insurer_replies_one_per_turn ON public.insurer_replies (source_turn_id) WHERE source_turn_id IS NOT NULL;

-- The adult must be an active owner of the household, the holding and the grant must be the household's, a source turn must be an assistant
-- turn of the household, and each topic key must be a registry-shaped name (a CHECK cannot hold a subquery over the array).
CREATE OR REPLACE FUNCTION public.insurer_replies_scope_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.household_roles AS role
    WHERE role.household_id = NEW.household_id AND role.adult_user_id = NEW.created_by_adult_id AND role.role = 'owner' AND role.status = 'active'
  ) THEN
    RAISE EXCEPTION 'insurer reply must be added by an active owner of the household';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.policy_holdings AS holding WHERE holding.id = NEW.holding_id AND holding.household_id = NEW.household_id
  ) THEN
    RAISE EXCEPTION 'insurer reply must match a holding of its household';
  END IF;
  IF NEW.source_turn_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.chat_turns AS turn WHERE turn.id = NEW.source_turn_id AND turn.household_id = NEW.household_id AND turn.role = 'assistant'
  ) THEN
    RAISE EXCEPTION 'insurer reply must match an assistant turn of its household';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.consent_grants AS grant_record WHERE grant_record.id = NEW.consent_grant_id AND grant_record.household_id = NEW.household_id
  ) THEN
    RAISE EXCEPTION 'insurer reply must use a consent grant of its household';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(NEW.topic_keys) AS topic_key WHERE topic_key IS NULL OR topic_key !~ '^[a-z][a-z0-9_]{2,63}$') THEN
    RAISE EXCEPTION 'insurer reply topic keys must be registry-shaped names';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS insurer_replies_scope_insert ON public.insurer_replies;
CREATE TRIGGER insurer_replies_scope_insert BEFORE INSERT ON public.insurer_replies FOR EACH ROW EXECUTE FUNCTION public.insurer_replies_scope_fn();

-- Immutable: the only change a row may see is the foreign-key SET NULL of source_turn_id (its chat turn was deleted).
CREATE OR REPLACE FUNCTION public.insurer_replies_immutable_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.source_turn_id IS NULL AND OLD.source_turn_id IS NOT NULL
     AND (to_jsonb(NEW) - 'source_turn_id') = (to_jsonb(OLD) - 'source_turn_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'insurer reply is immutable: delete it and add a new one';
END;
$$;
DROP TRIGGER IF EXISTS insurer_replies_immutable ON public.insurer_replies;
CREATE TRIGGER insurer_replies_immutable BEFORE UPDATE ON public.insurer_replies FOR EACH ROW EXECUTE FUNCTION public.insurer_replies_immutable_fn();

ALTER TABLE public.insurer_replies ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.insurer_replies FROM %I', api_role);
    END IF;
  END LOOP;
  REVOKE ALL ON TABLE public.insurer_replies FROM PUBLIC;
END
$$;
