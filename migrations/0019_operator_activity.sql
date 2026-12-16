-- Operator diagnostics contain fixed categories only, never URLs or request bodies.
CREATE TABLE operator_activity (
  id INTEGER PRIMARY KEY,
  instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
  client TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('connect', 'upload')),
  step TEXT NOT NULL CHECK (step IN ('ticket_check', 'ticket', 'socket', 'upload_check', 'upload')),
  source TEXT NOT NULL CHECK (source IN ('router', 'upstream', 'proxy')),
  success INTEGER NOT NULL CHECK (success IN (0, 1)),
  status_code INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  observed_at INTEGER NOT NULL
);

CREATE INDEX operator_activity_time ON operator_activity(observed_at);
CREATE INDEX operator_activity_server ON operator_activity(instance_id);
