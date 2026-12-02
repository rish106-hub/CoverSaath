-- Chat answer feedback (S5b): one thumbs up or down per assistant turn, from the owner of the household, so the owner can measure whether answers help.
-- Turns are append-only (054), so the feedback lives in its own table, one row per turn, last write wins:
--   value    up or down (closed)
--   reasons  zero to three of a closed list, and only with a down value; there is no free-text column anywhere in this table
-- The row is erased with its turn (ON DELETE CASCADE), so with its thread on household erasure, document erasure, consent revocation and member removal.
-- Expand-only and safe to run more than once. Rollback: revert the code and turn CHAT_FEEDBACK_ENABLED off; a synthetic-only project may drop the table.
CREATE TABLE IF NOT EXISTS public.chat_turn_feedback (
  turn_id text PRIMARY KEY REFERENCES public.chat_turns(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES public.households(id),
  adult_id text NOT NULL REFERENCES public.adult_users(id) ON DELETE CASCADE,
  value text NOT NULL CHECK (value IN ('up', 'down')),
  reasons text[] NOT NULL DEFAULT '{}' CHECK (
    cardinality(reasons) <= 3
    AND reasons <@ ARRAY['wrong_answer', 'not_clear', 'did_not_answer', 'wrong_source', 'too_long']::text[]
    AND (value = 'down' OR cardinality(reasons) = 0)),
  created_at text NOT NULL,
  updated_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_turn_feedback_household_idx ON public.chat_turn_feedback (household_id);

-- The turn must be an assistant turn of the same household, the adult an active owner of it, and the identity of a row never moves.
-- Two triggers of one event each (the repo pattern, checked by tests/postgres-catalog-parity.test.mjs): the insert check and the update check share the scope function.
CREATE OR REPLACE FUNCTION public.chat_turn_feedback_scope_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_turns AS turn
    WHERE turn.id = NEW.turn_id AND turn.household_id = NEW.household_id AND turn.role = 'assistant'
  ) THEN
    RAISE EXCEPTION 'chat feedback must match an assistant turn of its household';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.household_roles AS role
    WHERE role.household_id = NEW.household_id AND role.adult_user_id = NEW.adult_id AND role.role = 'owner' AND role.status = 'active'
  ) THEN
    RAISE EXCEPTION 'chat feedback must come from an active owner of the household';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.turn_id IS DISTINCT FROM OLD.turn_id OR NEW.household_id IS DISTINCT FROM OLD.household_id
    OR NEW.adult_id IS DISTINCT FROM OLD.adult_id OR NEW.created_at IS DISTINCT FROM OLD.created_at) THEN
    RAISE EXCEPTION 'chat feedback identity is fixed';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS chat_turn_feedback_scope ON public.chat_turn_feedback;
DROP TRIGGER IF EXISTS chat_turn_feedback_scope_insert ON public.chat_turn_feedback;
CREATE TRIGGER chat_turn_feedback_scope_insert BEFORE INSERT ON public.chat_turn_feedback FOR EACH ROW EXECUTE FUNCTION public.chat_turn_feedback_scope_fn();
DROP TRIGGER IF EXISTS chat_turn_feedback_scope_update ON public.chat_turn_feedback;
CREATE TRIGGER chat_turn_feedback_scope_update BEFORE UPDATE ON public.chat_turn_feedback FOR EACH ROW EXECUTE FUNCTION public.chat_turn_feedback_scope_fn();

ALTER TABLE public.chat_turn_feedback ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.chat_turn_feedback FROM %I', api_role);
    END IF;
  END LOOP;
  REVOKE ALL ON TABLE public.chat_turn_feedback FROM PUBLIC;
END
$$;
