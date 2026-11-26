export type RoomAccess = {
  roomId: string;
  organizationId: string;
  role: "owner" | "admin" | "member" | "viewer";
};

export async function getRoomAccess(
  db: D1Database | undefined,
  roomId: string,
  userId: string,
): Promise<RoomAccess | null> {
  if (!db) return null;
  return db.prepare(
    `SELECT r.id AS roomId, p.organization_id AS organizationId, m.role AS role
       FROM project_rooms r
       JOIN projects p ON p.id = r.project_id
       JOIN organization_members m ON m.organization_id = p.organization_id
      WHERE r.id = ?1 AND m.user_id = ?2 AND p.status = 'active'
      LIMIT 1`,
  ).bind(roomId, userId).first<RoomAccess>();
}
