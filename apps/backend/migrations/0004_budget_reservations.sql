CREATE TABLE gateway_budget_reservations (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  reserved_tokens INTEGER NOT NULL CHECK (reserved_tokens >= 0),
  reserved_cost_microusd INTEGER,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX idx_gateway_budget_reservations_expiry
  ON gateway_budget_reservations(expires_at);
