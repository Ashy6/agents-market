ALTER TABLE gateway_budget_reservations ADD COLUMN node_run_id TEXT;

CREATE INDEX IF NOT EXISTS idx_gateway_budget_reservations_node
  ON gateway_budget_reservations(node_run_id, expires_at);
