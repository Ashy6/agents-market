import type { Env } from "../api";
import { MODEL_LIST } from "../data/list";
import { handleGateway } from "../gateway";
import { claimNodeExecution, completeNodeExecution } from "./execution-api";

const DEFAULT_MAX_PARALLEL = 2;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_OUTPUT_TOKENS = 1600;
const MAX_CONTEXT_CHARACTERS = 80_000;

type CandidateRow = {
  runId: string;
  nodeRunId: string;
  nodeKey: string;
  version: number;
  roomId: string;
  agentId: string;
  modelId: string;
  systemPrompt: string;
  temperature: number;
};

type ClaimBody = {
  claim: { version: number };
  execution: Record<string, unknown>;
};

type GatewayBody = {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: Record<string, unknown> | null;
  error?: { code?: string; message?: string };
};

export type AutomaticExecutorPolicy = {
  enabled: boolean;
  allowedProviders: string[];
  maxParallel: number;
  maxAttempts: number;
  maxOutputTokens: number;
};

export type AutomaticExecutorSummary = {
  enabled: boolean;
  scanned: number;
  succeeded: number;
  failed: number;
  skipped: number;
};

function boundedInteger(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

export function getAutomaticExecutorPolicy(env: Env): AutomaticExecutorPolicy {
  return {
    enabled: env.AUTO_AGENT_EXECUTION === "enabled",
    allowedProviders: (env.AUTO_AGENT_ALLOWED_PROVIDERS ?? "")
      .split(",")
      .map((provider) => provider.trim().toLowerCase())
      .filter(Boolean),
    maxParallel: boundedInteger(env.AUTO_AGENT_MAX_PARALLEL, DEFAULT_MAX_PARALLEL, 1, 8),
    maxAttempts: boundedInteger(env.AUTO_AGENT_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS, 1, 10),
    maxOutputTokens: boundedInteger(env.AUTO_AGENT_MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS, 128, 4096),
  };
}

export function redactExecutionData(value: string): string {
  return value
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_API_KEY]")
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED_AWS_KEY]")
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|secret|password|token)\s*[:=]\s*)["']?[^\s,"'}]+/gi, "$1[REDACTED]");
}

export function buildExecutionMessages(
  candidate: Pick<CandidateRow, "nodeKey" | "systemPrompt">,
  execution: Record<string, unknown>,
): Array<{ role: "system" | "user"; content: string }> {
  const context = redactExecutionData(JSON.stringify(execution));
  if (context.length > MAX_CONTEXT_CHARACTERS) {
    throw new Error("execution_context_too_large");
  }
  return [
    {
      role: "system",
      content: `${candidate.systemPrompt}\n\n你正在执行多智能体工作流节点。只处理分配给你的工作，不臆造未提供的事实；明确列出假设、产出、风险和需要上游确认的问题。不得输出任何密钥或访问令牌。`,
    },
    {
      role: "user",
      content: `执行节点 ${candidate.nodeKey}。以下 JSON 包含节点输入、依赖产出和角色信息：\n${context}\n\n请给出可供后续 Agent 直接使用的完整交付结果。`,
    },
  ];
}

async function candidates(env: Env, limit: number, organizationId?: string): Promise<CandidateRow[]> {
  if (!env.DB) return [];
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `SELECT wr.id AS runId, nr.id AS nodeRunId, nr.node_key AS nodeKey, nr.version,
            wr.room_id AS roomId, assignment.agent_id AS agentId,
            revision.model_id AS modelId, revision.system_prompt AS systemPrompt,
            revision.temperature AS temperature
       FROM node_runs nr
       JOIN workflow_runs wr ON wr.id = nr.workflow_run_id
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
       JOIN workflow_node_assignments assignment
         ON assignment.workflow_run_id = nr.workflow_run_id AND assignment.node_key = nr.node_key
       JOIN room_agent_assignments room_assignment
         ON room_assignment.room_id = wr.room_id AND room_assignment.agent_id = assignment.agent_id
        AND room_assignment.active = 1
       JOIN agents agent ON agent.id = assignment.agent_id AND agent.status = 'active'
       JOIN agent_revisions revision ON revision.id = agent.current_revision_id
      WHERE wr.status = 'running'
        AND (?3 IS NULL OR project.organization_id = ?3)
        AND nr.attempt = (SELECT MAX(latest.attempt) FROM node_runs latest
          WHERE latest.workflow_run_id = nr.workflow_run_id AND latest.node_key = nr.node_key)
        AND (nr.status = 'ready' OR (nr.status = 'running' AND nr.lease_expires_at < ?1))
      ORDER BY nr.created_at ASC
      LIMIT ?2`,
  ).bind(now, limit, organizationId ?? null).all<CandidateRow>();
  return result.results;
}

async function attemptCount(env: Env, nodeRunId: string): Promise<number> {
  if (!env.DB) return 0;
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM agent_execution_attempts WHERE node_run_id = ?1`,
  ).bind(nodeRunId).first<{ count: number }>();
  return Number(row?.count ?? 0);
}

async function startAttempt(env: Env, candidate: CandidateRow, provider: string, executionNo: number): Promise<string> {
  if (!env.DB) throw new Error("database_unavailable");
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO agent_execution_attempts
      (id, node_run_id, execution_no, status, provider, model_id, started_at)
     VALUES (?1, ?2, ?3, 'running', ?4, ?5, ?6)`,
  ).bind(id, candidate.nodeRunId, executionNo, provider, candidate.modelId, new Date().toISOString()).run();
  return id;
}

async function finishAttempt(
  env: Env,
  id: string,
  status: "succeeded" | "failed",
  inputCharacters: number,
  outputCharacters: number,
  error?: { code: string; message: string },
): Promise<void> {
  if (!env.DB) return;
  await env.DB.prepare(
    `UPDATE agent_execution_attempts
        SET status = ?1, input_characters = ?2, output_characters = ?3,
            error_code = ?4, error_message = ?5, completed_at = ?6
      WHERE id = ?7`,
  ).bind(
    status, inputCharacters, outputCharacters, error?.code ?? null,
    error?.message?.slice(0, 1000) ?? null, new Date().toISOString(), id,
  ).run();
}

async function releaseAfterFailure(
  env: Env,
  candidate: CandidateRow,
  workerId: string,
  claimedVersion: number,
  executionNo: number,
  maxAttempts: number,
  message: string,
): Promise<void> {
  if (!env.DB) return;
  const terminal = executionNo >= maxAttempts;
  await env.DB.prepare(
    `UPDATE node_runs
        SET status = ?1, error_json = ?2, lease_owner = NULL, lease_expires_at = NULL,
            version = version + 1, updated_at = ?3
      WHERE id = ?4 AND version = ?5 AND status = 'running' AND lease_owner = ?6`,
  ).bind(
    terminal ? "failed" : "ready",
    JSON.stringify({ code: "automatic_execution_failed", message: message.slice(0, 1000), executionNo }),
    new Date().toISOString(), candidate.nodeRunId, claimedVersion, workerId,
  ).run();
}

async function executeCandidate(
  env: Env,
  candidate: CandidateRow,
  policy: AutomaticExecutorPolicy,
): Promise<"succeeded" | "failed" | "skipped"> {
  const model = MODEL_LIST.find((item) => item.modelId === candidate.modelId);
  if (!model || !policy.allowedProviders.includes(model.provider)) return "skipped";

  const previousAttempts = await attemptCount(env, candidate.nodeRunId);
  if (previousAttempts >= policy.maxAttempts) return "skipped";

  const subject = `agent:${candidate.agentId}:room:${candidate.roomId}`;
  const workerId = subject;
  const claimResponse = await claimNodeExecution(
    new Request("https://internal/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedVersion: candidate.version }),
    }),
    env,
    subject,
    candidate.runId,
    candidate.nodeRunId,
  );
  if (!claimResponse.ok) return "skipped";
  const claimed = await claimResponse.json<ClaimBody>();
  const executionNo = previousAttempts + 1;
  const attemptId = await startAttempt(env, candidate, model.provider, executionNo);
  let inputCharacters = 0;
  try {
    const messages = buildExecutionMessages(candidate, claimed.execution);
    inputCharacters = messages.reduce((sum, message) => sum + message.content.length, 0);
    const gatewayResponse = await handleGateway(
      new Request("https://internal/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.GATEWAY_BOOTSTRAP_KEY ?? ""}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: candidate.modelId,
          messages,
          temperature: candidate.temperature,
          max_completion_tokens: policy.maxOutputTokens,
        }),
      }),
      env,
      "/v1/chat/completions",
    );
    const gateway = await gatewayResponse.json<GatewayBody>();
    const text = gateway.choices?.[0]?.message?.content;
    if (!gatewayResponse.ok || !text) {
      throw new Error(`${gateway.error?.code ?? "model_gateway_error"}:${gateway.error?.message ?? "No model output"}`);
    }
    const output = {
      text,
      modelId: candidate.modelId,
      agentId: candidate.agentId,
      generatedAt: new Date().toISOString(),
      usage: gateway.usage ?? null,
    };
    const completion = await completeNodeExecution(
      new Request("https://internal/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: claimed.claim.version, output, summary: text.slice(0, 500) }),
      }),
      env,
      subject,
      candidate.runId,
      candidate.nodeRunId,
    );
    if (!completion.ok) throw new Error(`completion_rejected:${completion.status}`);
    await finishAttempt(env, attemptId, "succeeded", inputCharacters, text.length);
    return "succeeded";
  } catch (error) {
    const message = error instanceof Error ? error.message : "automatic_execution_failed";
    const code = message.split(":", 1)[0] || "automatic_execution_failed";
    await finishAttempt(env, attemptId, "failed", inputCharacters, 0, { code, message });
    await releaseAfterFailure(
      env, candidate, workerId, claimed.claim.version, executionNo, policy.maxAttempts, message,
    );
    return "failed";
  }
}

export async function runAutomaticExecutions(
  env: Env,
  organizationId?: string,
): Promise<AutomaticExecutorSummary> {
  const policy = getAutomaticExecutorPolicy(env);
  const summary: AutomaticExecutorSummary = {
    enabled: policy.enabled,
    scanned: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
  };
  if (!policy.enabled || !env.DB || !env.PROJECT_WORKFLOW || !env.GATEWAY_BOOTSTRAP_KEY) return summary;
  if (policy.allowedProviders.length === 0) return summary;

  const ready = await candidates(env, policy.maxParallel, organizationId);
  summary.scanned = ready.length;
  const results = await Promise.all(ready.map((candidate) => executeCandidate(env, candidate, policy)));
  for (const result of results) summary[result] += 1;
  return summary;
}
