-- Holdings setup (chat-quality plan T2.2): a monotonic per-holding revision for the 4-5 step setup, and a fingerprint of the last answer.
-- Expand-only and safe to run more than once: two columns on policy_holdings, no new table, no data rewrite.
--   setup_revision          integer that only grows: every accepted setup answer adds one, under the household lock. The setup machine's own
--                           revision is derived from row counts and can fall (a removed member, a revoked grant, a deleted declaration) and
--                           then match an old ifMatch again; this counter never repeats, so a stale answer can never be accepted.
--   setup_last_answer_hash  sha256 (hex) of the last accepted answer's step, ifMatch and normalised answers. It lets a double-submit of the
--                           same answer return the current step instead of a conflict. A hash only: never an answer value, name or condition.
-- Neither column holds personal data. The columns go with the holding when it is erased.
-- Rollback: expand-only. Revert the code; the columns can stay unused, or a synthetic-only project may drop them.
ALTER TABLE public.policy_holdings
  ADD COLUMN IF NOT EXISTS setup_revision integer NOT NULL DEFAULT 0 CHECK (setup_revision >= 0);
ALTER TABLE public.policy_holdings
  ADD COLUMN IF NOT EXISTS setup_last_answer_hash text CHECK (setup_last_answer_hash IS NULL OR setup_last_answer_hash ~ '^[0-9a-f]{64}$');
