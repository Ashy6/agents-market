import type { Env } from "../api";
import type { UserAuthContext } from "../auth";
import { getAgentById } from "../data/agents";
import type { WorkflowGraph } from "./software-development";

export type WorkflowControlAction = "pause" | "resume" | "cancel";

type RunAccess = {
  id: string;
  status: string;
  controlState: "active" | "paused" | "cancelled";
  roomId: string;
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

export function validateControlTransition(
  status: string,
  controlState: string,
  action: WorkflowControlAction,
): string | null {
  if (["succeeded", "cancelled"].includes(status) || controlState === "cancelled") {
    return "Completed or cancelled workflows cannot be controlled";
  }
  if (action === "pause" && controlState !== "active") return "Workflow is not active";
  if (action === "resume" && controlState !== "paused") return "Workflow is not paused";
  return null;
}

async function loadRun(env: Env, auth: UserAuthContext, runId: string): Promise<RunAccess | null> {
  if (!env.DB) return null;
  return env.DB.prepare(
    `SELECT wr.id, wr.status, COALESCE(wr.control_state, 'active') AS controlState,
            wr.room_id AS roomId
       FROM workflow_runs wr
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
      WHERE wr.id = ?1 AND project.organization_id = ?2`,
  ).bind(runId, auth.organizationId).first<RunAccess>();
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

export async function controlWorkflowRun(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  runId: string,
): Promise<Response> {
  if (!env.DB || !env.PROJECT_WORKFLOW) return response({ error: "D1 and PROJECT_WORKFLOW bindings are required" }, 503);
  if (!canManage(auth)) return response({ error: "Only organization owners and admins can control workflows" }, 403);
  const body = await jsonObject(request);
  const action = body?.action;
  if (action !== "pause" && action !== "resume" && action !== "cancel") {
    return response({ error: "action must be pause, resume, or cancel" }, 400);
  }
  const run = await loadRun(env, auth, runId);
  if (!run) return response({ error: "Workflow run not found" }, 404);
  const transitionError = validateControlTransition(run.status, run.controlState, action);
  if (transitionError) return response({ error: transitionError }, 409);

  const instance = await env.PROJECT_WORKFLOW.get(runId);
  try {
    if (action === "pause") await instance.pause();
    else if (action === "resume") await instance.resume();
    else await instance.terminate();
  } catch (error) {
    return response({ error: error instanceof Error ? error.message : `Unable to ${action} workflow` }, 409);
  }

  const now = new Date().toISOString();
  if (action === "cancel") {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE workflow_runs SET status = 'cancelled', control_state = 'cancelled',
                controlled_by = ?1, controlled_at = ?2, completed_at = ?2, updated_at = ?2
          WHERE id = ?3`,
      ).bind(auth.userId, now, runId),
      env.DB.prepare(
        `UPDATE node_runs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
                version = version + 1, completed_at = ?1, updated_at = ?1
          WHERE workflow_run_id = ?2 AND status NOT IN ('succeeded', 'cancelled')`,
      ).bind(now, runId),
      eventStatement(env, runId, "workflow.cancelled", auth.userId, { previousStatus: run.status }, now),
    ]);
  } else {
    const controlState = action === "pause" ? "paused" : "active";
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE workflow_runs SET control_state = ?1, controlled_by = ?2,
                controlled_at = ?3, updated_at = ?3 WHERE id = ?4`,
      ).bind(controlState, auth.userId, now, runId),
      eventStatement(env, runId, `workflow.${action}d`, auth.userId, {}, now),
    ]);
  }
  return response({ accepted: true, runId, action, controlState: action === "cancel" ? "cancelled" : action === "pause" ? "paused" : "active" }, 202);
}

export async function retryFailedNode(
  env: Env,
  auth: UserAuthContext,
  runId: string,
  nodeRunId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  if (!canManage(auth)) return response({ error: "Only organization owners and admins can retry nodes" }, 403);
  const row = await env.DB.prepare(
    `SELECT node.id, node.node_key AS nodeKey, node.attempt, node.status,
            node.agent_revision_id AS agentRevisionId, node.input_json AS inputJson,
            revision.graph_json AS graphJson, wr.control_state AS controlState
       FROM node_runs node
       JOIN workflow_runs wr ON wr.id = node.workflow_run_id
       JOIN workflow_revisions revision ON revision.id = wr.workflow_revision_id
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
      WHERE node.id = ?1 AND node.workflow_run_id = ?2 AND project.organization_id = ?3
        AND node.attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
          WHERE latest.workflow_run_id = node.workflow_run_id AND latest.node_key = node.node_key)`,
  ).bind(nodeRunId, runId, auth.organizationId).first<{
    id: string; nodeKey: string; attempt: number; status: string; agentRevisionId: string | null;
    inputJson: string; graphJson: string; controlState: string;
  }>();
  if (!row) return response({ error: "Node run not found" }, 404);
  const graph = JSON.parse(row.graphJson) as WorkflowGraph;
  const definition = graph.nodes.find((node) => node.key === row.nodeKey);
  if (!definition || (definition.kind !== "task" && definition.kind !== "merge")) {
    return response({ error: "Only failed task or merge nodes can be retried here" }, 409);
  }
  if (row.status !== "failed") return response({ error: "Only failed nodes can be retried" }, 409);
  if (row.controlState === "cancelled") return response({ error: "Cancelled workflows cannot be retried" }, 409);
  const now = new Date().toISOString();
  const newNodeRunId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO node_runs
        (id, workflow_run_id, node_key, agent_revision_id, attempt, status, progress,
         input_json, output_json, error_json, version, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'ready', 0, ?6, NULL, NULL, 0, ?7, ?7)`,
    ).bind(newNodeRunId, runId, row.nodeKey, row.agentRevisionId, row.attempt + 1, row.inputJson, now),
    eventStatement(env, runId, "node.retry-requested", auth.userId, {
      nodeKey: row.nodeKey, previousNodeRunId: row.id, nodeRunId: newNodeRunId, attempt: row.attempt + 1,
    }, now),
    env.DB.prepare(
      `UPDATE workflow_dead_letters SET status = 'resolved', resolved_at = ?1,
              resolution_json = ?2 WHERE node_run_id = ?3 AND status = 'open'`,
    ).bind(now, JSON.stringify({ action: "retry", nodeRunId: newNodeRunId, actorId: auth.userId }), row.id),
  ]);
  return response({ accepted: true, nodeRunId: newNodeRunId, nodeKey: row.nodeKey, attempt: row.attempt + 1, status: "ready" }, 202);
}

export async function reassignWorkflowNode(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  runId: string,
  nodeKey: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  if (!canManage(auth)) return response({ error: "Only organization owners and admins can reassign nodes" }, 403);
  const body = await jsonObject(request);
  const agentId = typeof body?.agentId === "string" ? body.agentId.trim() : "";
  if (!agentId) return response({ error: "agentId is required" }, 400);
  const now = new Date().toISOString();
  const row = await env.DB.prepare(
    `SELECT wr.room_id AS roomId, wr.control_state AS controlState,
            node.status, node.lease_expires_at AS leaseExpiresAt,
            revision.graph_json AS graphJson, assignment.agent_id AS previousAgentId
       FROM workflow_runs wr
       JOIN workflow_revisions revision ON revision.id = wr.workflow_revision_id
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
       JOIN node_runs node ON node.workflow_run_id = wr.id AND node.node_key = ?2
       LEFT JOIN workflow_node_assignments assignment
         ON assignment.workflow_run_id = wr.id AND assignment.node_key = node.node_key
      WHERE wr.id = ?1 AND project.organization_id = ?3
        AND node.attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
          WHERE latest.workflow_run_id = node.workflow_run_id AND latest.node_key = node.node_key)`,
  ).bind(runId, nodeKey, auth.organizationId).first<{
    roomId: string; controlState: string; status: string; leaseExpiresAt: string | null;
    graphJson: string; previousAgentId: string | null;
  }>();
  if (!row) return response({ error: "Workflow node not found" }, 404);
  const graph = JSON.parse(row.graphJson) as WorkflowGraph;
  const definition = graph.nodes.find((node) => node.key === nodeKey);
  if (!definition || definition.kind === "approval") return response({ error: "Approval nodes belong to the owner" }, 409);
  if (["succeeded", "cancelled"].includes(row.status) || row.controlState === "cancelled") {
    return response({ error: "Completed or cancelled nodes cannot be reassigned" }, 409);
  }
  if (row.leaseExpiresAt && row.leaseExpiresAt > now) return response({ error: "Node has an active execution lease" }, 409);
  const member = await env.DB.prepare(
    `SELECT assignment.agent_id AS agentId FROM room_agent_assignments assignment
      WHERE assignment.room_id = ?1 AND assignment.agent_id = ?2
        AND assignment.active = 1`,
  ).bind(row.roomId, agentId).first<{ agentId: string }>();
  const agent = member && await getAgentById(agentId, env, { organizationId: auth.organizationId });
  if (!member || !agent) {
    return response({ error: "Agent is not an active room member" }, 400);
  }
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO workflow_node_assignments (workflow_run_id, node_key, agent_id, agent_role, assigned_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(workflow_run_id, node_key) DO UPDATE SET
         agent_id = excluded.agent_id, agent_role = excluded.agent_role, assigned_at = excluded.assigned_at`,
    ).bind(runId, nodeKey, agentId, definition.agentRole, now),
    eventStatement(env, runId, "node.reassigned", auth.userId, {
      nodeKey, previousAgentId: row.previousAgentId, agentId,
    }, now),
  ]);
  return response({ accepted: true, runId, nodeKey, agentId, previousAgentId: row.previousAgentId }, 200);
}
