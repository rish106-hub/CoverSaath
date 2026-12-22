-- Typed policy record S2 (W4): a memory conflict carries the scope of its slot. Expand-only and safe to run more than once.
--   scope_key  the slot scope of the disagreeing facts, '' for an unscoped slot (every conflict written before 097). Same shape as
--              household_memory_facts.scope_key (049). The application stores only scopes from closed lists: a bonus-year
--              position (year_<n>), an IRDAI exclusion code, or a product-term category or procedure word such as cataract or
--              hernia (a word about the policy's terms, not a person's condition, and never free printed text). Never a
--              member position (member_<n> is not stored). Classed as health or
--              policy content (data-purposes). FOR LEGAL REVIEW: the classification.
-- At most one open conflict per slot: uniqueness moves from (household, holding, fact_key) to (household, holding, fact_key, scope_key).
-- With every scope '' (all data before the record flag is on) the two indexes accept and refuse exactly the same rows.
-- The scope trigger also requires candidates and the resolving fact to share the conflict's scope. RLS, grants and trigger bindings stay.
-- Rollback: expand-only. Revert the code and leave POLICY_RECORD_ENABLED unset. The old narrow index can be rebuilt only while no two
--   pending conflicts share (household, holding, fact_key); a synthetic-only project may DROP COLUMN scope_key and
--   DELETE FROM schema_migrations WHERE version = '097_memory_conflict_scope.sql'.
ALTER TABLE public.memory_conflicts ADD COLUMN IF NOT EXISTS scope_key text NOT NULL DEFAULT ''
  CONSTRAINT memory_conflicts_scope_key_check CHECK (scope_key ~ '^[a-z0-9_.:-]{0,64}$');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index AS idx
    JOIN pg_class AS cls ON cls.oid = idx.indexrelid
    JOIN pg_attribute AS att ON att.attrelid = idx.indrelid AND att.attnum = ANY (idx.indkey)
    WHERE cls.relname = 'memory_conflicts_one_pending' AND att.attname = 'scope_key'
  ) THEN
    DROP INDEX IF EXISTS public.memory_conflicts_one_pending;
    CREATE UNIQUE INDEX memory_conflicts_one_pending
      ON public.memory_conflicts (household_id, holding_id, fact_key, scope_key) WHERE resolution = 'pending';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.memory_conflicts_scope_fn() RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.policy_holdings AS holding WHERE holding.id = NEW.holding_id AND holding.household_id = NEW.household_id
  ) THEN
    RAISE EXCEPTION 'memory conflict must match a holding of its household';
  END IF;
  IF TG_OP = 'INSERT' AND (SELECT count(*) FROM public.household_memory_facts AS fact
      WHERE fact.id = ANY (NEW.candidate_fact_ids) AND fact.household_id = NEW.household_id AND fact.fact_key = NEW.fact_key
        AND fact.scope_key = NEW.scope_key)
    <> cardinality(NEW.candidate_fact_ids) THEN
    RAISE EXCEPTION 'memory conflict candidates must be facts of its household and key';
  END IF;
  IF NEW.resolving_fact_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.household_memory_facts AS fact
    WHERE fact.id = NEW.resolving_fact_id AND fact.household_id = NEW.household_id AND fact.fact_key = NEW.fact_key
      AND fact.scope_key = NEW.scope_key
      AND fact.source_tier = 'user_declaration' AND fact.capture_method = 'conflict_resolution'
  ) THEN
    RAISE EXCEPTION 'a resolving fact must be a conflict-resolution declaration of its household and key';
  END IF;
  IF NEW.resolved_by_adult_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.household_roles AS role
    WHERE role.household_id = NEW.household_id AND role.adult_user_id = NEW.resolved_by_adult_id AND role.status = 'active'
  ) THEN
    RAISE EXCEPTION 'memory conflict resolver must be an active adult of the household';
  END IF;
  RETURN NEW;
END;
$$;
