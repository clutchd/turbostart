CREATE TABLE IF NOT EXISTS connection_events (
  id TEXT PRIMARY KEY,
  instance_handle TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('ws_connect', 'browser_pair', 'token_exchange')),
  client_ip TEXT,
  country TEXT,
  city TEXT,
  asn INTEGER,
  as_organization TEXT,
  client_summary TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_connection_events_handle_created
  ON connection_events (instance_handle, created_at DESC);
