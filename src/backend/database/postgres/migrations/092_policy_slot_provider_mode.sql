-- Each policy slot order records which Razorpay mode minted it. Without this, a paid test-mode row would count as a paid slot after
-- the backend switches to live keys, and an open test order would be handed back to a live checkout. Existing rows are test orders
-- (live mode did not exist before this migration), so the default 'test' is correct for them. The partial unique index
-- policy_slot_payments_one_open_order is unchanged: a stale-mode open order is superseded before the new one is inserted.
-- Rollback (synthetic data only): ALTER TABLE policy_slot_payments DROP COLUMN provider_mode;
ALTER TABLE policy_slot_payments
  ADD COLUMN IF NOT EXISTS provider_mode text NOT NULL DEFAULT 'test' CHECK (provider_mode IN ('test', 'live'));
