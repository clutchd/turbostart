-- Private to Canary. Neither mailbox contents nor provider credentials belong here.
CREATE TABLE IF NOT EXISTS assistants (
  account TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  settings TEXT NOT NULL,
  report TEXT,
  checked_day TEXT
);
CREATE TABLE IF NOT EXISTS assistant_limits (
  account TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL
);
