-- Holdings and claims (#501 T1): the cover kind of a holding becomes a real, owner-confirmable fact for the claim-route engine.
-- Expand-only and safe to run more than once: one widened CHECK, two columns, one index and an idempotent backfill on policy_holdings.
--   kind         gains 'govt_scheme' (a government health scheme), next to retail_health, group_health, top_up, critical_illness, other.
--   kind_source  where the kind came from, plain closed enum: 'default' (the code guessed retail), 'upload_tag' (taken from the policy type
--                of the upload's case) or 'owner' (the owner tapped it). The engine treats 'default' as not yet known.
--   claim_primary  nullable flag, government scheme only: NULL = not asked, TRUE = the scheme the family claims first, FALSE = it is not.
--                A CHECK allows TRUE only on a govt_scheme row, and a partial unique index allows at most one TRUE per household.
-- Nothing added here is a sealed value: all three columns are closed vocabularies or a flag, like kind itself (048). They go with the
-- holding row on every existing erasure path. A govt or employer kind can hint at employment: FOR LEGAL REVIEW.
-- The old kind CHECK has Postgres's default name from 048, but the name is read from pg_constraint instead of assumed.
-- Backfill: a holding still at kind_source 'default' takes the policy type of its upload's case (group_health -> kind group_health,
-- personal_health -> kind retail_health, source upload_tag). Rows already set by the owner are never touched.
-- Rollback: expand-only; revert the code. To undo by hand, in this order:
--   DOWN 1: UPDATE public.policy_holdings SET kind = 'retail_health', claim_primary = NULL WHERE kind = 'govt_scheme';
--   DOWN 2: DROP INDEX IF EXISTS public.policy_holdings_one_claim_primary;
--   DOWN 3: ALTER TABLE public.policy_holdings DROP CONSTRAINT IF EXISTS policy_holdings_claim_primary_check, DROP COLUMN IF EXISTS claim_primary, DROP COLUMN IF EXISTS kind_source;
--   DOWN 4: drop the kind CHECK found in pg_constraint and re-add the 048 one:
--           CHECK (kind IN ('retail_health', 'group_health', 'top_up', 'critical_illness', 'other'));
--           then DELETE FROM schema_migrations WHERE version = '085_holding_claim_kind.sql'.

DO $$
DECLARE
  old_check record;
BEGIN
  -- Drop every CHECK on policy_holdings that lists the holding kinds but not yet govt_scheme (normally exactly one).
  FOR old_check IN
    SELECT con.conname
    FROM pg_constraint con
    WHERE con.conrelid = 'public.policy_holdings'::regclass AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%retail_health%'
      AND pg_get_constraintdef(con.oid) NOT LIKE '%govt_scheme%'
  LOOP
    EXECUTE format('ALTER TABLE public.policy_holdings DROP CONSTRAINT %I', old_check.conname);
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    WHERE con.conrelid = 'public.policy_holdings'::regclass AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%retail_health%'
      AND pg_get_constraintdef(con.oid) LIKE '%govt_scheme%'
  ) THEN
    ALTER TABLE public.policy_holdings
      ADD CONSTRAINT policy_holdings_kind_check
      CHECK (kind IN ('retail_health', 'group_health', 'top_up', 'critical_illness', 'other', 'govt_scheme'));
  END IF;
END
$$;

ALTER TABLE public.policy_holdings
  ADD COLUMN IF NOT EXISTS kind_source text NOT NULL DEFAULT 'default' CHECK (kind_source IN ('default', 'upload_tag', 'owner'));
ALTER TABLE public.policy_holdings
  ADD COLUMN IF NOT EXISTS claim_primary boolean;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.policy_holdings'::regclass AND conname = 'policy_holdings_claim_primary_check') THEN
    ALTER TABLE public.policy_holdings
      ADD CONSTRAINT policy_holdings_claim_primary_check
      CHECK (claim_primary IS NOT TRUE OR kind = 'govt_scheme');
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS policy_holdings_one_claim_primary
  ON public.policy_holdings (household_id) WHERE claim_primary IS TRUE;

-- Idempotent: a row leaves kind_source 'default' when it is updated, so a second run matches nothing.
UPDATE public.policy_holdings AS holding
SET kind = CASE tagged.policy_type WHEN 'group_health' THEN 'group_health' ELSE 'retail_health' END,
    kind_source = 'upload_tag'
FROM (
  SELECT upload.id AS document_id, upload.household_id, service_case.policy_type
  FROM public.document_uploads AS upload
  JOIN public.service_cases AS service_case ON service_case.id = upload.case_id AND service_case.household_id = upload.household_id
  WHERE service_case.policy_type IN ('group_health', 'personal_health')
) AS tagged
WHERE tagged.document_id = holding.document_id AND tagged.household_id = holding.household_id
  AND holding.kind_source = 'default';
