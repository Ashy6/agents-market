ALTER TABLE workflow_runs ADD COLUMN control_state TEXT NOT NULL DEFAULT 'active'
  CHECK (control_state IN ('active', 'paused', 'cancelled'));
ALTER TABLE workflow_runs ADD COLUMN controlled_by TEXT;
ALTER TABLE workflow_runs ADD COLUMN controlled_at TEXT;

CREATE INDEX idx_workflow_runs_control
  ON workflow_runs(control_state, status, updated_at);
