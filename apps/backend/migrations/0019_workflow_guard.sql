-- Count elapsed automated wall time once even with parallel nodes.
ALTER TABLE workflow_runs ADD COLUMN active_seconds INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workflow_runs ADD COLUMN active_since INTEGER;
ALTER TABLE workflow_runs ADD COLUMN last_progress INTEGER;
CREATE VIEW current_workflow_nodes AS
 SELECT n.* FROM node_runs n WHERE n.attempt=(SELECT MAX(t.attempt) FROM node_runs t
   WHERE t.workflow_run_id=n.workflow_run_id AND t.node_key=n.node_key);
UPDATE workflow_runs SET active_since=unixepoch(),last_progress=unixepoch()
 WHERE status='running' AND control_state='active' AND EXISTS (
   SELECT 1 FROM current_workflow_nodes WHERE workflow_run_id=workflow_runs.id AND status IN ('ready','running','reviewing'));
CREATE TRIGGER guard_node_update AFTER UPDATE OF status ON node_runs BEGIN
  UPDATE workflow_runs SET
    active_seconds=active_seconds+MAX(0,unixepoch()-COALESCE(active_since,unixepoch())),
    active_since=CASE WHEN control_state='active' AND EXISTS(
      SELECT 1 FROM current_workflow_nodes WHERE workflow_run_id=NEW.workflow_run_id AND status IN ('ready','running','reviewing')
    ) AND NOT EXISTS(
      SELECT 1 FROM current_workflow_nodes WHERE workflow_run_id=NEW.workflow_run_id
        AND (status='failed' OR (status='blocked' AND error_json IS NOT NULL))
    ) THEN unixepoch() END,
    last_progress=CASE WHEN NEW.status IN ('succeeded','rejected','pending') OR active_since IS NULL
      THEN unixepoch() ELSE last_progress END
    WHERE id=NEW.workflow_run_id;
END;
CREATE TRIGGER guard_node_insert AFTER INSERT ON node_runs WHEN NEW.status='ready' BEGIN
  UPDATE workflow_runs SET
    active_seconds=active_seconds+MAX(0,unixepoch()-COALESCE(active_since,unixepoch())),
    active_since=CASE WHEN control_state='active' AND EXISTS(
      SELECT 1 FROM current_workflow_nodes WHERE workflow_run_id=NEW.workflow_run_id AND status IN ('ready','running','reviewing')
    ) AND NOT EXISTS(
      SELECT 1 FROM current_workflow_nodes WHERE workflow_run_id=NEW.workflow_run_id
        AND (status='failed' OR (status='blocked' AND error_json IS NOT NULL))
    ) THEN unixepoch() END,
    last_progress=CASE WHEN NEW.status IN ('succeeded','rejected','pending') OR active_since IS NULL
      THEN unixepoch() ELSE last_progress END
    WHERE id=NEW.workflow_run_id;
END;
CREATE TRIGGER guard_control AFTER UPDATE OF control_state,status ON workflow_runs
WHEN NEW.control_state<>OLD.control_state OR NEW.status<>OLD.status BEGIN
  UPDATE workflow_runs SET active_seconds=active_seconds+MAX(0,unixepoch()-COALESCE(active_since,unixepoch())),
    active_since=CASE WHEN NEW.status='running' AND NEW.control_state='active' AND EXISTS(
      SELECT 1 FROM current_workflow_nodes WHERE workflow_run_id=NEW.id AND status IN ('ready','running','reviewing')
    ) THEN unixepoch() END,last_progress=unixepoch() WHERE id=NEW.id;
END;

CREATE VIEW workflow_guard AS
SELECT g.*, CASE
 WHEN status!='running' THEN NULL
 WHEN failedKey IS NOT NULL THEN 'node_failed'
 WHEN activeSeconds>=7200 THEN 'time_limit'
 WHEN idleSeconds>=900 THEN 'stalled'
 WHEN attempts>=80 THEN 'attempt_limit'
 END AS reason
FROM (SELECT w.id,w.status,
  w.active_seconds+MAX(0,unixepoch()-COALESCE(w.active_since,unixepoch())) AS activeSeconds,
  CASE WHEN w.active_since IS NULL THEN 0 ELSE MAX(0,unixepoch()-w.last_progress) END AS idleSeconds,
  (SELECT n.node_key FROM current_workflow_nodes n WHERE n.workflow_run_id=w.id
    AND (n.status='failed' OR (n.status='blocked' AND n.error_json IS NOT NULL)) LIMIT 1) AS failedKey,
  (SELECT COUNT(*) FROM agent_execution_attempts a JOIN node_runs n ON a.node_run_id=n.id WHERE n.workflow_run_id=w.id) AS attempts,
  (SELECT COUNT(*) FROM workflow_events e WHERE e.workflow_run_id=w.id AND e.event_type='workflow.invalidated') AS cycles
 FROM workflow_runs w) g;
