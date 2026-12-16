export type ClaimedNodeRun = {
  id: string;
  version: number;
  leaseOwner: string;
  leaseExpiresAt: string;
};

export type UpdatedNodeRunLease = {
  id: string;
  version: number;
  leaseOwner: string;
  leaseExpiresAt: string;
};

export async function claimNodeRun(
  db: D1Database,
  input: { nodeRunId: string; expectedVersion: number; workerId: string; leaseSeconds?: number },
): Promise<ClaimedNodeRun | null> {
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + (input.leaseSeconds ?? 120) * 1000).toISOString();
  const result = await db.prepare(
    `UPDATE node_runs
        SET status = 'running', lease_owner = ?1, lease_expires_at = ?2,
            version = version + 1, started_at = COALESCE(started_at, ?3), updated_at = ?3
      WHERE id = ?4 AND version = ?5
        AND (status = 'ready' OR (status = 'running' AND lease_expires_at < ?3))`,
  ).bind(input.workerId, leaseExpiresAt, now.toISOString(), input.nodeRunId, input.expectedVersion).run();

  // The primary key limits this to one node. Guard triggers add workflow writes to D1 changes.
  if (!result.meta.changes) return null;
  return {
    id: input.nodeRunId,
    version: input.expectedVersion + 1,
    leaseOwner: input.workerId,
    leaseExpiresAt,
  };
}

export async function completeNodeRun(
  db: D1Database,
  input: { nodeRunId: string; expectedVersion: number; workerId: string; output: unknown },
): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await db.prepare(
    `UPDATE node_runs
        SET status = 'succeeded', progress = 100, output_json = ?1,
            lease_owner = NULL, lease_expires_at = NULL,
            version = version + 1, completed_at = ?2, updated_at = ?2
      WHERE id = ?3 AND version = ?4 AND status = 'running' AND lease_owner = ?5`,
  ).bind(JSON.stringify(input.output), now, input.nodeRunId, input.expectedVersion, input.workerId).run();
  return result.meta.changes > 0;
}

export async function heartbeatNodeRun(
  db: D1Database,
  input: { nodeRunId: string; expectedVersion: number; workerId: string; leaseSeconds?: number },
): Promise<UpdatedNodeRunLease | null> {
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + (input.leaseSeconds ?? 120) * 1000).toISOString();
  const result = await db.prepare(
    `UPDATE node_runs
        SET lease_expires_at = ?1, version = version + 1, updated_at = ?2
      WHERE id = ?3 AND version = ?4 AND status = 'running'
        AND lease_owner = ?5 AND lease_expires_at >= ?2`,
  ).bind(leaseExpiresAt, now.toISOString(), input.nodeRunId, input.expectedVersion, input.workerId).run();
  if (result.meta.changes !== 1) return null;
  return {
    id: input.nodeRunId,
    version: input.expectedVersion + 1,
    leaseOwner: input.workerId,
    leaseExpiresAt,
  };
}

export async function recordNodeRunOutput(
  db: D1Database,
  input: { nodeRunId: string; expectedVersion: number; workerId: string; output: unknown },
): Promise<number | null> {
  const now = new Date().toISOString();
  const result = await db.prepare(
    `UPDATE node_runs
        SET progress = 100, output_json = ?1, version = version + 1, updated_at = ?2
      WHERE id = ?3 AND version = ?4 AND status = 'running'
        AND lease_owner = ?5 AND lease_expires_at >= ?2`,
  ).bind(JSON.stringify(input.output), now, input.nodeRunId, input.expectedVersion, input.workerId).run();
  return result.meta.changes === 1 ? input.expectedVersion + 1 : null;
}
