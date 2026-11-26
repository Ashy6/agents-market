CREATE TABLE scoped_budgets (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('project', 'workflow')),
  scope_id TEXT NOT NULL,
  token_limit INTEGER NOT NULL CHECK (token_limit > 0),
  cost_limit_microusd INTEGER NOT NULL CHECK (cost_limit_microusd > 0),
  hard_limit INTEGER NOT NULL DEFAULT 1 CHECK (hard_limit IN (0, 1)),
  warning_percent INTEGER NOT NULL DEFAULT 80 CHECK (warning_percent BETWEEN 1 AND 100),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (scope_type, scope_id)
);

CREATE INDEX idx_scoped_budgets_scope
  ON scoped_budgets(scope_type, scope_id);

ALTER TABLE gateway_usage_events ADD COLUMN project_id TEXT;
ALTER TABLE gateway_budget_reservations ADD COLUMN project_id TEXT;
ALTER TABLE gateway_budget_reservations ADD COLUMN workflow_run_id TEXT;

CREATE INDEX idx_gateway_usage_events_project
  ON gateway_usage_events(project_id, created_at DESC);

CREATE INDEX idx_gateway_budget_reservations_project
  ON gateway_budget_reservations(project_id, expires_at);

CREATE INDEX idx_gateway_budget_reservations_workflow
  ON gateway_budget_reservations(workflow_run_id, expires_at);
