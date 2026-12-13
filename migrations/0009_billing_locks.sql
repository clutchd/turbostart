-- Serialize subscription changes across Workers. Expiry recovers abandoned requests.
CREATE TABLE billing_locks (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
