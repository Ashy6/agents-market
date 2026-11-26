CREATE TABLE IF NOT EXISTS agent_execution_attempts (
  id TEXT PRIMARY KEY,
  node_run_id TEXT NOT NULL,
  execution_no INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  input_characters INTEGER NOT NULL DEFAULT 0,
  output_characters INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (node_run_id) REFERENCES node_runs(id) ON DELETE CASCADE,
  UNIQUE (node_run_id, execution_no)
);

CREATE INDEX IF NOT EXISTS idx_agent_execution_attempts_node
  ON agent_execution_attempts(node_run_id, execution_no DESC);

