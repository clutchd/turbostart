-- One authenticated, encrypted API-key set per workspace. A version mismatch is retryable.
CREATE TABLE workspace_credentials (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  sealed TEXT NOT NULL
);
ALTER TABLE instances ADD COLUMN credentials_version INTEGER NOT NULL DEFAULT 0;
