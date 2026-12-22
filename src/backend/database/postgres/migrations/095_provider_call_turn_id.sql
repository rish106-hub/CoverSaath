-- Provider call turn id (stage S0). Expand-only and safe to run more than once: one nullable column and one named check.
-- turn_id: an opaque chat turn id (same shape as the chat API id), never text or personal data. NULL for existing rows,
-- system calls and any call whose caller passes no id. No foreign key: the audit row is written before the turn exists,
-- and SET NULL would be an UPDATE that the append-only trigger (056) refuses. No index: no measured read path yet.
-- Append-only trigger, scope trigger, RLS and grants are unchanged. Household erasure already deletes the row.
-- Rollback: expand-only. Revert the code; a synthetic-only project may drop the check and the column and
--   DELETE FROM schema_migrations WHERE version = '095_provider_call_turn_id.sql'. Once live rows exist: forward-only.
ALTER TABLE public.provider_calls ADD COLUMN IF NOT EXISTS turn_id text;
ALTER TABLE public.provider_calls DROP CONSTRAINT IF EXISTS provider_calls_turn_id_shape;
ALTER TABLE public.provider_calls ADD CONSTRAINT provider_calls_turn_id_shape
  CHECK (turn_id IS NULL OR turn_id ~ '^[A-Za-z0-9_.:-]{1,100}$');
