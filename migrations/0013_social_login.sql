-- A personal sign-in has no organization or membership to enroll.
CREATE TABLE social_login_attempts (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  return_path TEXT NOT NULL,
  session_id TEXT REFERENCES account_sessions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_social_login_expiry ON social_login_attempts(expires_at);
