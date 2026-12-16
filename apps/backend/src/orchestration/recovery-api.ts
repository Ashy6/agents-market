import { workflowEventType } from "../workflows/event-type";
import type { Env } from "../api";
import type { UserAuthContext } from "../auth";
import { calculateWorkflowProgress, type NodeStatus, type WorkflowGraph, type WorkflowNodeDefinition } from "./software-development";

type RecoveryIssueKind = "failed" | "expired_lease" | "review_failure" | "dead_letter";

type RecoveryNodeRow = {
  id: string;
  nodeKey: string;
  attempt: number;
  status: string;
  version: number;
  errorJson: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  recoveryCount?: number;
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
  if (error.code === "stuck_node_dead_letter") return "dead_letter";
  if (node.status === "blocked" && error.code === "automatic_review_failed") return "review_failure";
  if (node.status === "failed") return "failed";
  if (["running", "reviewing"].includes(node.status) && node.leaseExpiresAt && node.leaseExpiresAt <= now) {
    return "expired_lease";
  }
  return null;
}

export function descendantNodeKeys(graph: WorkflowGraph, nodeKey: string): Set<string> {
  const result = new Set<string>([nodeKey]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of graph.nodes) {
      if (!result.has(node.key) && node.dependencies.some((dependency) => result.has(dependency))) {
        result.add(node.key);
        changed = true;
      }
    }
  }
  return result;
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
            node.lease_expires_at AS leaseExpiresAt, COALESCE(node.recovery_count, 0) AS recoveryCount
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
            node.lease_expires_at AS leaseExpiresAt, COALESCE(node.recovery_count, 0) AS recoveryCount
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
      recoveryCount: node.recoveryCount ?? 0,
    }];
  });
  return response({ items, generatedAt: now });
}

export async function restartWorkflowFromNode(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  runId: string,
): Promise<Response> {
  if (!env.DB || !env.PROJECT_WORKFLOW) return response({ error: "D1 and PROJECT_WORKFLOW bindings are required" }, 503);
  if (!canManage(auth)) return response({ error: "Only organization owners and admins can restart workflows" }, 403);
  const body = await jsonObject(request);
  const nodeKey = typeof body?.nodeKey === "string" ? body.nodeKey.trim() : "";
  if (!nodeKey) return response({ error: "nodeKey is required" }, 400);
  const source = await env.DB.prepare(
    `SELECT wr.status, COALESCE(wr.control_state, 'active') AS controlState,
            wr.workflow_revision_id AS revisionId, wr.room_id AS roomId,
            revision.graph_json AS graphJson
       FROM workflow_runs wr
       JOIN workflow_revisions revision ON revision.id = wr.workflow_revision_id
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
      WHERE wr.id = ?1 AND project.organization_id = ?2`,
  ).bind(runId, auth.organizationId).first<{
    status: string; controlState: string; revisionId: string; roomId: string; graphJson: string;
  }>();
  if (!source) return response({ error: "Workflow run not found" }, 404);
  if (!(["failed", "cancelled", "succeeded"].includes(source.status) || source.controlState === "paused")) {
    return response({ error: "Pause the active workflow before restarting from a node" }, 409);
  }
  const graph = JSON.parse(source.graphJson) as WorkflowGraph;
  if (!graph.nodes.some((node) => node.key === nodeKey)) return response({ error: "Workflow node not found" }, 404);
  const resetKeys = descendantNodeKeys(graph, nodeKey);
  const nodes = await env.DB.prepare(
    `SELECT id, node_key AS nodeKey, status, input_json AS inputJson,
            output_json AS outputJson, agent_revision_id AS agentRevisionId
       FROM node_runs node
      WHERE workflow_run_id = ?1
        AND attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
          WHERE latest.workflow_run_id = node.workflow_run_id AND latest.node_key = node.node_key)`,
  ).bind(runId).all<{
    id: string; nodeKey: string; status: string; inputJson: string; outputJson: string | null; agentRevisionId: string | null;
  }>();
  const previousByKey = new Map(nodes.results.map((node) => [node.nodeKey, node]));
  const unsafe = graph.nodes.filter((node) => !resetKeys.has(node.key) && previousByKey.get(node.key)?.status !== "succeeded");
  if (unsafe.length > 0) {
    return response({ error: `Cannot preserve incomplete nodes: ${unsafe.map((node) => node.name).join(", ")}` }, 409);
  }
  const assignments = await env.DB.prepare(
    `SELECT node_key AS nodeKey, agent_id AS agentId, agent_role AS agentRole
       FROM workflow_node_assignments WHERE workflow_run_id = ?1`,
  ).bind(runId).all<{ nodeKey: string; agentId: string; agentRole: string }>();
  const budget = await env.DB.prepare(
    `SELECT token_limit AS tokenLimit, cost_limit_microusd AS costLimitMicrousd,
            hard_limit AS hardLimit, warning_percent AS warningPercent
       FROM scoped_budgets WHERE scope_type = 'workflow' AND scope_id = ?1`,
  ).bind(runId).first<{ tokenLimit: number; costLimitMicrousd: number; hardLimit: number; warningPercent: number }>();
  if (source.controlState === "paused") {
    try { await (await env.PROJECT_WORKFLOW.get(runId)).terminate(); } catch { /* source state remains auditable */ }
  }
  const newRunId = crypto.randomUUID();
  const now = new Date().toISOString();
  const statuses: Record<string, NodeStatus> = Object.fromEntries(
    graph.nodes.map((node) => [node.key, resetKeys.has(node.key) ? "pending" : "succeeded"]),
  );
  const initialProgress = calculateWorkflowProgress(graph, statuses);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO workflow_runs
        (id, workflow_revision_id, room_id, status, progress, started_by, created_at, updated_at,
         parent_run_id, restarted_from_node_key, guest_confirmed)
       VALUES (?1, ?2, ?3, 'queued', ?4, ?5, ?6, ?6, ?7, ?8, (SELECT guest_confirmed FROM workflow_runs WHERE id=?7))`,
    ).bind(newRunId, source.revisionId, source.roomId, initialProgress, auth.userId, now, runId, nodeKey),
    ...graph.nodes.map((node) => {
      const previous = previousByKey.get(node.key);
      const preserved = !resetKeys.has(node.key);
      return env.DB!.prepare(
        `INSERT INTO node_runs
          (id, workflow_run_id, node_key, agent_revision_id, attempt, status, progress,
           input_json, output_json, error_json, version, created_at, updated_at, completed_at)
         VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7, ?8, NULL, 0, ?9, ?9, ?10)`,
      ).bind(
        crypto.randomUUID(), newRunId, node.key, previous?.agentRevisionId ?? null,
        preserved ? "succeeded" : "pending", preserved ? 100 : 0,
        previous?.inputJson ?? "{}", preserved ? previous?.outputJson ?? null : null,
        now, preserved ? now : null,
      );
    }),
    ...assignments.results.map((assignment) => env.DB!.prepare(
      `INSERT INTO workflow_node_assignments (workflow_run_id, node_key, agent_id, agent_role, assigned_at)
       VALUES (?1, ?2, ?3, ?4, ?5)`,
    ).bind(newRunId, assignment.nodeKey, assignment.agentId, assignment.agentRole, now)),
    ...(budget ? [env.DB.prepare(
      `INSERT INTO scoped_budgets
        (id, scope_type, scope_id, token_limit, cost_limit_microusd, hard_limit,
         warning_percent, updated_by, updated_at)
       VALUES (?1, 'workflow', ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    ).bind(crypto.randomUUID(), newRunId, budget.tokenLimit, budget.costLimitMicrousd, budget.hardLimit, budget.warningPercent, auth.userId, now)] : []),
    eventStatement(env, runId, "workflow.restart-created", auth.userId, { newRunId, nodeKey }, now),
    env.DB.prepare(
      `INSERT INTO workflow_events
        (id, workflow_run_id, sequence_no, event_type, actor_type, actor_id, payload_json, created_at)
       VALUES (?1, ?2, 1, 'workflow.restarted-from-node', 'user', ?3, ?4, ?5)`,
    ).bind(crypto.randomUUID(), newRunId, auth.userId, JSON.stringify({ parentRunId: runId, nodeKey, preservedProgress: initialProgress }), now),
  ]);
  await env.PROJECT_WORKFLOW.create({ id: newRunId, params: { workflowRunId: newRunId } });
  return response({ accepted: true, runId: newRunId, parentRunId: runId, nodeKey, progress: initialProgress }, 202);
}

export type RecoveryMaintenanceSummary = { scanned: number; recovered: number; deadLettered: number };

export async function recoverStuckWorkflowNodes(env: Env): Promise<RecoveryMaintenanceSummary> {
  const summary: RecoveryMaintenanceSummary = { scanned: 0, recovered: 0, deadLettered: 0 };
  if (!env.DB) return summary;
  const now = new Date().toISOString();
  const expired = await env.DB.prepare(
    `SELECT node.id, node.workflow_run_id AS runId, node.node_key AS nodeKey,
            node.status, node.lease_owner AS leaseOwner,
            COALESCE(node.recovery_count, 0) AS recoveryCount
       FROM node_runs node
       JOIN workflow_runs run ON run.id = node.workflow_run_id
      WHERE run.status = 'running' AND COALESCE(run.control_state, 'active') = 'active'
        AND node.status IN ('running', 'reviewing') AND node.lease_expires_at <= ?1
        AND node.attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
          WHERE latest.workflow_run_id = node.workflow_run_id AND latest.node_key = node.node_key)
      ORDER BY node.lease_expires_at ASC LIMIT 50`,
  ).bind(now).all<{ id: string; runId: string; nodeKey: string; status: string; leaseOwner: string | null; recoveryCount: number }>();
  summary.scanned = expired.results.length;
  for (const node of expired.results) {
    const deadLetter = node.recoveryCount >= 2;
    const nextStatus = deadLetter ? (node.status === "reviewing" ? "blocked" : "failed") : (node.status === "reviewing" ? "reviewing" : "ready");
    const error = deadLetter ? JSON.stringify({ code: "stuck_node_dead_letter", message: "Execution lease expired repeatedly and requires owner action" }) : null;
    const updated = await env.DB.prepare(
      `UPDATE node_runs SET status = ?1, lease_owner = NULL, lease_expires_at = NULL,
              recovery_count = recovery_count + 1, error_json = ?2,
              version = version + 1, updated_at = ?3
        WHERE id = ?4 AND lease_expires_at <= ?3 AND status IN ('running', 'reviewing')`,
    ).bind(nextStatus, error, now, node.id).run();
    if (!updated.meta.changes) continue;
    await env.DB.prepare(
      `UPDATE agent_execution_attempts SET status = 'failed', error_code = 'lease_expired',
              error_message = 'Execution lease expired before completion', completed_at = ?1
        WHERE node_run_id = ?2 AND status = 'running'`,
    ).bind(now, node.id).run();
    if (deadLetter) {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO workflow_dead_letters
            (id, workflow_run_id, node_run_id, node_key, reason, payload_json, status, created_at)
           VALUES (?1, ?2, ?3, ?4, 'repeated_lease_expiry', ?5, 'open', ?6)
           ON CONFLICT(node_run_id) DO UPDATE SET payload_json = excluded.payload_json, status = 'open', created_at = excluded.created_at`,
        ).bind(crypto.randomUUID(), node.runId, node.id, node.nodeKey, JSON.stringify({ previousOwner: node.leaseOwner, recoveryCount: node.recoveryCount + 1 }), now),
        env.DB.prepare(
          `INSERT INTO workflow_events
            (id, workflow_run_id, sequence_no, event_type, actor_type, actor_id, payload_json, created_at)
           SELECT ?1, ?2, COALESCE(MAX(sequence_no), 0) + 1, 'node.dead-lettered', 'system',
                  'recovery-sweeper', ?3, ?4 FROM workflow_events WHERE workflow_run_id = ?2`,
        ).bind(crypto.randomUUID(), node.runId, JSON.stringify({ nodeKey: node.nodeKey, nodeRunId: node.id }), now),
      ]);
      summary.deadLettered += 1;
    } else {
      await env.DB.prepare(
        `INSERT INTO workflow_events
          (id, workflow_run_id, sequence_no, event_type, actor_type, actor_id, payload_json, created_at)
         SELECT ?1, ?2, COALESCE(MAX(sequence_no), 0) + 1, 'node.auto-recovered', 'system',
                'recovery-sweeper', ?3, ?4 FROM workflow_events WHERE workflow_run_id = ?2`,
      ).bind(crypto.randomUUID(), node.runId, JSON.stringify({ nodeKey: node.nodeKey, nodeRunId: node.id, recoveryCount: node.recoveryCount + 1 }), now).run();
      summary.recovered += 1;
    }
  }
  return summary;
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
  if (!updated.meta.changes) return response({ error: "Lease changed before it could be released" }, 409);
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
  if (!updated.meta.changes) {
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
      type: workflowEventType(eventType),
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
  await env.DB.prepare(
    `UPDATE workflow_dead_letters SET status = 'resolved', resolved_at = ?1,
            resolution_json = ?2 WHERE node_run_id = ?3 AND status = 'open'`,
  ).bind(new Date().toISOString(), JSON.stringify({ action, actorId: auth.userId }), node.id).run();
  return response({ accepted: true, nodeRunId: node.id, nodeKey: node.nodeKey, action, eventType }, 202);
}
