-- Billing moves from Stripe to Dodo Payments (Merchant of Record). The old stripe_* columns stay (never used again),
-- so this migration only adds: nothing is dropped or rewritten.
ALTER TABLE orgs ADD COLUMN dodo_customer_id TEXT;
ALTER TABLE orgs ADD COLUMN dodo_subscription_id TEXT;

-- One row per checkout page opened, so a payment can be matched to its organisation even if Dodo does not echo metadata.
CREATE TABLE IF NOT EXISTS billing_checkouts (
  session_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  email TEXT NOT NULL,
  with_setup_fee INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS billing_checkouts_email ON billing_checkouts(email);

-- One-time password reset links. Only the SHA-256 of the token is stored.
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_by TEXT NOT NULL          -- 'self' (emailed), or the user id of the admin/owner who made the link
);
