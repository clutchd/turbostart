-- Runtime indexes for hot auth, cron, dashboard, and operator queries.
CREATE INDEX idx_organizations_owner_email ON organizations (LOWER(owner_email));
CREATE INDEX idx_members_email_org ON members (LOWER(email), org_id);
CREATE INDEX idx_onboarding_org_slug_created_status ON onboarding_sessions (org_slug, created_at DESC, status);
CREATE INDEX idx_onboarding_sprite_status ON onboarding_sessions (sprite_name, status);
CREATE INDEX idx_instances_active_created ON instances (created_at DESC) WHERE status != 'deleted';
PRAGMA optimize;
