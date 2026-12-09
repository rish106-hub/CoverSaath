-- Chat turn limit class (#578): the limit class of a limit answer ("Is there a room rent limit?", "Does a co-payment apply?"), stored on the assistant turn
-- so turn-outcome counts can tell a room-rent "No limit" turn (verdict not_covered, limit_class none) from a real not_covered "No".
--   limit_class  applies (a printed cap or co-payment applies, paired with verdict covered) | none (no limit or co-payment, paired with verdict not_covered) | NULL (not a limit answer)
-- Closed vocabulary, no free text and no content. Written once at insert; chat_turns stay append-only (chat_turns_immutable_fn compares whole rows).
-- Rows written before this migration keep NULL; they are never backfilled.
-- Expand-only and safe to run more than once. Rollback: revert the code; the column stays NULL.
ALTER TABLE public.chat_turns ADD COLUMN IF NOT EXISTS limit_class text;

ALTER TABLE public.chat_turns DROP CONSTRAINT IF EXISTS chat_turns_limit_class_check;
ALTER TABLE public.chat_turns ADD CONSTRAINT chat_turns_limit_class_check CHECK (limit_class IS NULL OR limit_class IN ('applies', 'none'));

ALTER TABLE public.chat_turns DROP CONSTRAINT IF EXISTS chat_turns_limit_class_verdict_check;
-- WHY IS NOT NULL: a NULL verdict makes the IN test NULL, and a CHECK passes on NULL, so a user turn (no verdict) could carry a limit class without it.
ALTER TABLE public.chat_turns ADD CONSTRAINT chat_turns_limit_class_verdict_check CHECK (limit_class IS NULL OR (verdict IS NOT NULL AND verdict IN ('covered', 'not_covered')));
