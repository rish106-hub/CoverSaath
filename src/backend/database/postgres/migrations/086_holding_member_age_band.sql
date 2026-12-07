-- Holdings setup (roadmap RM2.3, #453): the coarse age band of an insured member, read from the schedule's printed Age or Date of birth.
--   age_band_enc  application-encrypted (column-crypto.js, AAD holding_members.age_band_enc.<row id>); sealed JSON of one band string
--                 ('0-5', '6-12', '13-17', '18-30', '31-45', '46-60', '61+'). A CHECK allows only enc2 values. Never a date of birth: the
--                 extractor turns a printed date into a band and drops the date. Never plaintext, never searched in SQL, never indexed.
-- Expand-only and safe to run more than once: one nullable column on holding_members, no new table, no backfill, no data rewrite. The table
-- keeps its RLS, and holding_members_source_shape is unchanged (an owner-added row simply never has a band).
-- Erasure: the column goes with its row on every existing path (member, document, consent grant, holding, household); no new store.
-- FOR LEGAL REVIEW: an age band of family members, children included, read from a schedule.
-- Rollback: expand-only. Revert the code; the column can stay unused. The down path below drops it.
-- DOWN: ALTER TABLE public.holding_members DROP COLUMN IF EXISTS age_band_enc;
ALTER TABLE public.holding_members
  ADD COLUMN IF NOT EXISTS age_band_enc text CHECK (age_band_enc IS NULL OR age_band_enc ~ '^enc2[.]');
