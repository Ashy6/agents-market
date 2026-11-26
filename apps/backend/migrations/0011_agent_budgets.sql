CREATE TABLE agent_budgets (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  token_limit INTEGER NOT NULL CHECK (token_limit > 0),
  cost_limit_microusd INTEGER NOT NULL CHECK (cost_limit_microusd > 0),
  hard_limit INTEGER NOT NULL DEFAULT 1 CHECK (hard_limit IN (0, 1)),
  warning_percent INTEGER NOT NULL DEFAULT 80 CHECK (warning_percent BETWEEN 1 AND 100),
  concurrency_limit INTEGER NOT NULL DEFAULT 1 CHECK (concurrency_limit BETWEEN 1 AND 100),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, agent_id)
);

ALTER TABLE gateway_usage_events ADD COLUMN organization_id TEXT;
ALTER TABLE gateway_budget_reservations ADD COLUMN organization_id TEXT;
ALTER TABLE gateway_budget_reservations ADD COLUMN agent_id TEXT;

CREATE INDEX idx_agent_budgets_scope
  ON agent_budgets(organization_id, agent_id);

CREATE INDEX idx_gateway_usage_events_agent
  ON gateway_usage_events(organization_id, agent_id, created_at DESC);

CREATE INDEX idx_gateway_budget_reservations_agent
  ON gateway_budget_reservations(organization_id, agent_id, expires_at);
