-- Forward-only migration: self-serve onboarding sessions and promo/comp codes.

CREATE TABLE IF NOT EXISTS promo_codes (
  code TEXT PRIMARY KEY,
  percent_off INTEGER NOT NULL,
  max_redemptions INTEGER,
  redeemed_count INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS onboarding_sessions (
  id TEXT PRIMARY KEY,
  access_token TEXT NOT NULL,
  handle TEXT NOT NULL,
  display_name TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  org_slug TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'personal',
  promo_code TEXT,
  stripe_session_id TEXT,
  status TEXT NOT NULL,
  sprite_name TEXT,
  sprite_url TEXT,
  baseline_checkpoint_id TEXT,
  t3_version TEXT,
  pair_url TEXT,
  mobile_app_link TEXT,
  pair_expires_at TEXT,
  error_detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_onboarding_handle ON onboarding_sessions (handle);
CREATE INDEX IF NOT EXISTS idx_onboarding_stripe_session ON onboarding_sessions (stripe_session_id);
