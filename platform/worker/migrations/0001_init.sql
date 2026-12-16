-- Hugo Trade Shield control plane (Cloudflare D1 / SQLite).
-- Customer screening records are NOT stored here. This database only holds accounts, organisations,
-- entitlements, devices, audit-anchor hashes, dataset releases and operational events.

CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pilot',            -- pilot | active | past_due | suspended | expired | cancelled
  pilot_started TEXT,
  pilot_expires TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'none', -- none | active | past_due | cancelled | manual
  current_period_end TEXT,
  setup_fee_status TEXT NOT NULL DEFAULT 'not_charged', -- not_charged | paid | waived
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  device_limit INTEGER NOT NULL DEFAULT 10,
  suspended_reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  pw_hash TEXT NOT NULL,
  platform_admin INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

-- one organisation per user (a person who works for two companies uses two accounts)
CREATE TABLE IF NOT EXISTS memberships (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
  role TEXT NOT NULL,                              -- owner | admin | reviewer | analyst | viewer
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,                        -- SHA-256 of the session token; the token itself is never stored
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  ip_hash TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS entitlements (
  jti TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  plan TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS entitlements_org ON entitlements(org_id, issued_at);

CREATE TABLE IF NOT EXISTS audit_anchors (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  head TEXT NOT NULL,
  server_time TEXT NOT NULL,
  sig TEXT NOT NULL,
  kid TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS anchors_org ON audit_anchors(org_id, device_id, seq);

CREATE TABLE IF NOT EXISTS dataset_releases (
  version TEXT PRIMARY KEY,
  manifest_json TEXT NOT NULL,
  signature_json TEXT,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  record_count INTEGER NOT NULL,
  status TEXT NOT NULL,                            -- staged | current | superseded | rolled_back
  created_at TEXT NOT NULL,
  activated_at TEXT,
  activated_by TEXT
);

CREATE TABLE IF NOT EXISTS source_checks (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  url TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  ok INTEGER NOT NULL,
  http_status INTEGER,
  last_modified TEXT,
  etag TEXT,
  changed INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX IF NOT EXISTS source_checks_src ON source_checks(source_id, checked_at);

CREATE TABLE IF NOT EXISTS security_events (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  org_id TEXT,
  user_id TEXT,
  type TEXT NOT NULL,
  detail TEXT,
  ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS security_events_ts ON security_events(ts);

CREATE TABLE IF NOT EXISTS error_reports (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  org_id TEXT,
  message TEXT NOT NULL,
  location TEXT,
  app_version TEXT
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS billing_events (
  id TEXT PRIMARY KEY,                             -- Stripe event id (makes webhook handling idempotent)
  type TEXT NOT NULL,
  org_id TEXT,
  received_at TEXT NOT NULL
);
