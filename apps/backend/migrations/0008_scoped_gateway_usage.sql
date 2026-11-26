ALTER TABLE gateway_usage_events ADD COLUMN source TEXT;
ALTER TABLE gateway_usage_events ADD COLUMN workflow_run_id TEXT;
ALTER TABLE gateway_usage_events ADD COLUMN node_run_id TEXT;
ALTER TABLE gateway_usage_events ADD COLUMN room_id TEXT;
ALTER TABLE gateway_usage_events ADD COLUMN agent_id TEXT;
ALTER TABLE gateway_usage_events ADD COLUMN execution_attempt_id TEXT;

CREATE INDEX idx_gateway_usage_events_workflow
  ON gateway_usage_events(workflow_run_id, created_at DESC);

CREATE INDEX idx_gateway_usage_events_attempt
  ON gateway_usage_events(execution_attempt_id);
