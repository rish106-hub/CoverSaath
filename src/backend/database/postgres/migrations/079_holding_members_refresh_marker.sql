-- Holdings setup (roadmap RM2.2): a stored marker of the last insured-member refresh of a holding, so the setup steps can tell
-- "the policy was read and nobody was found" from "the read has not finished". Collate sets the holding status before the member
-- refresh runs, so the status alone cannot say which of the two it is, and the outcome used to be a log event only.
-- Expand-only and safe to run more than once: two nullable columns on policy_holdings, no new table, no data rewrite. The table keeps its RLS.
--   members_refreshed_at      when the last refresh finished (NULL = never refreshed).
--   members_refresh_outcome   closed code of that refresh (NULL = never refreshed): 'refreshed' = the documents were read (zero rows is a valid
--                             result), 'failed' = the refresh raised, 'skipped' = nothing could be read (no readable document or no reading grant).
-- Neither column holds personal data: a timestamp and a closed code, never a name, a condition or an error message.
-- Rollback: expand-only. Revert the code; the columns can stay unused. The down path below drops both columns, and the existing rows are untouched.
-- DOWN: ALTER TABLE public.policy_holdings DROP COLUMN IF EXISTS members_refresh_outcome;
-- DOWN: ALTER TABLE public.policy_holdings DROP COLUMN IF EXISTS members_refreshed_at;
ALTER TABLE public.policy_holdings
  ADD COLUMN IF NOT EXISTS members_refreshed_at timestamptz;
ALTER TABLE public.policy_holdings
  ADD COLUMN IF NOT EXISTS members_refresh_outcome text
    CHECK (members_refresh_outcome IS NULL OR members_refresh_outcome IN ('refreshed', 'failed', 'skipped'));
-- Backfill: a holding that was already collated before this migration has no marker, and its member refresh outcome is unknown. 'skipped'
-- lets the setup people step open at once with the household list as fallback, instead of waiting for a refresh that will not run again.
-- Idempotent: only rows without a marker are touched, so a second run changes nothing.
UPDATE public.policy_holdings
  SET members_refresh_outcome = 'skipped', members_refreshed_at = now()
  WHERE status IN ('parsed', 'conflicts', 'ready') AND members_refresh_outcome IS NULL;
