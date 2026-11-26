CREATE TABLE gateway_usage_events (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  model_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
  total_tokens INTEGER NOT NULL CHECK (total_tokens >= 0),
  estimated_cost_microusd INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_gateway_usage_events_created
  ON gateway_usage_events(created_at, model_id);

CREATE TABLE gateway_budgets (
  id TEXT PRIMARY KEY,
  monthly_token_limit INTEGER CHECK (monthly_token_limit IS NULL OR monthly_token_limit > 0),
  monthly_cost_limit_microusd INTEGER CHECK (monthly_cost_limit_microusd IS NULL OR monthly_cost_limit_microusd > 0),
  hard_limit INTEGER NOT NULL DEFAULT 0 CHECK (hard_limit IN (0, 1)),
  updated_at TEXT NOT NULL
);

INSERT INTO gateway_budgets
  (id, monthly_token_limit, monthly_cost_limit_microusd, hard_limit, updated_at)
VALUES ('default', 1000000, 10000000, 0, CURRENT_TIMESTAMP);
