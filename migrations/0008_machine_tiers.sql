ALTER TABLE onboarding_sessions
  ADD COLUMN machine_tier TEXT NOT NULL DEFAULT 'starter'
  CHECK (machine_tier IN ('starter', 'standard', 'pro'));
