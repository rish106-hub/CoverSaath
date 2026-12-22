-- Product term reads, regulator standard (TPR W3e): a fourth reader 'irdai_match' and a fourth trust 'regulator_standard' for an exclusion
-- clause printed word for word as in the IRDAI 2019 standard text (Excl04 to Excl18). Public product wording only, still GLOBAL: no
-- household, holding, member, case or consent column. The engine may answer "No, excluded" from such a row, but only to an
-- exclusion-level question (decide rule R5 with the item guard R5n). FOR LEGAL REVIEW: regulator text as an answer.
-- The shape check keeps the new trust narrow: a regulator row is always status not_covered, headline, one agreeing reader, an excl.04 to
-- excl.18 key and carries no guard flag, condition or exception; reader and trust only ever appear together.
-- Expand-only and safe to run more than once. Constraint names are the ones PostgreSQL generated for the 096 column CHECKs.
-- Rollback: DELETE FROM public.product_term_reads WHERE reader = 'irdai_match'; drop product_term_reads_regulator_shape; re-add the 096
--   trust and reader CHECKs (three values and three readers); DELETE FROM schema_migrations WHERE version = '098_product_term_reads_regulator_standard.sql'.
ALTER TABLE public.product_term_reads DROP CONSTRAINT IF EXISTS product_term_reads_trust_check;
ALTER TABLE public.product_term_reads ADD CONSTRAINT product_term_reads_trust_check
  CHECK (trust IN ('extracted_unverified', 'conflicting', 'unknown', 'regulator_standard'));
ALTER TABLE public.product_term_reads DROP CONSTRAINT IF EXISTS product_term_reads_reader_check;
ALTER TABLE public.product_term_reads ADD CONSTRAINT product_term_reads_reader_check
  CHECK (reader IN ('rule', 'model_a', 'model_b', 'irdai_match'));
ALTER TABLE public.product_term_reads DROP CONSTRAINT IF EXISTS product_term_reads_regulator_shape;
ALTER TABLE public.product_term_reads ADD CONSTRAINT product_term_reads_regulator_shape CHECK (
  (trust = 'regulator_standard') = (reader = 'irdai_match') AND (trust <> 'regulator_standard' OR (status = 'not_covered'
  AND term_key ~ '^excl\.(0[4-9]|1[0-8])$' AND headline AND agree_count = 1 AND cardinality(guard_flags) = 0
  AND cardinality(conditions) = 0 AND cardinality(exceptions) = 0)));
