import type { Env } from "../api";
import type { UserAuthContext } from "../auth";
import type { WorkflowGraph, WorkflowNodeDefinition } from "./software-development";

type RecoveryIssueKind = "failed" | "expired_lease" | "review_failure";

type RecoveryNodeRow = {
  id: string;
  nodeKey: string;
  attempt: number;
  status: string;
  version: number;
  errorJson: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
};

function response(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

async function jsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const value = await request.json();
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function canManage(auth: UserAuthContext): boolean {
  return auth.organizationRole === "owner" || auth.organizationRole === "admin";
}

function parseObject(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export function classifyRecoveryIssue(
  node: Pick<RecoveryNodeRow, "status" | "errorJson" | "leaseExpiresAt">,
  now = new Date().toISOString(),
): RecoveryIssueKind | null {
  const error = parseObject(node.errorJson);
  if (node.status === "blocked" && error.code === "automatic_review_failed") return "review_failure";
  if (node.status === "failed") return "failed";
  if (["running", "reviewing"].includes(node.status) && node.leaseExpiresAt && node.leaseExpiresAt <= now) {
    return "expired_lease";
  }
  return null;
}

function eventStatement(
  env: Env,
  runId: string,
  eventType: string,
  actorId: string,
  payload: unknown,
  now: string,
): D1PreparedStatement {
  return env.DB!.prepare(
    `INSERT INTO workflow_events
      (id, workflow_run_id, sequence_no, event_type, actor_type, actor_id, payload_json, created_at)
     SELECT ?1, ?2, COALESCE(MAX(sequence_no), 0) + 1, ?3, 'user', ?4, ?5, ?6
       FROM workflow_events WHERE workflow_run_id = ?2`,
  ).bind(crypto.randomUUID(), runId, eventType, actorId, JSON.stringify(payload), now);
}

async function loadRun(
  env: Env,
  auth: UserAuthContext,
  runId: string,
): Promise<{ status: string; controlState: string; graph: WorkflowGraph } | null> {
  if (!env.DB) return null;
  const row = await env.DB.prepare(
    `SELECT wr.status, COALESCE(wr.control_state, 'active') AS controlState,
            revision.graph_json AS graphJson
       FROM workflow_runs wr
       JOIN workflow_revisions revision ON revision.id = wr.workflow_revision_id
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
      WHERE wr.id = ?1 AND project.organization_id = ?2`,
  ).bind(runId, auth.organizationId).first<{ status: string; controlState: string; graphJson: string }>();
  if (!row) return null;
  return { status: row.status, controlState: row.controlState, graph: JSON.parse(row.graphJson) as WorkflowGraph };
}

async function loadLatestNode(
  env: Env,
  runId: string,
  nodeRunId: string,
): Promise<RecoveryNodeRow | null> {
  if (!env.DB) return null;
  return env.DB.prepare(
    `SELECT node.id, node.node_key AS nodeKey, node.attempt, node.status, node.version,
            node.error_json AS errorJson, node.lease_owner AS leaseOwner,
            node.lease_expires_at AS leaseExpiresAt
       FROM node_runs node
      WHERE node.id = ?1 AND node.workflow_run_id = ?2
        AND node.attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
          WHERE latest.workflow_run_id = node.workflow_run_id AND latest.node_key = node.node_key)`,
  ).bind(nodeRunId, runId).first<RecoveryNodeRow>();
}

function definitionFor(graph: WorkflowGraph, nodeKey: string): WorkflowNodeDefinition | null {
  return graph.nodes.find((node) => node.key === nodeKey) ?? null;
}

export function canSkipNode(definition: WorkflowNodeDefinition | null): boolean {
  return Boolean(definition?.optional && (definition.kind === "task" || definition.kind === "merge"));
}

async function completionEventType(env: Env, runId: string, nodeKey: string): Promise<string | null> {
  if (!env.DB) return null;
  const events = await env.DB.prepare(
    `SELECT payload_json AS payloadJson FROM workflow_events
      WHERE workflow_run_id = ?1 AND event_type = 'node.ready'
      ORDER BY sequence_no DESC LIMIT 100`,
  ).bind(runId).all<{ payloadJson: string }>();
  for (const event of events.results) {
    const payload = parseObject(event.payloadJson);
    if (payload.nodeKey === nodeKey && typeof payload.suffix === "string") {
      return `node.completed:${nodeKey}:${payload.suffix}`;
    }
  }
  return null;
}

export async function listRecoveryIssues(
  env: Env,
  auth: UserAuthContext,
  runId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const run = await loadRun(env, auth, runId);
  if (!run) return response({ error: "Workflow run not found" }, 404);
  const result = await env.DB.prepare(
    `SELECT node.id, node.node_key AS nodeKey, node.attempt, node.status, node.version,
            node.error_json AS errorJson, node.lease_owner AS leaseOwner,
            node.lease_expires_at AS leaseExpiresAt
       FROM node_runs node
      WHERE node.workflow_run_id = ?1
        AND node.attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
          WHERE latest.workflow_run_id = node.workflow_run_id AND latest.node_key = node.node_key)
      ORDER BY node.created_at ASC`,
  ).bind(runId).all<RecoveryNodeRow>();
  const now = new Date().toISOString();
  const items = result.results.flatMap((node) => {
    const issue = classifyRecoveryIssue(node, now);
    if (!issue) return [];
    const definition = definitionFor(run.graph, node.nodeKey);
    const error = parseObject(node.errorJson);
    return [{
      ...node,
      issue,
      nodeName: definition?.name ?? node.nodeKey,
      nodeKind: definition?.kind ?? null,
      optional: Boolean(definition?.optional),
      errorCode: typeof error.code === "string" ? error.code : null,
      errorMessage: typeof error.message === "string" ? error.message : null,
    }];
  });
  return response({ items, generatedAt: now });
}

export async function releaseExpiredNodeLease(
  env: Env,
  auth: UserAuthContext,
  runId: string,
  nodeRunId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  if (!canManage(auth)) return response({ error: "Only organization owners and admins can release leases" }, 403);
  const [run, node] = await Promise.all([loadRun(env, auth, runId), loadLatestNode(env, runId, nodeRunId)]);
  if (!run || !node) return response({ error: "Workflow node not found" }, 404);
  if (run.controlState === "cancelled") return response({ error: "Cancelled workflows cannot be recovered" }, 409);
  const now = new Date().toISOString();
  if (!node.leaseExpiresAt || node.leaseExpiresAt > now || !["running", "reviewing"].includes(node.status)) {
    return response({ error: "Node does not have an expired active lease" }, 409);
  }
  const definition = definitionFor(run.graph, node.nodeKey);
  const nextStatus = definition?.kind === "review" ? "reviewing" : "ready";
  const updated = await env.DB.prepare(
    `UPDATE node_runs SET status = ?1, lease_owner = NULL, lease_expires_at = NULL,
            version = version + 1, updated_at = ?2
      WHERE id = ?3 AND lease_expires_at <= ?2 AND status IN ('running', 'reviewing')`,
  ).bind(nextStatus, now, node.id).run();
  if (updated.meta.changes !== 1) return response({ error: "Lease changed before it could be released" }, 409);
  await eventStatement(env, runId, "node.lease-released", auth.userId, {
    nodeKey: node.nodeKey, nodeRunId: node.id, previousOwner: node.leaseOwner,
  }, now).run();
  return response({ accepted: true, nodeRunId: node.id, nodeKey: node.nodeKey, status: nextStatus }, 200);
}

export async function manuallyCompleteNode(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  runId: string,
  nodeRunId: string,
): Promise<Response> {
  if (!env.DB || !env.PROJECT_WORKFLOW) return response({ error: "D1 and PROJECT_WORKFLOW bindings are required" }, 503);
  if (!canManage(auth)) return response({ error: "Only organization owners and admins can complete nodes" }, 403);
  const body = await jsonObject(request);
  const action = body?.action === "skip" ? "skip" : "complete";
  if (!("output" in (body ?? {}))) return response({ error: "output is required" }, 400);
  const serialized = JSON.stringify(body?.output);
  if (serialized === undefined) return response({ error: "output must be JSON serializable" }, 400);
  if (serialized.length > 1_000_000) return response({ error: "Node output is too large" }, 413);
  const [run, node] = await Promise.all([loadRun(env, auth, runId), loadLatestNode(env, runId, nodeRunId)]);
  if (!run || !node) return response({ error: "Workflow node not found" }, 404);
  if (run.controlState !== "active" || ["succeeded", "cancelled"].includes(run.status)) {
    return response({ error: "Workflow must be active to complete a node" }, 409);
  }
  const definition = definitionFor(run.graph, node.nodeKey);
  if (!definition || !["task", "merge"].includes(definition.kind)) {
    return response({ error: "Only task or merge nodes support manual completion" }, 409);
  }
  if (action === "skip" && !canSkipNode(definition)) {
    return response({ error: "Only explicitly optional nodes can be skipped" }, 409);
  }
  const now = new Date().toISOString();
  if (node.leaseExpiresAt && node.leaseExpiresAt > now) {
    return response({ error: "Node has an active execution lease" }, 409);
  }
  if (!["ready", "running", "failed"].includes(node.status)) {
    return response({ error: "Node is not waiting for a task completion" }, 409);
  }
  const eventType = await completionEventType(env, runId, node.nodeKey);
  if (!eventType) return response({ error: "Node is not waiting for a completion event" }, 409);
  const output = action === "skip"
    ? { skipped: true, reason: typeof body?.reason === "string" ? body.reason.slice(0, 1000) : "Owner skipped optional node", output: body?.output }
    : body?.output;
  const updated = await env.DB.prepare(
    `UPDATE node_runs SET status = 'running', progress = 100, output_json = ?1,
            error_json = NULL, lease_owner = NULL, lease_expires_at = NULL,
            version = version + 1, updated_at = ?2
      WHERE id = ?3 AND version = ?4 AND status IN ('ready', 'running', 'failed')
        AND (lease_expires_at IS NULL OR lease_expires_at <= ?2)`,
  ).bind(JSON.stringify(output), now, node.id, node.version).run();
  if (updated.meta.changes !== 1) {
    return response({ error: "Node changed or was claimed before manual completion" }, 409);
  }
  await eventStatement(
    env,
    runId,
    action === "skip" ? "node.skip-requested" : "node.manual-completion-requested",
    auth.userId,
    { nodeKey: node.nodeKey, nodeRunId: node.id },
    now,
  ).run();
  try {
    await (await env.PROJECT_WORKFLOW.get(runId)).sendEvent({
      type: eventType,
      payload: {
        output,
        summary: typeof body?.summary === "string" ? body.summary.slice(0, 2000) : undefined,
        manual: true,
        skipped: action === "skip",
      },
    });
  } catch {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE node_runs SET status = 'failed',
                error_json = ?1, lease_owner = NULL, lease_expires_at = NULL,
                version = version + 1, updated_at = ?2
          WHERE id = ?3`,
      ).bind(JSON.stringify({
        code: "manual_completion_event_failed",
        message: "Output was saved but the Workflow event must be retried",
      }), new Date().toISOString(), node.id),
      eventStatement(env, runId, "node.manual-completion-event-failed", auth.userId, {
        nodeKey: node.nodeKey, nodeRunId: node.id,
      }, new Date().toISOString()),
    ]);
    return response({ error: "Output was saved but the Workflow event must be retried" }, 503);
  }
  return response({ accepted: true, nodeRunId: node.id, nodeKey: node.nodeKey, action, eventType }, 202);
}
