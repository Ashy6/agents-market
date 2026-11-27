ALTER TABLE room_agent_execution_attempts
  ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_room_agent_execution_attempts_status
  ON room_agent_execution_attempts(room_id, status, completed_at);
