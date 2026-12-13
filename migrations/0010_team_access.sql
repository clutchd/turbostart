-- Preserve current sharing and deletion rules on existing workspaces.
ALTER TABLE organizations ADD COLUMN members_see_all INTEGER NOT NULL DEFAULT 0 CHECK (members_see_all IN (0, 1));
ALTER TABLE organizations ADD COLUMN members_can_delete INTEGER NOT NULL DEFAULT 0 CHECK (members_can_delete IN (0, 1));
ALTER TABLE organizations ADD COLUMN admins_can_invite INTEGER NOT NULL DEFAULT 1 CHECK (admins_can_invite IN (0, 1));
UPDATE organizations SET members_see_all = 1, members_can_delete = 1;
ALTER TABLE members ADD COLUMN provision_override INTEGER CHECK (provision_override IN (0, 1));
ALTER TABLE members ADD COLUMN workos_user_id TEXT;
CREATE UNIQUE INDEX idx_members_workos ON members(org_id, workos_user_id);

ALTER TABLE organizations ADD COLUMN workos_org_id TEXT;
CREATE UNIQUE INDEX idx_org_workos ON organizations(workos_org_id);
ALTER TABLE organizations ADD COLUMN workos_verified_at TEXT;
ALTER TABLE organizations ADD COLUMN sso_verified_at TEXT;
ALTER TABLE organizations ADD COLUMN login_policy TEXT NOT NULL DEFAULT 'optional' CHECK (login_policy IN ('optional', 'workos', 'sso'));
ALTER TABLE organizations ADD COLUMN login_scope TEXT NOT NULL DEFAULT 'everyone' CHECK (login_scope IN ('everyone', 'admins', 'members'));
ALTER TABLE organizations ADD COLUMN login_hours INTEGER NOT NULL DEFAULT 12 CHECK (login_hours IN (4, 12, 24));

-- A WorkOS login grants one workspace. Email sessions keep their existing scope.
ALTER TABLE account_sessions ADD COLUMN workos_org_id TEXT;
ALTER TABLE account_sessions ADD COLUMN workos_user_id TEXT;
ALTER TABLE account_sessions ADD COLUMN workos_method TEXT;

CREATE TABLE workos_login_attempts (
  state_hash TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES account_sessions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_login_attempt_expiry ON workos_login_attempts(expires_at);

CREATE TABLE agent_keys (
 id TEXT PRIMARY KEY,
 org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 name TEXT NOT NULL,
 token_hash TEXT NOT NULL UNIQUE,
 suffix TEXT NOT NULL,
 scopes TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 last_used_at INTEGER,
 revoked_at INTEGER
);
CREATE INDEX idx_agent_keys_org ON agent_keys(org_id);
