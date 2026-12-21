-- Add custom_session_price_rub column to users table
-- Per-student session price set by the trainer; used when computing unpaid training debts.
-- NULL = use the trainer's general pricing tiers.

ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_session_price_rub INTEGER;