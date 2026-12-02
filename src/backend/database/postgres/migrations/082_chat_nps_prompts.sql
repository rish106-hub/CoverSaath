-- Once-per-adult NPS prompt state (S5c): which adults have answered enough questions, whether the prompt was shown, and how it was closed.
-- One row per adult. The state is a counter, two timestamps and a closed outcome (answered or dismissed). The 0-10 answer itself is NEVER stored
-- here (data minimisation): it goes only to the consent-gated analytics outbox. There is no rating column and no free-text column.
-- The prompt is shown once: a conditional UPDATE ... WHERE shown_at IS NULL AND answered_count >= 3 RETURNING makes "due" race-safe.
-- Erased with the household (ErasureRepository) and with the adult (ON DELETE CASCADE).
-- Expand-only and safe to run more than once. Rollback: revert the code and turn CHAT_FEEDBACK_ENABLED off; a synthetic-only project may drop the table.
CREATE TABLE IF NOT EXISTS public.chat_nps_prompts (
  adult_id text PRIMARY KEY REFERENCES public.adult_users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES public.households(id),
  answered_count integer NOT NULL DEFAULT 0 CHECK (answered_count >= 0),
  shown_at text,
  closed_at text,
  closed_how text CHECK (closed_how IS NULL OR closed_how IN ('answered', 'dismissed')),
  created_at text NOT NULL,
  updated_at text NOT NULL,
  CHECK ((closed_how IS NULL) = (closed_at IS NULL) AND (closed_at IS NULL OR shown_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS chat_nps_prompts_household_idx ON public.chat_nps_prompts (household_id);

-- The adult must be an active owner of the household, a row never changes whose it is, and once closed the outcome never changes.
-- Two triggers of one event each (the repo pattern, checked by tests/postgres-catalog-parity.test.mjs) sharing one function.
CREATE OR REPLACE FUNCTION public.chat_nps_prompts_scope_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.household_roles AS role
    WHERE role.household_id = NEW.household_id AND role.adult_user_id = NEW.adult_id AND role.role = 'owner' AND role.status = 'active'
  ) THEN
    RAISE EXCEPTION 'chat nps prompt must belong to an active owner of the household';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.adult_id IS DISTINCT FROM OLD.adult_id OR NEW.household_id IS DISTINCT FROM OLD.household_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'chat nps prompt identity is fixed';
    END IF;
    IF OLD.closed_how IS NOT NULL AND NEW.closed_how IS DISTINCT FROM OLD.closed_how THEN
      RAISE EXCEPTION 'chat nps prompt outcome is final';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS chat_nps_prompts_scope_insert ON public.chat_nps_prompts;
CREATE TRIGGER chat_nps_prompts_scope_insert BEFORE INSERT ON public.chat_nps_prompts FOR EACH ROW EXECUTE FUNCTION public.chat_nps_prompts_scope_fn();
DROP TRIGGER IF EXISTS chat_nps_prompts_scope_update ON public.chat_nps_prompts;
CREATE TRIGGER chat_nps_prompts_scope_update BEFORE UPDATE ON public.chat_nps_prompts FOR EACH ROW EXECUTE FUNCTION public.chat_nps_prompts_scope_fn();

ALTER TABLE public.chat_nps_prompts ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.chat_nps_prompts FROM %I', api_role);
    END IF;
  END LOOP;
  REVOKE ALL ON TABLE public.chat_nps_prompts FROM PUBLIC;
END
$$;
