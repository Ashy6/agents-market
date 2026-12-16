import { workflowEventType } from "../workflows/event-type";
import type { Env } from "../api";
import type { WorkflowGraph } from "./software-development";
import { claimNodeRun, heartbeatNodeRun, recordNodeRunOutput } from "./node-runs";

type NodeExecutionRow = {
  id: string;
  nodeKey: string;
  attempt: number;
  status: string;
  version: number;
  inputJson: string;
  roomId: string;
  graphJson: string;
  assignedAgentId: string | null;
  controlState: string;
};

type OutputRow = { nodeKey: string; attempt: number; outputJson: string | null };
type EventRow = { payloadJson: string };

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

function parseJson(value: string | null, fallback: unknown): unknown {
  if (!value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function agentIdentity(subject: string): { agentId: string; roomId: string } | null {
  const match = /^agent:([^:]+):room:(.+)$/.exec(subject);
  return match ? { agentId: match[1], roomId: match[2] } : null;
}

async function loadNodeExecution(
  db: D1Database,
  runId: string,
  nodeRunId: string,
): Promise<NodeExecutionRow | null> {
  return db.prepare(
    `SELECT nr.id, nr.node_key AS nodeKey, nr.attempt, nr.status, nr.version,
            nr.input_json AS inputJson, wr.room_id AS roomId, rev.graph_json AS graphJson,
            assignment.agent_id AS assignedAgentId,
            COALESCE(wr.control_state, 'active') AS controlState
       FROM node_runs nr
       JOIN workflow_runs wr ON wr.id = nr.workflow_run_id
       JOIN workflow_revisions rev ON rev.id = wr.workflow_revision_id
       LEFT JOIN workflow_node_assignments assignment
         ON assignment.workflow_run_id = nr.workflow_run_id AND assignment.node_key = nr.node_key
      WHERE nr.id = ?1 AND nr.workflow_run_id = ?2
        AND nr.attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
          WHERE latest.workflow_run_id = nr.workflow_run_id AND latest.node_key = nr.node_key)`,
  ).bind(nodeRunId, runId).first<NodeExecutionRow>();
}

async function authorizeAgent(
  db: D1Database,
  subject: string,
  roomId: string,
): Promise<{ agentId: string } | null> {
  const identity = agentIdentity(subject);
  if (!identity || identity.roomId !== roomId) return null;
  const assignment = await db.prepare(
    `SELECT agent_id FROM room_agent_assignments
      WHERE room_id = ?1 AND agent_id = ?2 AND active = 1`,
  ).bind(roomId, identity.agentId).first<{ agent_id: string }>();
  return assignment ? { agentId: identity.agentId } : null;
}

async function completionEventType(
  db: D1Database,
  runId: string,
  nodeKey: string,
): Promise<string | null> {
  const events = await db.prepare(
    `SELECT payload_json AS payloadJson FROM workflow_events
      WHERE workflow_run_id = ?1 AND event_type = 'node.ready'
      ORDER BY sequence_no DESC LIMIT 100`,
  ).bind(runId).all<EventRow>();
  for (const event of events.results) {
    const payload = parseJson(event.payloadJson, {}) as Record<string, unknown>;
    if (payload.nodeKey === nodeKey && typeof payload.suffix === "string") {
      return `node.completed:${nodeKey}:${payload.suffix}`;
    }
  }
  return null;
}

async function executionContext(db: D1Database, runId: string, node: NodeExecutionRow) {
  const graph = parseJson(node.graphJson, null) as WorkflowGraph | null;
  const definition = graph?.nodes?.find((item) => item.key === node.nodeKey);
  // Approval and review gates carry decisions, not the underlying deliverable.
  const dependencies = new Set(definition?.dependencies ?? []);
  for (const key of dependencies) {
    const upstream = graph?.nodes.find(n=>n.key===key);
    if (upstream && ["review","approval"].includes(upstream.kind)) {
      for(const source of upstream.dependencies) dependencies.add(source);
    }
  }
  const outputs = await db.prepare(
    `SELECT node_key AS nodeKey, attempt, output_json AS outputJson
       FROM node_runs WHERE workflow_run_id = ?1 AND output_json IS NOT NULL AND status='succeeded'
         AND attempt=(SELECT MAX(n.attempt) FROM node_runs n WHERE n.workflow_run_id=?1 AND n.node_key=node_runs.node_key)
       ORDER BY node_key ASC, attempt DESC`,
  ).bind(runId).all<OutputRow>();
  const latestOutputs = new Map<string, unknown>();
  const versions: Record<string,number> = {};
  for (const output of outputs.results) {
    if (!latestOutputs.has(output.nodeKey)) {
      if(dependencies.has(output.nodeKey)) versions[output.nodeKey]=output.attempt;
      latestOutputs.set(output.nodeKey, parseJson(output.outputJson, null));
    }
  }
  return {
    nodeKey: node.nodeKey,
    attempt: node.attempt,
    agentRole: definition?.agentRole ?? null,
    input: parseJson(node.inputJson, {}),
    inputVersions: versions,
    dependencies: Object.fromEntries([...dependencies].map((key) => [key, latestOutputs.get(key) ?? null])),
    assignedAgentId: node.assignedAgentId,
  };
}

export async function listReadyNodeExecutions(
  env: Env,
  subject: string,
  runId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const run = await env.DB.prepare(
    `SELECT room_id AS roomId, COALESCE(control_state, 'active') AS controlState
       FROM workflow_runs WHERE id = ?1`,
  ).bind(runId).first<{ roomId: string; controlState: string }>();
  if (!run) return response({ error: "Workflow run not found" }, 404);
  if (run.controlState !== "active") return response({ error: "Workflow is paused or cancelled" }, 409);
  const agent = await authorizeAgent(env.DB, subject, run.roomId);
  if (!agent) {
    return response({ error: "Agent is not an active member of this room" }, 403);
  }
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `SELECT nr.id, nr.node_key AS nodeKey, nr.attempt, nr.status, nr.version,
            nr.progress, nr.lease_expires_at AS leaseExpiresAt
       FROM node_runs nr
       JOIN workflow_node_assignments assignment
         ON assignment.workflow_run_id = nr.workflow_run_id AND assignment.node_key = nr.node_key
      WHERE nr.workflow_run_id = ?1
        AND assignment.agent_id = ?3
        AND nr.attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
          WHERE latest.workflow_run_id = nr.workflow_run_id AND latest.node_key = nr.node_key)
        AND (nr.status = 'ready' OR (nr.status = 'running' AND nr.lease_expires_at < ?2))
      ORDER BY nr.created_at ASC`,
  ).bind(runId, now, agent.agentId).all();
  return response({ items: result.results });
}

export async function claimNodeExecution(
  request: Request,
  env: Env,
  subject: string,
  runId: string,
  nodeRunId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const body = await jsonObject(request);
  const expectedVersion = body?.expectedVersion;
  if (!Number.isInteger(expectedVersion) || Number(expectedVersion) < 0) {
    return response({ error: "expectedVersion must be a non-negative integer" }, 400);
  }
  const node = await loadNodeExecution(env.DB, runId, nodeRunId);
  if (!node) return response({ error: "Node run not found" }, 404);
  if (node.controlState !== "active") return response({ error: "Workflow is paused or cancelled" }, 409);
  const agent = await authorizeAgent(env.DB, subject, node.roomId);
  if (!agent) return response({ error: "Agent is not an active member of this room" }, 403);
  if (node.assignedAgentId !== agent.agentId) {
    return response({ error: "Node is assigned to another Agent" }, 403);
  }
  const eventType = await completionEventType(env.DB, runId, node.nodeKey);
  if (!eventType) return response({ error: "Node is not ready for execution" }, 409);
  const claimed = await claimNodeRun(env.DB, {
    nodeRunId,
    expectedVersion: Number(expectedVersion),
    workerId: subject,
  });
  if (!claimed) return response({ error: "Node was already claimed or its version changed" }, 409);
  return response({
    claim: claimed,
    execution: await executionContext(env.DB, runId, node),
    completionEventType: eventType,
    agentId: agent.agentId,
  }, 200);
}

export async function heartbeatNodeExecution(
  request: Request,
  env: Env,
  subject: string,
  runId: string,
  nodeRunId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const body = await jsonObject(request);
  const expectedVersion = body?.expectedVersion;
  if (!Number.isInteger(expectedVersion) || Number(expectedVersion) < 0) {
    return response({ error: "expectedVersion must be a non-negative integer" }, 400);
  }
  const node = await loadNodeExecution(env.DB, runId, nodeRunId);
  if (!node) return response({ error: "Node run not found" }, 404);
  const agent = await authorizeAgent(env.DB, subject, node.roomId);
  if (!agent) {
    return response({ error: "Agent is not an active member of this room" }, 403);
  }
  if (node.assignedAgentId !== agent.agentId) return response({ error: "Node is assigned to another Agent" }, 403);
  const lease = await heartbeatNodeRun(env.DB, {
    nodeRunId,
    expectedVersion: Number(expectedVersion),
    workerId: subject,
  });
  return lease
    ? response({ lease })
    : response({ error: "Lease expired, ownership changed, or version is stale" }, 409);
}

export async function completeNodeExecution(
  request: Request,
  env: Env,
  subject: string,
  runId: string,
  nodeRunId: string,
): Promise<Response> {
  if (!env.DB || !env.PROJECT_WORKFLOW) {
    return response({ error: "D1 and PROJECT_WORKFLOW bindings are required" }, 503);
  }
  const body = await jsonObject(request);
  const expectedVersion = body?.expectedVersion;
  if (!Number.isInteger(expectedVersion) || Number(expectedVersion) < 0 || !("output" in (body ?? {}))) {
    return response({ error: "expectedVersion and output are required" }, 400);
  }
  const serialized = JSON.stringify(body?.output);
  if (serialized.length > 1_000_000) return response({ error: "Node output is too large" }, 413);
  const node = await loadNodeExecution(env.DB, runId, nodeRunId);
  if (!node) return response({ error: "Node run not found" }, 404);
  const agent = await authorizeAgent(env.DB, subject, node.roomId);
  if (!agent) {
    return response({ error: "Agent is not an active member of this room" }, 403);
  }
  if (node.assignedAgentId !== agent.agentId) return response({ error: "Node is assigned to another Agent" }, 403);
  const eventType = await completionEventType(env.DB, runId, node.nodeKey);
  if (!eventType) return response({ error: "Node is not waiting for completion" }, 409);
  if (node.controlState !== "active") return response({error:"Workflow is paused or cancelled"},409);
  const nextVersion = await recordNodeRunOutput(env.DB, {
    nodeRunId,
    expectedVersion: Number(expectedVersion),
    workerId: subject,
    output: body?.output,
  });
  if (nextVersion === null) {
    return response({ error: "Lease expired, ownership changed, or version is stale" }, 409);
  }
  try {
    const workflow = await env.PROJECT_WORKFLOW.get(runId);
    await workflow.sendEvent({
      type: workflowEventType(eventType),
      payload: {
        output: body?.output,
        summary: typeof body?.summary === "string" ? body.summary : undefined,
        artifactIds: Array.isArray(body?.artifactIds)
          ? body.artifactIds.filter((id): id is string => typeof id === "string")
          : undefined,
      },
    });
  } catch {
    return response({ error: "Output was saved but the Workflow event must be retried", retryVersion: nextVersion }, 503);
  }
  return response({ accepted: true, version: nextVersion, eventType }, 202);
}
