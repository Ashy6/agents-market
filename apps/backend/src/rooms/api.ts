import { workflowEventType } from "../workflows/event-type";
import { MODEL_LIST } from "../data/list";
import { buildPlan } from "../orchestration/planner";
import { enabled } from "../lib/ai/availability";
import type { Env } from "../api";
import type { UserAuthContext } from "../auth";
import { getAgentById } from "../data/agents";
import { assignAgentsToWorkflow, type AssignableAgent } from "../orchestration/assignments";
import {
  validateWorkflowGraph,
  type WorkflowGraph,
} from "../orchestration/software-development";
import type { RoomAgentMember } from "./turn-router";
import { getRoomAccess } from "./access";
import { consumePublicMessageRateLimit } from "../security/public-rate-limit";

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

export async function createProject(request: Request, env: Env, auth: UserAuthContext): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const body = await jsonObject(request);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) return response({ error: "Project name is required" }, 400);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO projects
      (id, organization_id, name, status, created_by, created_at, updated_at)
     VALUES (?1, ?2, ?3, 'active', ?4, ?5, ?5)`,
  ).bind(id, auth.organizationId, name, auth.userId, now).run();
  return response({ id, name, status: "active" }, 201);
}

export async function listProjects(env: Env, auth: UserAuthContext): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const result = await env.DB.prepare(
    `SELECT id, name, status, created_at AS createdAt, updated_at AS updatedAt
       FROM projects WHERE organization_id = ?1 ORDER BY updated_at DESC`,
  ).bind(auth.organizationId).all();
  return response({ items: result.results });
}

export async function listProjectRooms(env: Env, auth: UserAuthContext, projectId: string): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const result = await env.DB.prepare(
    `SELECT r.id, r.name, r.created_at AS createdAt, r.updated_at AS updatedAt
       FROM project_rooms r
       JOIN projects p ON p.id = r.project_id
      WHERE r.project_id = ?1 AND p.organization_id = ?2
      ORDER BY r.updated_at DESC`,
  ).bind(projectId, auth.organizationId).all();
  return response({ items: result.results });
}

export async function listRoomMessages(
  env: Env,
  auth: UserAuthContext,
  roomId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const access = await getRoomAccess(env.DB, roomId, auth.userId);
  if (!access || access.organizationId !== auth.organizationId) {
    return response({ error: "Room not found" }, 404);
  }
  const result = await env.DB.prepare(
    `SELECT id, sender_type AS senderType, sender_id AS senderId, content_json AS contentJson,
            reply_to_id AS replyToId, created_at AS createdAt, sequence_no AS sequenceNo
       FROM chat_messages WHERE room_id = ?1 ORDER BY sequence_no DESC LIMIT 100`,
  ).bind(roomId).all<{
    id: string;
    senderType: string;
    senderId: string;
    contentJson: string;
    replyToId: string | null;
    createdAt: string;
  }>();
  const items = [...result.results].reverse().map(({ contentJson, ...row }) => {
    let text = "";
    try {
      const content = JSON.parse(contentJson) as Record<string, unknown>;
      text = typeof content.text === "string" ? content.text : "";
    } catch { /* keep empty text for malformed legacy rows */ }
    return { ...row, text };
  });
  return response({ items });
}

export async function submitRoomMessage(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  roomId: string,
): Promise<Response> {
  if (!env.DB || !env.ProjectRoomAgent) {
    return response({ error: "D1 and ProjectRoomAgent bindings are required" }, 503);
  }
  const access = await getRoomAccess(env.DB, roomId, auth.userId);
  if (!access || access.organizationId !== auth.organizationId) {
    return response({ error: "Room not found" }, 404);
  }
  if (access.role === "viewer") {
    return response({ error: "Viewer role cannot send room messages" }, 403);
  }
  const body = await jsonObject(request);
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  const mentions = Array.isArray(body?.mentions)
    ? [...new Set(body.mentions.filter((mention): mention is string => typeof mention === "string" && mention.length > 0))]
    : [];
  const requestedMessageId = typeof body?.messageId === "string" ? body.messageId.trim() : "";
  if (!text) return response({ error: "Message text is required" }, 400);
  if (text.length > 20_000) return response({ error: "Message text is too long" }, 413);
  if (mentions.length === 0) return response({ error: "At least one mention is required" }, 400);
  if (requestedMessageId.length > 128) return response({ error: "messageId is too long" }, 400);
  const duplicate = requestedMessageId
    ? await env.DB.prepare(
      `SELECT 1 AS found FROM chat_messages WHERE room_id = ?1 AND idempotency_key = ?2`,
    ).bind(roomId, requestedMessageId).first<{ found: number }>()
    : null;
  if (!duplicate) {
    const rateLimit = await consumePublicMessageRateLimit(request, env);
    if (!rateLimit.allowed) {
      return Response.json({
        error: rateLimit.window === "minute"
          ? "消息发送过于频繁，请稍后重试"
          : "今日公开模式消息额度已用完",
        code: "public_rate_limit_exceeded",
        limit: rateLimit.limit,
        window: rateLimit.window,
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      }, {
        status: 429,
        headers: { "Retry-After": String(rateLimit.retryAfterSeconds) },
      });
    }
  }
  try {
    const result = await env.ProjectRoomAgent.getByName(roomId).submitUserMessage({
      type: "user-message",
      messageId: requestedMessageId || crypto.randomUUID(),
      text,
      mentions,
    }, auth.userId);
    let persistedMessage = {
      id: result.messageId,
      senderType: "user",
      senderId: result.senderId,
      text: result.text,
      replyToId: null as string | null,
      createdAt: result.createdAt,
    };
    if (!result.accepted) {
      const existing = await env.DB.prepare(
        `SELECT id, sender_id AS senderId, content_json AS contentJson,
                reply_to_id AS replyToId, created_at AS createdAt
           FROM chat_messages WHERE room_id = ?1 AND idempotency_key = ?2`,
      ).bind(roomId, result.messageId).first<{
        id: string; senderId: string; contentJson: string; replyToId: string | null; createdAt: string;
      }>();
      if (existing) {
        let existingText = "";
        try {
          const content = JSON.parse(existing.contentJson) as Record<string, unknown>;
          existingText = typeof content.text === "string" ? content.text : "";
        } catch { /* keep empty text for malformed legacy rows */ }
        persistedMessage = {
          id: existing.id,
          senderType: "user",
          senderId: existing.senderId,
          text: existingText,
          replyToId: existing.replyToId,
          createdAt: existing.createdAt,
        };
      }
    }
    return response({
      ...result,
      message: persistedMessage,
    }, result.accepted ? 201 : 200);
  } catch (error) {
    return response({ error: error instanceof Error ? error.message : "Unable to route room message" }, 400);
  }
}

export async function listProjectRoomMembers(
  env: Env,
  auth: UserAuthContext,
  roomId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const access = await getRoomAccess(env.DB, roomId, auth.userId);
  if (!access || access.organizationId !== auth.organizationId) {
    return response({ error: "Room not found" }, 404);
  }
  const result = await env.DB.prepare(
    `SELECT agent_id AS agentId, workflow_order AS workflowOrder
       FROM room_agent_assignments
      WHERE room_id = ?1 AND active = 1
      ORDER BY workflow_order ASC, joined_at ASC`,
  ).bind(roomId).all<{ agentId: string; workflowOrder: number }>();
  return response({ items: result.results });
}

export async function listRoomWorkflowRuns(
  env: Env,
  auth: UserAuthContext,
  roomId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const access = await getRoomAccess(env.DB, roomId, auth.userId);
  if (!access || access.organizationId !== auth.organizationId) {
    return response({ error: "Room not found" }, 404);
  }
  const result = await env.DB.prepare(
    `SELECT wr.id, definition.name, wr.status,
            COALESCE(wr.control_state, 'active') AS controlState,
            wr.progress, wr.parent_run_id AS parentRunId,
            wr.restarted_from_node_key AS restartedFromNodeKey,
            wr.created_at AS createdAt, wr.updated_at AS updatedAt
       FROM workflow_runs wr
       JOIN workflow_revisions revision ON revision.id = wr.workflow_revision_id
       JOIN workflow_definitions definition ON definition.id = revision.workflow_id
      WHERE wr.room_id = ?1
      ORDER BY wr.created_at DESC
      LIMIT 50`,
  ).bind(roomId).all();
  return response({ items: result.results });
}

export async function createProjectRoom(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  projectId: string,
): Promise<Response> {
  if (!env.DB || !env.ProjectRoomAgent) return response({ error: "D1 and ProjectRoomAgent bindings are required" }, 503);
  const project = await env.DB.prepare(
    `SELECT id FROM projects WHERE id = ?1 AND organization_id = ?2 AND status = 'active'`,
  ).bind(projectId, auth.organizationId).first<{ id: string }>();
  if (!project) return response({ error: "Project not found" }, 404);

  const body = await jsonObject(request);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const rawAgentIds = Array.isArray(body?.agentIds) ? body.agentIds : [];
  const agentIds = [...new Set(rawAgentIds.filter((id): id is string => typeof id === "string" && id.length > 0))];
  if (!name) return response({ error: "Room name is required" }, 400);
  if (agentIds.length === 0) return response({ error: "At least one agentId is required" }, 400);

  for (const agentId of agentIds) {
    if (!await getAgentById(agentId, env, { organizationId: auth.organizationId })) {
      return response({ error: `Agent not found: ${agentId}` }, 400);
    }
  }

  const roomId = crypto.randomUUID();
  const now = new Date().toISOString();
  const members: RoomAgentMember[] = agentIds.map((agentId, index) => ({
    agentId,
    workflowOrder: index,
    active: true,
  }));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO project_rooms
        (id, project_id, name, coordinator_agent_id, created_by, created_at, updated_at)
       VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?5)`,
    ).bind(roomId, projectId, name, auth.userId, now),
    ...members.map((member) => env.DB!.prepare(
      `INSERT INTO room_agent_assignments
        (room_id, agent_id, workflow_order, active, joined_at)
       VALUES (?1, ?2, ?3, 1, ?4)`,
    ).bind(roomId, member.agentId, member.workflowOrder, now)),
  ]);
  await env.ProjectRoomAgent.getByName(roomId).configureMembers(members);
  return response({
    id: roomId,
    projectId,
    name,
    members,
    socketPath: `/agent-rooms/ProjectRoomAgent/${roomId}`,
  }, 201);
}

export async function updateProjectRoomMembers(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  roomId: string,
): Promise<Response> {
  if (!env.DB || !env.ProjectRoomAgent) {
    return response({ error: "D1 and ProjectRoomAgent bindings are required" }, 503);
  }
  const access = await getRoomAccess(env.DB, roomId, auth.userId);
  if (!access || access.organizationId !== auth.organizationId) return response({ error: "Room not found" }, 404);
  if (access.role !== "owner" && access.role !== "admin") {
    return response({ error: "Only room owners or admins can update members" }, 403);
  }
  const body = await jsonObject(request);
  const rawAgentIds = Array.isArray(body?.agentIds) ? body.agentIds : [];
  const agentIds = [...new Set(rawAgentIds.filter((id): id is string => typeof id === "string" && id.length > 0))];
  if (agentIds.length === 0) return response({ error: "At least one agentId is required" }, 400);
  for (const agentId of agentIds) {
    if (!await getAgentById(agentId, env, { organizationId: auth.organizationId })) {
      return response({ error: `Agent not found: ${agentId}` }, 400);
    }
  }
  const now = new Date().toISOString();
  const members: RoomAgentMember[] = agentIds.map((agentId, workflowOrder) => ({ agentId, workflowOrder, active: true }));
  await env.DB.batch([
    env.DB.prepare(`UPDATE room_agent_assignments SET active = 0 WHERE room_id = ?1`).bind(roomId),
    ...members.map((member) => env.DB!.prepare(
      `INSERT INTO room_agent_assignments (room_id, agent_id, workflow_order, active, joined_at)
       VALUES (?1, ?2, ?3, 1, ?4)
       ON CONFLICT(room_id, agent_id) DO UPDATE SET workflow_order = excluded.workflow_order, active = 1`,
    ).bind(roomId, member.agentId, member.workflowOrder, now)),
    env.DB.prepare(`UPDATE project_rooms SET updated_at = ?1 WHERE id = ?2`).bind(now, roomId),
  ]);
  await env.ProjectRoomAgent.getByName(roomId).configureMembers(members);
  return response({ roomId, members });
}

export async function createWorkflowRun(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  roomId: string,
): Promise<Response> {
  if (!env.DB || !env.PROJECT_WORKFLOW) return response({ error: "D1 and PROJECT_WORKFLOW bindings are required" }, 503);
  const access = await getRoomAccess(env.DB, roomId, auth.userId);
  if (!access || access.organizationId !== auth.organizationId) return response({ error: "Room not found" }, 404);
  if (access.role === "viewer") return response({ error: "Viewer role cannot start workflows" }, 403);

  const room = await env.DB.prepare(
    `SELECT r.project_id AS projectId FROM project_rooms r WHERE r.id = ?1`,
  ).bind(roomId).first<{ projectId: string }>();
  if (!room) return response({ error: "Room not found" }, 404);

  const body = await jsonObject(request);
  const requirement = typeof body?.requirement === "string" ? body.requirement.trim() : "";
  if (!requirement) return response({ error: "Project requirement is required" }, 400);
  if (requirement.length > 20_000) return response({ error: "Project requirement is too long" }, 413);
  let workflow: WorkflowGraph = buildPlan("软件开发", "software");
  let publishedRevisionId: string | null = null;
  const requestedRevisionId = typeof body?.workflowRevisionId === "string" ? body.workflowRevisionId.trim() : "";
  if (requestedRevisionId) {
    const revision = await env.DB.prepare(
      `SELECT revision.id, revision.graph_json AS graphJson
         FROM workflow_revisions revision
         JOIN workflow_definitions definition ON definition.id = revision.workflow_id
        WHERE revision.id = ?1 AND definition.project_id = ?2
          AND definition.current_revision_id = revision.id`,
    ).bind(requestedRevisionId, room.projectId).first<{ id: string; graphJson: string }>();
    if (!revision) return response({ error: "Published Workflow revision not found in this project" }, 404);
    try {
      workflow = JSON.parse(revision.graphJson) as WorkflowGraph;
      validateWorkflowGraph(workflow);
      publishedRevisionId = revision.id;
    } catch (error) {
      return response({ error: error instanceof Error ? error.message : "Invalid published workflow graph" }, 400);
    }
  } else if (body?.workflow !== undefined) {
    try {
      const candidate = body.workflow as WorkflowGraph;
      validateWorkflowGraph(candidate);
      workflow = {
        id: candidate.id,
        name: candidate.name.trim(),
        version: candidate.version,
        nodes: candidate.nodes.map((node) => ({
          key: node.key,
          name: node.name.trim(),
          kind: node.kind,
          agentRole: node.agentRole.trim(),
          dependencies: [...node.dependencies],
          rollbackTargets: [...node.rollbackTargets],
          ...(node.parallelGroup ? { parallelGroup: node.parallelGroup.trim() } : {}),
          weight: node.weight,
          ...(node.maxReviewRounds ? { maxReviewRounds: node.maxReviewRounds } : {}),
          ...(node.optional ? { optional: true } : {}),
          ...(node.tokenBudget ? { tokenBudget: node.tokenBudget } : {}),
          ...(node.costBudgetUsd ? { costBudgetUsd: node.costBudgetUsd } : {}),
          ...(node.position ? { position: { ...node.position } } : {}),
          ...(node.condition ? { condition: { ...node.condition } } : {}),
        })),
      };
    } catch (error) {
      return response({ error: error instanceof Error ? error.message : "Invalid workflow graph" }, 400);
    }
  }
  const tokenBudget = body?.tokenBudget;
  const costBudgetUsd = body?.costBudgetUsd;
  const hardBudgetLimit = body?.hardBudgetLimit ?? true;
  const budgetWarningPercent = body?.budgetWarningPercent ?? 80;
  const hasBudget = tokenBudget !== undefined || costBudgetUsd !== undefined;
  if (hasBudget && (!Number.isInteger(tokenBudget) || Number(tokenBudget) < 1 || Number(tokenBudget) > 1_000_000_000)) {
    return response({ error: "tokenBudget must be an integer from 1 to 1,000,000,000" }, 400);
  }
  if (hasBudget && (typeof costBudgetUsd !== "number" || !Number.isFinite(costBudgetUsd) || costBudgetUsd <= 0)) {
    return response({ error: "costBudgetUsd must be greater than 0" }, 400);
  }
  if (hasBudget && typeof hardBudgetLimit !== "boolean") {
    return response({ error: "hardBudgetLimit must be boolean" }, 400);
  }
  if (hasBudget && (!Number.isInteger(budgetWarningPercent) || Number(budgetWarningPercent) < 1 || Number(budgetWarningPercent) > 100)) {
    return response({ error: "budgetWarningPercent must be an integer from 1 to 100" }, 400);
  }

  if (env.AUTO_AGENT_EXECUTION === "enabled") {
    if ((env.AUTH_MODE !== "oidc" && env.AUTH_MODE !== "guest") || access.role !== "owner") return response({error:"自动执行需要已认证的甲方"},403);
    if (!hasBudget || !hardBudgetLimit || !publishedRevisionId) return response({error:"请先发布流程并确认硬预算"},400);
    const standard = buildPlan("软件开发","software");
    if (workflow.id !== standard.id || workflow.nodes.length !== standard.nodes.length || standard.nodes.some(expected => {
      const n = workflow.nodes.find(item => item.key === expected.key);
      return !n || n.kind !== expected.kind || n.agentRole !== expected.agentRole || n.condition || n.optional ||
        n.parallelGroup !== expected.parallelGroup ||
        JSON.stringify(n.dependencies.slice().sort()) !== JSON.stringify(expected.dependencies.slice().sort()) ||
        JSON.stringify(n.rollbackTargets.slice().sort()) !== JSON.stringify(expected.rollbackTargets.slice().sort());
    })) return response({error:"生产执行必须保留标准研发流程的角色、审批及三路审查"},409);
  }

  const memberRows = await env.DB.prepare(
    `SELECT agent_id AS agentId, workflow_order AS workflowOrder
       FROM room_agent_assignments WHERE room_id = ?1 AND active = 1
       ORDER BY workflow_order ASC, agent_id ASC`,
  ).bind(roomId).all<{ agentId: string; workflowOrder: number }>();
  const resolvedMembers = await Promise.all(memberRows.results.map(async (member) => {
    const agent = await getAgentById(member.agentId, env, { organizationId: auth.organizationId });
    return agent && enabled(env,agent.modelId) ? { ...agent, workflowOrder: member.workflowOrder } : null;
  }));
  const assignableAgents = resolvedMembers.filter((agent): agent is AssignableAgent => agent !== null);
  if (assignableAgents.length === 0) return response({ error: "Room has no active executable Agents" }, 409);
  let assignments: ReturnType<typeof assignAgentsToWorkflow>;
  try { assignments = assignAgentsToWorkflow(workflow, assignableAgents); }
  catch (error) { return response({error:error instanceof Error?error.message:"无法分配角色"},409); }

  if (env.AUTO_AGENT_EXECUTION === "enabled") {
    const providers = env.AUTO_AGENT_ALLOWED_PROVIDERS?.split(",").map(p=>p.trim()) ?? [];
    if (assignments.some(a => !providers.includes(MODEL_LIST.find(m=>m.modelId===assignableAgents.find(agent=>agent.id===a.agentId)?.modelId)?.provider ?? "-")))
      return response({error:"团队包含未授权的模型供应商"},409);
  }
  const definitionId = publishedRevisionId ? null : crypto.randomUUID();
  const revisionId = publishedRevisionId ?? crypto.randomUUID();
  const runId = crypto.randomUUID();
  const now = new Date().toISOString();
  const nodeStatements = workflow.nodes.map((node) => env.DB!.prepare(
    `INSERT INTO node_runs
      (id, workflow_run_id, node_key, agent_revision_id, attempt, status, progress,
       input_json, output_json, error_json, version, created_at, updated_at)
     VALUES (?1, ?2, ?3, (SELECT current_revision_id FROM agents WHERE id=?6), 1, 'pending', 0, ?4, NULL, NULL, 0, ?5, ?5)`,
  ).bind(
    crypto.randomUUID(),
    runId,
    node.key,
    JSON.stringify({ requirement, task: node.name }),
    now,
    assignments.find(a=>a.nodeKey===node.key)?.agentId ?? null,
  ));

  await env.DB.batch([
    ...(!publishedRevisionId ? [env.DB.prepare(
      `INSERT INTO workflow_definitions
        (id, project_id, name, current_revision_id, created_by, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
    ).bind(definitionId, room.projectId, workflow.name, revisionId, auth.userId, now),
    env.DB.prepare(
      `INSERT INTO workflow_revisions
        (id, workflow_id, revision_no, graph_json, created_by, created_at)
       VALUES (?1, ?2, 1, ?3, ?4, ?5)`,
    ).bind(revisionId, definitionId, JSON.stringify(workflow), auth.userId, now)] : []),
    env.DB.prepare(
      `INSERT INTO workflow_runs
        (id, workflow_revision_id, room_id, status, progress, started_by, created_at, updated_at, guest_confirmed)
       VALUES (?1, ?2, ?3, 'queued', 0, ?4, ?5, ?5, ?6)`,
    ).bind(runId, revisionId, roomId, auth.userId, now, env.AUTH_MODE==="guest"?1:0),
    ...assignments.map((assignment) => env.DB!.prepare(
      `INSERT INTO workflow_node_assignments
        (workflow_run_id, node_key, agent_id, agent_role, assigned_at)
       VALUES (?1, ?2, ?3, ?4, ?5)`,
    ).bind(runId, assignment.nodeKey, assignment.agentId, assignment.agentRole, now)),
    ...nodeStatements,
    ...(hasBudget ? [env.DB.prepare(
      `INSERT INTO scoped_budgets
        (id, scope_type, scope_id, token_limit, cost_limit_microusd, hard_limit,
         warning_percent, updated_by, updated_at)
       VALUES (?1, 'workflow', ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    ).bind(
      crypto.randomUUID(), runId, tokenBudget, Math.round(Number(costBudgetUsd) * 1_000_000),
      hardBudgetLimit ? 1 : 0, budgetWarningPercent, auth.userId, now,
    )] : []),
  ]);
  await env.PROJECT_WORKFLOW.create({ id: runId, params: { workflowRunId: runId } });
  return response({
    id: runId,
    roomId,
    status: "queued",
    assignments,
    workflow,
    workflowRevisionId: revisionId,
    budget: hasBudget ? { tokenLimit: tokenBudget, costLimitUsd: costBudgetUsd, hardLimit: hardBudgetLimit, warningPercent: budgetWarningPercent } : null,
  }, 202);
}

export async function issueAgentExecutionToken(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  roomId: string,
  agentId: string,
): Promise<Response> {
  if (!env.DB || !env.ProjectRoomAgent) {
    return response({ error: "D1 and ProjectRoomAgent bindings are required" }, 503);
  }
  const access = await getRoomAccess(env.DB, roomId, auth.userId);
  if (!access || access.organizationId !== auth.organizationId) {
    return response({ error: "Room not found" }, 404);
  }
  if (access.role !== "owner" && access.role !== "admin") {
    return response({ error: "Only room owners or admins can issue Agent execution tokens" }, 403);
  }
  const body = await jsonObject(request);
  const workflowRunId = typeof body?.workflowRunId === "string" ? body.workflowRunId.trim() : "";
  if (!workflowRunId) return response({ error: "workflowRunId is required" }, 400);
  const run = await env.DB.prepare(
    `SELECT id FROM workflow_runs WHERE id = ?1 AND room_id = ?2 AND status IN ('queued', 'running', 'waiting_approval')`,
  ).bind(workflowRunId, roomId).first<{ id: string }>();
  if (!run) return response({ error: "Active Workflow run not found in this room" }, 404);
  try {
    const token = await env.ProjectRoomAgent.getByName(roomId)
      .issueWorkflowEventToken(workflowRunId, agentId);
    return response({ token, tokenType: "Bearer", expiresInSeconds: 120, workflowRunId, agentId }, 201);
  } catch (error) {
    return response({ error: error instanceof Error ? error.message : "Unable to issue Agent execution token" }, 400);
  }
}

export async function sendWorkflowEvent(
  request: Request,
  env: Env,
  actor: { kind: "user"; auth: UserAuthContext } | { kind: "internal"; subject: string },
  runId: string,
): Promise<Response> {
  if (!env.DB || !env.PROJECT_WORKFLOW) return response({ error: "D1 and PROJECT_WORKFLOW bindings are required" }, 503);
  const run = await env.DB.prepare(
    `SELECT wr.id, wr.room_id AS roomId, p.organization_id AS organizationId
       FROM workflow_runs wr
       JOIN project_rooms r ON r.id = wr.room_id
       JOIN projects p ON p.id = r.project_id
      WHERE wr.id = ?1`,
  ).bind(runId).first<{ id: string; roomId: string; organizationId: string }>();
  if (!run || (actor.kind === "user" && run.organizationId !== actor.auth.organizationId)) {
    return response({ error: "Workflow run not found" }, 404);
  }
  const body = await jsonObject(request);
  const type = typeof body?.type === "string" ? body.type.trim() : "";
  if (!type || !body || !("payload" in body)) return response({ error: "type and payload are required" }, 400);
  let releaseDecision: D1PreparedStatement | undefined;
  let typeForDispatch = type;
  let payload = body.payload;
  if (actor.kind === "user") {
    const access = await getRoomAccess(env.DB, run.roomId, actor.auth.userId);
    if (access?.role !== "owner" || (env.AUTH_MODE !== "oidc" && env.AUTH_MODE !== "guest")) return response({error:"仅已认证的甲方可以审批"},403);
    const isOwnerDecision = type.startsWith("approval.decision:") || type.startsWith("review.owner-decision:");
    if (!isOwnerDecision) return response({ error: "Users cannot submit Agent execution events" }, 403);
    const decision = payload && typeof payload === "object"
      ? (payload as Record<string, unknown>).decision
      : undefined;
    if (decision !== "approved" && decision !== "rejected") {
      return response({ error: "User decision must be approved or rejected" }, 400);
    }
    const details = payload as Record<string,unknown>;
    const target = details.rollbackTarget;
    if (target !== undefined) {
      const limits=await env.DB.prepare("SELECT cycles FROM workflow_guard WHERE id=?1").bind(runId).first<{cycles:number}>();
      if (!limits || limits.cycles>=3) return response({error:"已达到 3 次跨阶段返工上限，请验收、取消或暂停后另建运行"},409);
    }
    if (target !== undefined && (type !== "approval.decision:owner_acceptance" || decision !== "rejected" ||
        !["prd","technical_design","frontend","backend","ui","integration","testing"].includes(String(target)) || typeof target !== "string"))
      return response({error:"不支持的返工目标"},400);
    const reason = typeof details.reason === "string" ? details.reason.trim() : "";
    if (((decision === "rejected" || type.startsWith("review.owner-decision:")) && !reason) || reason.length > 1000) return response({error:"请提供有效审批意见"},400);
    const key = type.split(":")[1];
    if (!/^(approval\.decision|review\.owner-decision):[a-zA-Z][\w-]{0,63}$/.test(type) ||
        typeof details.nodeRunId !== "string" || typeof details.version !== "number" || !Number.isSafeInteger(details.version))
      return response({error:"需要当前审批版本"},400);
    const claim = "decision:"+crypto.randomUUID();
    const gate = await env.DB.prepare(`UPDATE node_runs SET lease_owner = ?1
      WHERE workflow_run_id=?2 AND node_key=?3 AND id=?4 AND version=?5 AND status='blocked' AND lease_owner IS NULL
        AND attempt=(SELECT MAX(attempt) FROM node_runs WHERE workflow_run_id=?2 AND node_key=?3)
        AND EXISTS (SELECT 1 FROM workflow_runs w JOIN workflow_revisions r ON r.id=w.workflow_revision_id,
          json_each(r.graph_json,'$.nodes') n WHERE w.id=?2 AND w.status='running' AND COALESCE(w.control_state,'active')='active'
          AND json_extract(n.value,'$.key')=?3 AND json_extract(n.value,'$.kind')=?6)
        AND error_json IS NULL AND (?6='approval' OR EXISTS(SELECT 1 FROM workflow_events WHERE workflow_run_id=?2
          AND event_type='review.max_rounds_reached' AND json_extract(payload_json,'$.nodeKey')=?3))`)
      .bind(claim,runId,key,details.nodeRunId,details.version,type.startsWith("approval.")?"approval":"review").run();
    if (!gate.meta.changes) return response({error:"审批已处理、已暂停或版本过期"},409);
    releaseDecision = env.DB.prepare("UPDATE node_runs SET lease_owner=NULL WHERE id=?1 AND lease_owner=?2 AND version=?3")
      .bind(details.nodeRunId,claim,details.version);
    typeForDispatch += ":" + details.version;
    payload = {
      nodeKey:key, nodeRunId:details.nodeRunId, version:details.version, rollbackTarget:target,
      decision,
      actorId: actor.auth.userId,
      reason: typeof (body.payload as Record<string, unknown>).reason === "string"
        ? (body.payload as Record<string, unknown>).reason
        : undefined,
    };
  } else {
    if (type.startsWith("node.completed:")) {
      return response({ error: "Node completion must use the lease-protected execution endpoint" }, 403);
    }
    const reviewMatch = /^review\.result:([^:]+):(\d+)$/.exec(type);
    if (!reviewMatch) {
      return response({ error: "Unsupported internal Workflow event" }, 403);
    }
    const identity = /^agent:([^:]+):room:(.+)$/.exec(actor.subject);
    if (!identity) return response({ error: "Internal subject is not a room Agent" }, 403);
    const assignment = await env.DB.prepare(
      `SELECT assignment.agent_id AS agentId, wr.room_id AS roomId, nr.status
         FROM workflow_node_assignments assignment
         JOIN workflow_runs wr ON wr.id = assignment.workflow_run_id
         JOIN node_runs nr ON nr.workflow_run_id = assignment.workflow_run_id
          AND nr.node_key = assignment.node_key
         JOIN room_agent_assignments room_agent ON room_agent.room_id = wr.room_id
          AND room_agent.agent_id = assignment.agent_id AND room_agent.active = 1
        WHERE assignment.workflow_run_id = ?1 AND assignment.node_key = ?2
          AND nr.attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
            WHERE latest.workflow_run_id = nr.workflow_run_id AND latest.node_key = nr.node_key)`,
    ).bind(runId, reviewMatch[1]).first<{ agentId: string; roomId: string; status: string }>();
    if (!assignment || assignment.agentId !== identity[1] || assignment.roomId !== identity[2]) {
      return response({ error: "Review is assigned to another Agent" }, 403);
    }
    const current = await env.DB.prepare(`SELECT json_extract(payload_json,'$.round') AS round FROM workflow_events
      WHERE workflow_run_id=?1 AND event_type IN ('review.requested','review.retry-requested')
        AND json_extract(payload_json,'$.nodeKey')=?2 ORDER BY sequence_no DESC LIMIT 1`)
      .bind(runId,reviewMatch[1]).first<{round:number}>();
    if (current?.round !== Number(reviewMatch[2])) return response({error:"审查轮次已过期"},409);
    if (assignment.status !== "reviewing") return response({ error: "Review node is not awaiting a result" }, 409);
    const decision = payload && typeof payload === "object"
      ? (payload as Record<string, unknown>).decision
      : undefined;
    if (decision !== "approved" && decision !== "rejected" && decision !== "needs_changes") {
      return response({ error: "Review decision must be approved, rejected, or needs_changes" }, 400);
    }
    payload = {
      decision,
      actorId: actor.subject,
      reason: typeof (body.payload as Record<string, unknown>).reason === "string"
        ? (body.payload as Record<string, unknown>).reason
        : undefined,
      findings: Array.isArray((body.payload as Record<string, unknown>).findings)
        ? ((body.payload as Record<string, unknown>).findings as unknown[])
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.slice(0, 1000))
            .slice(0, 20)
        : [],
    };
  }
  try {
    const instance = await env.PROJECT_WORKFLOW.get(runId);
    await instance.sendEvent({ type: workflowEventType(typeForDispatch), payload });
  } catch {
    await releaseDecision?.run();
    return response({error:"审批事件发送未确认，请刷新状态"},503);
  }
  return response({ accepted: true }, 202);
}

export async function retryAutomaticReview(
  env: Env,
  auth: UserAuthContext,
  runId: string,
  nodeRunId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  if (auth.organizationRole !== "owner" && auth.organizationRole !== "admin") {
    return response({ error: "Only organization owners and admins can retry reviews" }, 403);
  }
  const node = await env.DB.prepare(
    `SELECT nr.id, nr.node_key AS nodeKey, nr.status, nr.error_json AS errorJson
       FROM node_runs nr
       JOIN workflow_runs wr ON wr.id = nr.workflow_run_id
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
      WHERE nr.id = ?1 AND nr.workflow_run_id = ?2 AND project.organization_id = ?3
        AND nr.attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
          WHERE latest.workflow_run_id = nr.workflow_run_id AND latest.node_key = nr.node_key)`,
  ).bind(nodeRunId, runId, auth.organizationId).first<{ id: string; nodeKey: string; status: string; errorJson: string | null }>();
  if (!node) return response({ error: "Review node not found" }, 404);
  let errorCode = "";
  let round = 0;
  try {
    const parsed = node.errorJson ? JSON.parse(node.errorJson) as { code?: string; round?: number } : {};
    errorCode = parsed.code ?? "";
    round = Number.isInteger(parsed.round) ? Number(parsed.round) : 0;
  } catch { /* invalid error is not retryable */ }
  if (node.status !== "blocked" || !["automatic_review_failed", "stuck_node_dead_letter"].includes(errorCode)) {
    return response({ error: "Only automatically failed review nodes can be retried" }, 409);
  }
  if (round < 1) {
    const latestRequest = await env.DB.prepare(
      `SELECT CAST(json_extract(payload_json, '$.round') AS INTEGER) AS round
         FROM workflow_events
        WHERE workflow_run_id = ?1 AND event_type IN ('review.requested', 'review.retry-requested')
          AND json_extract(payload_json, '$.nodeKey') = ?2
        ORDER BY sequence_no DESC LIMIT 1`,
    ).bind(runId, node.nodeKey).first<{ round: number | null }>();
    round = Number(latestRequest?.round ?? 0);
  }
  if (round < 1) return response({ error: "Review round context is missing" }, 409);
  const now = new Date().toISOString();
  const updated = await env.DB.prepare(
    `UPDATE node_runs SET status = 'reviewing', error_json = NULL,
            lease_owner = NULL, lease_expires_at = NULL, version = version + 1, updated_at = ?1
      WHERE id = ?2 AND status = 'blocked'`,
  ).bind(now, nodeRunId).run();
  if (!updated.meta.changes) return response({ error: "Review node changed; refresh and try again" }, 409);
  await env.DB.prepare(
    `INSERT INTO workflow_events
      (id, workflow_run_id, sequence_no, event_type, actor_type, actor_id, payload_json, created_at)
     SELECT ?1, ?2, COALESCE(MAX(sequence_no), 0) + 1, 'review.retry-requested',
            'user', ?3, ?4, ?5 FROM workflow_events WHERE workflow_run_id = ?2`,
  ).bind(
    crypto.randomUUID(), runId, auth.userId,
    JSON.stringify({ nodeKey: node.nodeKey, round }), now,
  ).run();
  await env.DB.prepare(
    `UPDATE workflow_dead_letters SET status = 'resolved', resolved_at = ?1,
            resolution_json = ?2 WHERE node_run_id = ?3 AND status = 'open'`,
  ).bind(now, JSON.stringify({ action: "retry-review", actorId: auth.userId, round }), nodeRunId).run();
  return response({ accepted: true, nodeRunId, status: "reviewing" }, 202);
}

export async function getWorkflowRun(
  env: Env,
  auth: UserAuthContext,
  runId: string,
): Promise<Response> {
  if (!env.DB) return response({ error: "D1 binding DB is required" }, 503);
  const run = await env.DB.prepare(
    `SELECT wr.id, wr.status, COALESCE(wr.control_state, 'active') AS controlState,
            wr.progress, wr.room_id AS roomId,
            wr.parent_run_id AS parentRunId, wr.restarted_from_node_key AS restartedFromNodeKey,
            revision.graph_json AS graphJson,
            wr.created_at AS createdAt, wr.updated_at AS updatedAt
       FROM workflow_runs wr
       JOIN workflow_revisions revision ON revision.id = wr.workflow_revision_id
       JOIN project_rooms r ON r.id = wr.room_id
       JOIN projects p ON p.id = r.project_id
      WHERE wr.id = ?1 AND p.organization_id = ?2`,
  ).bind(runId, auth.organizationId).first<{
    id: string; status: string; controlState: string; progress: number; roomId: string;
    parentRunId: string | null; restartedFromNodeKey: string | null;
    graphJson: string; createdAt: string; updatedAt: string;
  }>();
  if (!run) return response({ error: "Workflow run not found" }, 404);
  const [nodes, events] = await Promise.all([
    env.DB.prepare(
      `SELECT node_runs.id, node_runs.node_key AS nodeKey, node_runs.attempt,
              node_runs.status, node_runs.progress, node_runs.version,
              node_runs.output_json AS outputJson, node_runs.error_json AS errorJson,
              node_runs.lease_owner AS leaseOwner, node_runs.lease_expires_at AS leaseExpiresAt,
              COALESCE(node_runs.recovery_count, 0) AS recoveryCount,
              assignment.agent_id AS assignedAgentId, assignment.agent_role AS agentRole,
              node_runs.started_at AS startedAt, node_runs.completed_at AS completedAt,
              node_runs.updated_at AS updatedAt
         FROM node_runs
         LEFT JOIN workflow_node_assignments assignment
           ON assignment.workflow_run_id = node_runs.workflow_run_id
          AND assignment.node_key = node_runs.node_key
        WHERE node_runs.workflow_run_id = ?1
          AND attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
            WHERE latest.workflow_run_id = node_runs.workflow_run_id
              AND latest.node_key = node_runs.node_key)
        ORDER BY node_runs.created_at ASC`,
    ).bind(runId).all(),
    env.DB.prepare(
      `SELECT sequence_no AS sequenceNo, event_type AS eventType, actor_type AS actorType,
              actor_id AS actorId, payload_json AS payloadJson, created_at AS createdAt
         FROM workflow_events WHERE workflow_run_id = ?1 ORDER BY sequence_no DESC LIMIT 100`,
    ).bind(runId).all(),
  ]);
  const { graphJson, ...runSummary } = run;
  let workflow: WorkflowGraph | null = null;
  try { workflow = JSON.parse(graphJson) as WorkflowGraph; } catch { /* legacy malformed revision */ }
  const guard=await env.DB.prepare("SELECT attempts,cycles,activeSeconds,idleSeconds,failedKey,reason FROM workflow_guard WHERE id=?1").bind(runId).first();
  return response({ run: {...runSummary,guard}, workflow, nodes: nodes.results, events: events.results });
}
