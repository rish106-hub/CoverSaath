-- B21: record an adult attestation ("I am 18 or older") per adult in notice_acceptances.
-- Widen only: notice_kind gains 'adult_attestation'; no value is removed (same pattern as 057). Safe to run more than once.
-- Enforcement is in code behind ADULT_ATTESTATION_REQUIRED (default off); this migration only allows the row to be written.
-- Household erasure deletes the row in step 6 for adults in no other household (erasure-repository.js); the adult prune refuses while it exists.
-- Rollback: expand-only. Leave the flag off; a synthetic-only project may delete adult_attestation rows and restore the old CHECK.
ALTER TABLE public.notice_acceptances DROP CONSTRAINT IF EXISTS notice_acceptances_notice_kind_check;
ALTER TABLE public.notice_acceptances ADD CONSTRAINT notice_acceptances_notice_kind_check CHECK (notice_kind IN (
  'privacy', 'terms', 'health_data', 'children_data', 'location', 'adult_attestation'
));
