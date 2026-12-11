-- Forward-only migration: pre-warmed standby Fly.io Sprites for sub-5s signup provisioning.

CREATE TABLE IF NOT EXISTS warm_sprites (
  sprite_name TEXT PRIMARY KEY,
  package TEXT NOT NULL DEFAULT 't3code',
  sprite_url TEXT NOT NULL,
  t3_version TEXT NOT NULL,
  baseline_checkpoint_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready',
  claimed_by_handle TEXT,
  created_at TEXT NOT NULL,
  claimed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_warm_sprites_status ON warm_sprites (package, status, created_at);
