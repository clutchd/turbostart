-- A checkout reserves its addresses until Stripe confirms payment or expiry.
CREATE UNIQUE INDEX idx_onboarding_reserved_handle ON onboarding_sessions (handle);

CREATE TABLE subscription_checkouts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  stripe_session_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  paid_at TEXT,
  ready_at TEXT,
  expired_at TEXT
);
CREATE UNIQUE INDEX idx_open_checkout ON subscription_checkouts (org_id)
  WHERE paid_at IS NULL AND expired_at IS NULL;

CREATE TABLE signup_counts (
  day TEXT NOT NULL,
  event TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, event)
);

CREATE TABLE launch_requests (
  email TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
