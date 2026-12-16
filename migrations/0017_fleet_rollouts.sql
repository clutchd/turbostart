ALTER TABLE golden_checkpoints ADD COLUMN build_hash TEXT;

-- Control-plane operators enqueue reviewed patch IDs. No commands or secrets in D1.
CREATE TABLE fleet_rollouts (
  id TEXT PRIMARY KEY,
  release TEXT NOT NULL,
  digest TEXT NOT NULL,
  pilot TEXT NOT NULL,
  wake INTEGER NOT NULL CHECK (wake IN (0,1)),
  state TEXT NOT NULL CHECK (state IN ('staging','running','paused','complete','cancelled')),
  reason TEXT,
  next_batch_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX fleet_one_open ON fleet_rollouts((1))
  WHERE state IN ('staging','running','paused');

CREATE TABLE fleet_targets (
  rollout TEXT NOT NULL REFERENCES fleet_rollouts(id),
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
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (rollout, instance)
);
CREATE INDEX fleet_next ON fleet_targets(rollout,state,updated_at);

-- A manual dashboard update and an operator release share the same per-VM lock.
CREATE TABLE server_update_locks (
  sprite TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  expires INTEGER NOT NULL
);
