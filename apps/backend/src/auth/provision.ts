import type { UserAuthContext } from "./types";

export async function provisionUserIdentity(
  db: D1Database | undefined,
  auth: UserAuthContext,
): Promise<void> {
  if (!db) return;
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(
      `INSERT INTO organizations (id, name, created_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(auth.organizationId, `${auth.displayName}'s organization`, now),
    db.prepare(
      `INSERT INTO users (id, external_subject, display_name, created_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name`,
    ).bind(auth.userId, `${auth.issuer}:${auth.subject}`, auth.displayName, now),
    db.prepare(
      `INSERT INTO organization_members (organization_id, user_id, role, created_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(organization_id, user_id) DO NOTHING`,
    ).bind(auth.organizationId, auth.userId, auth.organizationRole, now),
  ]);
}
