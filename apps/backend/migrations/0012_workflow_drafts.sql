ALTER TABLE workflow_definitions ADD COLUMN draft_graph_json TEXT;
ALTER TABLE workflow_definitions ADD COLUMN draft_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workflow_definitions ADD COLUMN published_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workflow_definitions ADD COLUMN published_draft_version INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_workflow_definitions_project_updated
  ON workflow_definitions(project_id, updated_at DESC);
