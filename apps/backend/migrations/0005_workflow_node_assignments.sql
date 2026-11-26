CREATE TABLE workflow_node_assignments (
  workflow_run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  node_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_role TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  PRIMARY KEY (workflow_run_id, node_key)
);

CREATE INDEX idx_workflow_node_assignments_agent
  ON workflow_node_assignments(workflow_run_id, agent_id, node_key);
