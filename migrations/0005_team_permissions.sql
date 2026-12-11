-- Team self-serve provisioning setting (1 = members may spin up servers on team billing, 0 = admins only).
ALTER TABLE organizations ADD COLUMN members_can_provision INTEGER NOT NULL DEFAULT 1;
