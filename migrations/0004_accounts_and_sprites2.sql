-- Forward-only migration: passwordless email accounts, sessions, and Sprites 2 golden checkpoints.

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_login_codes_email_created
  ON login_codes (email, created_at DESC);

CREATE TABLE IF NOT EXISTS account_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_sessions_account_id
  ON account_sessions (account_id);

-- Sprites 2 golden checkpoints: fork up to 10,000 independent Sprites per package from 1 checkpoint.
CREATE TABLE IF NOT EXISTS golden_checkpoints (
  package TEXT PRIMARY KEY,
  sprite_name TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL,
  version TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
