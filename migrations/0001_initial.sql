-- TurboStart control-plane schema (Cloudflare D1 / SQLite).
-- Organization-first from day one so personal subscribers (1 VM) and business
-- accounts (20-1,000+ managed VMs) share the same tables and billing model.

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('personal', 'business')),
  owner_email TEXT NOT NULL,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'inactive'
    CHECK (subscription_status IN ('inactive', 'trialing', 'active', 'past_due', 'canceled')),
  -- NULL means unlimited VMs (business accounts); personal starter defaults to 1.
  max_instances INTEGER,
  default_machine_tier TEXT NOT NULL DEFAULT 'starter'
    CHECK (default_machine_tier IN ('starter', 'standard', 'pro')),
  default_skills_repo TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_organizations_stripe_customer
  ON organizations (stripe_customer_id);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at TEXT NOT NULL,
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS instances (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  owner_email TEXT NOT NULL,
  handle TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'fly-sprite',
  machine_tier TEXT NOT NULL DEFAULT 'starter'
    CHECK (machine_tier IN ('starter', 'standard', 'pro')),
  sprite_name TEXT NOT NULL UNIQUE,
  sprite_url TEXT NOT NULL,
  public_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'provisioning'
    CHECK (status IN ('provisioning', 'running', 'sleeping', 'suspended', 'error', 'deleted')),
  last_checkpoint_id TEXT,
  t3_version TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_instances_org_id ON instances (org_id);
CREATE INDEX IF NOT EXISTS idx_instances_status ON instances (status);

-- Operational telemetry only (wake latency, health checks, recovery actions).
-- Never stores prompts, code, or user content.
CREATE TABLE IF NOT EXISTS health_events (
  id TEXT PRIMARY KEY,
  instance_handle TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'provision',
      'health_check',
      'wake',
      'restart',
      'update',
      'checkpoint',
      'rollback',
      'proxy_error',
      'teardown'
    )
  ),
  status_code INTEGER,
  latency_ms INTEGER,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_health_events_handle_created
  ON health_events (instance_handle, created_at DESC);
