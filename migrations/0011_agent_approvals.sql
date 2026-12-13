-- Quotes authorize exactly one owner-reviewed order. Never store session credentials here.
CREATE TABLE agent_approvals (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL REFERENCES agent_keys(id) ON DELETE CASCADE,
  request_json TEXT NOT NULL CHECK (json_valid(request_json)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'checkout', 'provisioning', 'rejected', 'failed')),
  checkout_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_agent_approvals_expiry ON agent_approvals(expires_at);
CREATE INDEX idx_agent_approvals_key ON agent_approvals(key_id);
