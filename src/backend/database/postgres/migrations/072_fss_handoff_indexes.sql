-- FSS handoff redrive indexes (review fix). Expand-only, idempotent, no data change, no new table (RLS and the anon/authenticated revoke of migration 068 stand).
--   fss_handoffs_holding_latest_idx   the latest-row lookup of a holding (ORDER BY created_at DESC, id DESC LIMIT 1) and the per-holding counts in the redrive,
--                                     the counts event and the queue claim; no index led on holding_id before (only the open-row unique index, partial).
--   fss_handoffs_queued_stale_idx     the hourly resume claim (state = 'queued' AND updated_at <= cutoff), partial so it stays tiny.
-- Rollback: expand-only. Revert the code; the indexes may be dropped, nothing else depends on them.
CREATE INDEX IF NOT EXISTS fss_handoffs_holding_latest_idx ON public.fss_handoffs (holding_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS fss_handoffs_queued_stale_idx ON public.fss_handoffs (updated_at) WHERE state = 'queued';
