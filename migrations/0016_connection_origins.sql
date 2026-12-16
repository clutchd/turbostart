-- Fingerprints identify either a T3 pairing grant or an explicitly confirmed legacy session.
CREATE TABLE connection_origins (
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  source TEXT NOT NULL CHECK (source IN ('link', 'confirmed')),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  recorded_by TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (instance_id, fingerprint)
);
