ALTER TABLE workflow_runs ADD COLUMN parent_run_id TEXT;
ALTER TABLE workflow_runs ADD COLUMN restarted_from_node_key TEXT;

ALTER TABLE node_runs ADD COLUMN recovery_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE workflow_dead_letters (
  id TEXT PRIMARY KEY,
  workflow_run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  node_run_id TEXT NOT NULL REFERENCES node_runs(id) ON DELETE CASCADE,
  node_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution_json TEXT,
  UNIQUE (node_run_id)
);

CREATE INDEX idx_workflow_dead_letters_open
  ON workflow_dead_letters(status, created_at);

CREATE INDEX idx_workflow_runs_parent
  ON workflow_runs(parent_run_id, created_at);
