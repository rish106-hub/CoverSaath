-- Chat turn outcome (S5a): how an answered turn ended, stored on the assistant turn so the owner can measure verdict rate and fallback rate
-- with one SQL query. Three typed, nullable columns, all closed vocabulary (no free text, no content):
--   verdict          the answer card verdict (covered, not_covered, partly_covered, depends, unknown)
--   fallback_kind    why the answer is not a normal one (none when it is a normal answer, else the closed kind)
--   fallback_detail  a decline kind (when fallback_kind is decline) or the failing schema check (when it is invalid_schema), else NULL
-- Turns stay append-only (chat_turns_immutable_fn compares whole rows, so the new columns are covered). The columns are written once at insert.
-- Rows written before this migration keep NULL, meaning "before S5"; they are never backfilled.
-- Expand-only and safe to run more than once. Rollback: revert the code; the columns stay NULL.
ALTER TABLE public.chat_turns ADD COLUMN IF NOT EXISTS verdict text CHECK (verdict IS NULL OR verdict IN ('covered', 'not_covered', 'partly_covered', 'depends', 'unknown'));
ALTER TABLE public.chat_turns ADD COLUMN IF NOT EXISTS fallback_kind text CHECK (fallback_kind IS NULL OR fallback_kind IN ('none', 'not_found', 'model_unknown', 'invalid_schema', 'model_error', 'model_uncited', 'guard_dropped', 'decline'));
ALTER TABLE public.chat_turns ADD COLUMN IF NOT EXISTS fallback_detail text;

ALTER TABLE public.chat_turns DROP CONSTRAINT IF EXISTS chat_turns_outcome_check;
-- WHY IS NOT NULL: a NULL detail makes the IN test NULL, and a CHECK passes on NULL, so a bare decline would slip through without it.
ALTER TABLE public.chat_turns ADD CONSTRAINT chat_turns_outcome_check CHECK (
  (role = 'assistant' OR (verdict IS NULL AND fallback_kind IS NULL AND fallback_detail IS NULL))
  AND (
    (fallback_kind = 'decline' AND fallback_detail IS NOT NULL AND fallback_detail IN ('registry_id', 'claim_decision', 'personal_data', 'medical_advice', 'other_insurer', 'product_advice', 'schedule_pointer', 'off_topic', 'out_of_scope'))
    OR (fallback_kind = 'invalid_schema' AND (fallback_detail IS NULL OR fallback_detail IN ('keys', 'status_enum', 'headline_len', 'answer_len', 'answer_sentences', 'member_enum', 'evidence_bounds', 'facts_bounds')))
    OR (fallback_kind IS DISTINCT FROM 'decline' AND fallback_kind IS DISTINCT FROM 'invalid_schema' AND fallback_detail IS NULL)
  )
);
