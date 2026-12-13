-- The browser only gets an opaque local handle. New sessions are backed by WorkOS.
ALTER TABLE accounts ADD COLUMN workos_user_id TEXT;
CREATE UNIQUE INDEX idx_accounts_workos ON accounts(workos_user_id);
ALTER TABLE account_sessions ADD COLUMN workos_session_id TEXT;
CREATE UNIQUE INDEX idx_sessions_workos ON account_sessions(workos_session_id);

-- Keep identity work in the same transaction as the underlying workspace change.
CREATE TABLE workos_sync (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL CHECK (action IN ('user','org','member','remove')),
  record_id TEXT NOT NULL,
  remote_org TEXT,
  next_attempt INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_workos_due ON workos_sync(next_attempt);

CREATE TRIGGER sync_account AFTER INSERT ON accounts WHEN NEW.workos_user_id IS NULL BEGIN
  INSERT INTO workos_sync(action,record_id) VALUES('user',NEW.id);
END;
CREATE TRIGGER sync_org AFTER INSERT ON organizations BEGIN
  INSERT INTO workos_sync(action,record_id) VALUES('org',NEW.id);
END;
CREATE TRIGGER sync_org_name AFTER UPDATE OF name ON organizations WHEN OLD.name != NEW.name BEGIN
  INSERT INTO workos_sync(action,record_id) VALUES('org',NEW.id);
END;
CREATE TRIGGER sync_member AFTER INSERT ON members BEGIN
  INSERT INTO workos_sync(action,record_id) VALUES('member',NEW.id);
END;
CREATE TRIGGER unsync_member BEFORE DELETE ON members WHEN OLD.workos_user_id IS NOT NULL BEGIN
  INSERT INTO workos_sync(action,record_id,remote_org)
    SELECT 'remove',OLD.workos_user_id,workos_org_id FROM organizations
    WHERE id=OLD.org_id AND workos_org_id IS NOT NULL;
END;
CREATE TRIGGER unsync_org BEFORE DELETE ON organizations WHEN OLD.workos_org_id IS NOT NULL BEGIN
  INSERT INTO workos_sync(action,record_id,remote_org)
    SELECT 'remove',workos_user_id,OLD.workos_org_id FROM members
    WHERE org_id=OLD.id AND workos_user_id IS NOT NULL;
END;

INSERT INTO workos_sync(action,record_id) SELECT 'org',id FROM organizations;
INSERT INTO workos_sync(action,record_id) SELECT 'user',id FROM accounts;
INSERT INTO workos_sync(action,record_id) SELECT 'member',id FROM members;
