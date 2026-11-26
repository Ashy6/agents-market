CREATE TABLE room_agent_assignments (
  room_id TEXT NOT NULL REFERENCES project_rooms(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  workflow_order INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  joined_at TEXT NOT NULL,
  PRIMARY KEY (room_id, agent_id)
);

CREATE INDEX idx_room_agent_assignments_order
  ON room_agent_assignments(room_id, active, workflow_order);
