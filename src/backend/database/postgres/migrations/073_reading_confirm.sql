-- ADR 0032 amendment (2026-11-23): a household adult may confirm a printed reading. The server copies the value from the cited own_pdf or
-- ida_wording row; the client never types it. The confirmation is a user_declaration row with capture_method reading_confirm that cites
-- exactly one row in resolves_fact_ids. Product terms may now be written by a user only as conflict_resolution or reading_confirm.
-- Expand-only: the capture_method list and the user_check CHECK of migration 049 gain one allowed method; every existing row already
-- satisfies the new constraints (a conflict_resolution row keeps cardinality > 0, every other user row keeps cardinality 0). No new table,
-- column or index, so there is nothing to seal, erase or add RLS to beyond what household_memory_facts already has: reading_confirm rows
-- go with the holding, the document or a consent revocation exactly like the other declarations. FOR LEGAL REVIEW (wording and effect).
-- Rollback: expand-only. Revert the code; a synthetic-only project may restore the 049 constraints after deleting reading_confirm rows.
-- Later, on a large table: add the CHECKs as NOT VALID, then VALIDATE CONSTRAINT in a separate step. Not done here (small table, runs once).
ALTER TABLE public.household_memory_facts DROP CONSTRAINT IF EXISTS household_memory_facts_capture_method_check;
ALTER TABLE public.household_memory_facts ADD CONSTRAINT household_memory_facts_capture_method_check CHECK (
  capture_method IS NULL OR capture_method IN ('typed', 'voice_transcript', 'box_confirm', 'conflict_resolution', 'reading_confirm'));

ALTER TABLE public.household_memory_facts DROP CONSTRAINT IF EXISTS household_memory_facts_user_check;
ALTER TABLE public.household_memory_facts ADD CONSTRAINT household_memory_facts_user_check CHECK (source_tier <> 'user_declaration' OR (
  declared_by_adult_id IS NOT NULL AND capture_method IS NOT NULL AND reference_ref_enc IS NULL
  AND source_page_id IS NULL AND policy_fact_id IS NULL AND parameter_record_id IS NULL AND proposed_parameter_id IS NULL AND policy_clause_id IS NULL
  AND (fact_class <> 'product_term' OR capture_method IN ('conflict_resolution', 'reading_confirm'))
  AND (capture_method <> 'conflict_resolution' OR cardinality(resolves_fact_ids) > 0)
  AND (capture_method <> 'reading_confirm' OR cardinality(resolves_fact_ids) = 1)
  AND (capture_method IN ('conflict_resolution', 'reading_confirm') OR cardinality(resolves_fact_ids) = 0)));
