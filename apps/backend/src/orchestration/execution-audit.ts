import type { Env } from "../api";
import type { UserAuthContext } from "../auth";
import { redactExecutionData } from "./automatic-executor";

type AttemptStatus = "running" | "succeeded" | "failed";

export type ExecutionAuditItem = {
  id: string;
  source: "workflow" | "chat";
  status: AttemptStatus;
  agentId: string | null;
  agentName: string;
  nodeKey: string | null;
  provider: string;
  modelId: string;
  inputCharacters: number;
  outputCharacters: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string;
  completedAt: string | null;
  durationMs: number | null;
};

type ExecutionAuditRow = Omit<ExecutionAuditItem, "source" | "durationMs" | "estimatedCostUsd"> & {
  estimatedCostMicrousd: number | null;
};

export function summarizeExecutionAudit(items: ExecutionAuditItem[]) {
  const byStatus: Record<AttemptStatus, number> = { running: 0, succeeded: 0, failed: 0 };
  const agents = new Set<string>();
  const models = new Set<string>();
  let completedDuration = 0;
  let completedCount = 0;
  let totalTokens = 0;
  let estimatedCostMicrousd = 0;
  for (const item of items) {
    byStatus[item.status] += 1;
    if (item.agentId) agents.add(item.agentId);
    models.add(`${item.provider}:${item.modelId}`);
    totalTokens += item.totalTokens ?? 0;
    estimatedCostMicrousd += Math.round((item.estimatedCostUsd ?? 0) * 1_000_000);
    if (item.durationMs !== null) {
      completedDuration += item.durationMs;
      completedCount += 1;
    }
  }
  return {
    total: items.length,
    byStatus,
    agentCount: agents.size,
    modelCount: models.size,
    averageDurationMs: completedCount ? Math.round(completedDuration / completedCount) : null,
    totalTokens,
    estimatedCostUsd: estimatedCostMicrousd / 1_000_000,
  };
}

function durationMs(startedAt: string, completedAt: string | null): number | null {
  if (!completedAt) return null;
  const duration = Date.parse(completedAt) - Date.parse(startedAt);
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
}

function safeError(message: string | null): string | null {
  return message ? redactExecutionData(message).slice(0, 500) : null;
}

export async function getExecutionAudit(
  env: Env,
  auth: UserAuthContext,
  workflowRunId: string,
): Promise<Response> {
  if (!env.DB) return Response.json({ error: "D1 binding DB is required" }, { status: 503 });
  const run = await env.DB.prepare(
    `SELECT wr.id, wr.room_id AS roomId
       FROM workflow_runs wr
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
      WHERE wr.id = ?1 AND project.organization_id = ?2`,
  ).bind(workflowRunId, auth.organizationId).first<{ id: string; roomId: string }>();
  if (!run) return Response.json({ error: "Workflow run not found" }, { status: 404 });

  const [workflowAttempts, chatAttempts] = await Promise.all([
    env.DB.prepare(
      `SELECT attempt.id, attempt.status, assignment.agent_id AS agentId,
              COALESCE(agent.name, assignment.agent_id, 'Unassigned Agent') AS agentName,
              node.node_key AS nodeKey, attempt.provider, attempt.model_id AS modelId,
              attempt.input_characters AS inputCharacters,
              attempt.output_characters AS outputCharacters,
              usage.input_tokens AS inputTokens, usage.output_tokens AS outputTokens,
              usage.total_tokens AS totalTokens, usage.cached_input_tokens AS cachedInputTokens, usage.reasoning_tokens AS reasoningTokens,
              usage.estimated_cost_microusd AS estimatedCostMicrousd,
              attempt.error_code AS errorCode, attempt.error_message AS errorMessage,
              attempt.started_at AS startedAt, attempt.completed_at AS completedAt
         FROM agent_execution_attempts attempt
         JOIN node_runs node ON node.id = attempt.node_run_id
         LEFT JOIN workflow_node_assignments assignment
           ON assignment.workflow_run_id = node.workflow_run_id AND assignment.node_key = node.node_key
         LEFT JOIN agents agent ON agent.id = assignment.agent_id
         LEFT JOIN gateway_usage_events usage ON usage.execution_attempt_id = attempt.id
        WHERE node.workflow_run_id = ?1
        ORDER BY attempt.started_at DESC LIMIT 100`,
    ).bind(workflowRunId).all<ExecutionAuditRow>(),
    env.DB.prepare(
      `SELECT attempt.id, attempt.status, attempt.agent_id AS agentId,
              COALESCE(agent.name, attempt.agent_id) AS agentName, NULL AS nodeKey,
              attempt.provider, attempt.model_id AS modelId,
              attempt.input_characters AS inputCharacters,
              attempt.output_characters AS outputCharacters,
              usage.input_tokens AS inputTokens, usage.output_tokens AS outputTokens,
              usage.total_tokens AS totalTokens, usage.cached_input_tokens AS cachedInputTokens, usage.reasoning_tokens AS reasoningTokens,
              usage.estimated_cost_microusd AS estimatedCostMicrousd,
              attempt.error_code AS errorCode, attempt.error_message AS errorMessage,
              attempt.started_at AS startedAt, attempt.completed_at AS completedAt
         FROM room_agent_execution_attempts attempt
         LEFT JOIN agents agent ON agent.id = attempt.agent_id
         LEFT JOIN gateway_usage_events usage ON usage.execution_attempt_id = attempt.id
        WHERE attempt.room_id = ?1
          AND attempt.started_at >= (SELECT created_at FROM workflow_runs WHERE id = ?2)
        ORDER BY attempt.started_at DESC LIMIT 100`,
    ).bind(run.roomId, workflowRunId).all<ExecutionAuditRow>(),
  ]);

  const items: ExecutionAuditItem[] = [
    ...workflowAttempts.results.map((item) => ({ ...item, source: "workflow" as const })),
    ...chatAttempts.results.map((item) => ({ ...item, source: "chat" as const })),
  ].map((item) => ({
    ...item,
    inputCharacters: Number(item.inputCharacters),
    outputCharacters: Number(item.outputCharacters),
    inputTokens: item.inputTokens === null ? null : Number(item.inputTokens),
    outputTokens: item.outputTokens === null ? null : Number(item.outputTokens),
    totalTokens: item.totalTokens === null ? null : Number(item.totalTokens),
    estimatedCostUsd: item.estimatedCostMicrousd === null
      ? null
      : Number(item.estimatedCostMicrousd) / 1_000_000,
    errorMessage: safeError(item.errorMessage),
    durationMs: durationMs(item.startedAt, item.completedAt),
  })).map(({ estimatedCostMicrousd: _estimatedCostMicrousd, ...item }) => item)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 100);

  return Response.json({ summary: summarizeExecutionAudit(items), items }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
