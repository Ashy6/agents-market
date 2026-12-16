ALTER TABLE chat_messages ADD COLUMN sequence_no INTEGER;
WITH numbered AS MATERIALIZED (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY room_id ORDER BY created_at, rowid) AS seq
  FROM chat_messages
)
UPDATE chat_messages SET sequence_no = (SELECT seq FROM numbered WHERE numbered.id = chat_messages.id);
CREATE UNIQUE INDEX idx_room_sequence ON chat_messages(room_id,sequence_no);
CREATE TABLE room_sequences(room_id TEXT PRIMARY KEY REFERENCES project_rooms(id) ON DELETE CASCADE, last_no INTEGER NOT NULL);
INSERT INTO room_sequences SELECT room_id,MAX(sequence_no) FROM chat_messages GROUP BY room_id;
CREATE TRIGGER assign_room_sequence AFTER INSERT ON chat_messages
BEGIN
  INSERT INTO room_sequences(room_id,last_no) VALUES(NEW.room_id,1)
    ON CONFLICT(room_id) DO UPDATE SET last_no=last_no+1;
  UPDATE chat_messages SET sequence_no=(SELECT last_no FROM room_sequences WHERE room_id=NEW.room_id)
    WHERE id=NEW.id;
END;
