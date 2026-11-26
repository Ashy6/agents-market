CREATE TABLE IF NOT EXISTS room_agent_execution_attempts (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES project_rooms(id) ON DELETE CASCADE,
  user_message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  input_characters INTEGER NOT NULL DEFAULT 0,
  output_characters INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (room_id, user_message_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_room_agent_execution_attempts_message
  ON room_agent_execution_attempts(room_id, user_message_id, status);

