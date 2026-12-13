ALTER TABLE accounts ADD COLUMN can_use_reserved_handles INTEGER NOT NULL DEFAULT 0
  CHECK (can_use_reserved_handles IN (0, 1));
