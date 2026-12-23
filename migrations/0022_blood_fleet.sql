-- Blood and the original router share a server lock, never a rollout queue.
-- Only a reviewed operator deployment can create a running release. No defaults
-- arm a rollout, wake a machine or copy an approval from the original scheduler.
CREATE TABLE blood_fleet_rollouts (
  id TEXT PRIMARY KEY,
  release TEXT NOT NULL,
  digest TEXT NOT NULL,
  pilot TEXT NOT NULL,
  wake INTEGER NOT NULL CHECK (wake IN (0,1)),
  state TEXT NOT NULL CHECK (state IN ('staging','running','paused','complete','cancelled')),
  reason TEXT,
  next_batch_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  open_slot INTEGER NOT NULL DEFAULT 1 CHECK (open_slot=1)
);
CREATE UNIQUE INDEX blood_fleet_one_open ON blood_fleet_rollouts(open_slot)
  WHERE state IN ('staging','running','paused');

CREATE TABLE blood_fleet_targets (
  rollout TEXT NOT NULL REFERENCES blood_fleet_rollouts(id),
  instance TEXT NOT NULL,
  org TEXT NOT NULL,
  handle TEXT NOT NULL,
  sprite TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','working','sleeping','busy','verified','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  checkpoint TEXT,
  version TEXT,
  reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (rollout, instance),
  UNIQUE (rollout, handle),
  UNIQUE (rollout, sprite)
);
CREATE INDEX blood_fleet_next ON blood_fleet_targets(rollout,state,updated_at);
