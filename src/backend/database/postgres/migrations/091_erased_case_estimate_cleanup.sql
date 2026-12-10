-- Erased cases kept their sealed stated estimate: case erasure cleared only the legacy plain column. This one-off data clean-up
-- clears the sealed value on every case the deletion ledger records as erased, using the same predicate the erasure code uses to
-- treat a case as erased. Live cases are not touched. No schema change. Safe to run more than once. Not reversible: the values
-- belong to erased cases and must not come back.
UPDATE public.service_cases
SET stated_estimate_ciphertext = NULL
WHERE stated_estimate_ciphertext IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM public.retention_records
    WHERE retention_records.resource_type = 'case'
      AND retention_records.resource_id = service_cases.id
      AND retention_records.deletion_state IN ('deleted', 'verified')
  );
