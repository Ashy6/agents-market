-- Existing runs have not been confirmed under the guest policy.
ALTER TABLE workflow_runs ADD COLUMN guest_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(guest_confirmed IN (0,1));
ALTER TABLE gateway_usage_events ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gateway_usage_events ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0;
