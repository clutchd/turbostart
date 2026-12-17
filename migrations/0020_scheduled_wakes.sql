-- A guest publishes only its next deadline. Keep the timestamp of cancellations
-- so a delayed request cannot re-arm an older schedule.
CREATE TABLE scheduled_wakes (
  instance_id TEXT PRIMARY KEY REFERENCES instances(id) ON DELETE CASCADE,
  sprite_name TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  due_at INTEGER,
  claimed_until INTEGER
);
CREATE INDEX scheduled_wakes_due ON scheduled_wakes(due_at) WHERE due_at IS NOT NULL;
