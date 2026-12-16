import { enabled } from "./lib/ai/availability";
import { generateText, type ModelMessage } from "ai";
import { getCorsHeaders, jsonResponse, type Env } from "./api";
import { MODEL_LIST, type ModelCatalogItem } from "./data/list";
import { checkProviderConfiguration } from "./lib/ai/providers";
import { getModel } from "./lib/ai/registry";
import {
  estimateCostMicrousd,
  estimateTextTokens,
  getModelPrice,
  microusdToUsd,
} from "./billing/pricing";

const MAX_OUTPUT_TOKENS = 4096;
const MAX_INPUT_CHARACTERS = 100_000;
const COMPLETION_FIELDS = new Set([
  "model", "messages", "stream", "temperature", "max_tokens", "max_completion_tokens",
]);

export type GatewayExecutionContext = {
  source: "workflow" | "review" | "chat";
  projectId?: string;
  workflowRunId?: string;
  nodeRunId?: string;
  roomId?: string;
  agentId?: string;
  organizationId?: string;
  executionAttemptId?: string;
  nodeTokenLimit?: number;
  nodeCostLimitMicrousd?: number;
};

async function resolveExecutionContext(
  env: Env,
  context?: GatewayExecutionContext,
): Promise<GatewayExecutionContext | undefined> {
  if (!env.DB || !context || context.organizationId) return context;
  if (context.workflowRunId) {
    const row = await env.DB.prepare(
      `SELECT project.id AS projectId, project.organization_id AS organizationId FROM workflow_runs wr
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
       WHERE wr.id = ?1`,
    ).bind(context.workflowRunId).first<{ projectId: string; organizationId: string }>();
    return { ...context, projectId: row?.projectId, organizationId: row?.organizationId };
  }
  if (context.roomId) {
    const row = await env.DB.prepare(
      `SELECT project.id AS projectId, project.organization_id AS organizationId
         FROM project_rooms room JOIN projects project ON project.id = room.project_id
        WHERE room.id = ?1`,
    ).bind(context.roomId).first<{ projectId: string; organizationId: string }>();
    return { ...context, projectId: row?.projectId, organizationId: row?.organizationId };
  }
  if (context.projectId) {
    const row = await env.DB.prepare(
      `SELECT organization_id AS organizationId FROM projects WHERE id = ?1`,
    ).bind(context.projectId).first<{ organizationId: string }>();
    return { ...context, organizationId: row?.organizationId };
  }
  return context;
}

function monthStart(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

function dayStart(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveUsdMicrousd(value: string | undefined, fallbackUsd: number): number {
  const parsed = Number(value);
  const amount = Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackUsd;
  return Math.round(amount * 1_000_000);
}

async function readUsageSummary(env: Env) {
  const emptyUsage = { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 };
  if (!env.DB) return { month: monthStart().slice(0, 7), usage: emptyUsage, budget: null };
  const [usage, dailyUsage, budget] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS inputTokens,
              COALESCE(SUM(output_tokens), 0) AS outputTokens,
              COALESCE(SUM(total_tokens), 0) AS totalTokens,
              COALESCE(SUM(estimated_cost_microusd), 0) AS estimatedCostMicrousd
         FROM gateway_usage_events WHERE created_at >= ?1`,
    ).bind(monthStart()).first<{
      requests: number; inputTokens: number; outputTokens: number;
      totalTokens: number; estimatedCostMicrousd: number;
    }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(total_tokens), 0) AS totalTokens,
              COALESCE(SUM(estimated_cost_microusd), 0) AS estimatedCostMicrousd
         FROM gateway_usage_events WHERE created_at >= ?1`,
    ).bind(dayStart()).first<{ requests: number; totalTokens: number; estimatedCostMicrousd: number }>(),
    env.DB.prepare(
      `SELECT monthly_token_limit AS monthlyTokenLimit,
              monthly_cost_limit_microusd AS monthlyCostLimitMicrousd,
              hard_limit AS hardLimit
         FROM gateway_budgets WHERE id = 'default'`,
    ).first<{ monthlyTokenLimit: number | null; monthlyCostLimitMicrousd: number | null; hardLimit: number }>(),
  ]);
  return {
    month: monthStart().slice(0, 7),
    usage: usage ? {
      requests: usage.requests,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      estimatedCostUsd: microusdToUsd(usage.estimatedCostMicrousd) ?? 0,
    } : emptyUsage,
    daily: {
      date: dayStart().slice(0, 10),
      usage: {
        requests: Number(dailyUsage?.requests ?? 0),
        totalTokens: Number(dailyUsage?.totalTokens ?? 0),
        estimatedCostUsd: microusdToUsd(Number(dailyUsage?.estimatedCostMicrousd ?? 0)) ?? 0,
      },
      limits: {
        tokenLimit: positiveInteger(env.PUBLIC_DAILY_TOKEN_LIMIT, 100_000),
        costLimitUsd: (positiveUsdMicrousd(env.PUBLIC_DAILY_COST_LIMIT_USD, 5) / 1_000_000),
      },
    },
    budget: budget ? {
      monthlyTokenLimit: budget.monthlyTokenLimit,
      monthlyCostLimitUsd: microusdToUsd(budget.monthlyCostLimitMicrousd),
      hardLimit: budget.hardLimit === 1,
    } : null,
  };
}

async function reserveBudget(
  env: Env,
  requestId: string,
  tokens: number,
  costMicrousd: number | null,
  context?: GatewayExecutionContext,
): Promise<"ok" | "token_budget_exceeded" | "cost_budget_exceeded" | "agent_concurrency_exceeded" | "global_concurrency_exceeded"> {
  if (!env.DB) return "ok";
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 3 * 60_000).toISOString();
  const dailyTokenLimit = positiveInteger(env.PUBLIC_DAILY_TOKEN_LIMIT, 100_000);
  const dailyCostLimitMicrousd = positiveUsdMicrousd(env.PUBLIC_DAILY_COST_LIMIT_USD, 5);
  const globalConcurrencyLimit = positiveInteger(env.PUBLIC_MAX_CONCURRENT_MODEL_CALLS, 2);
  const inserted = await env.DB.prepare(
    `INSERT INTO gateway_budget_reservations
      (id, request_id, reserved_tokens, reserved_cost_microusd, created_at, expires_at,
       project_id, workflow_run_id, organization_id, agent_id, node_run_id)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?8, ?9, ?10, ?11, ?16
      WHERE NOT EXISTS (
        SELECT 1 FROM gateway_budgets b
         WHERE b.id = 'default' AND b.hard_limit = 1 AND (
           (b.monthly_token_limit IS NOT NULL AND
             (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events WHERE created_at >= ?7) +
             (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations WHERE expires_at > ?5) + ?3 > b.monthly_token_limit)
           OR
           (?4 IS NOT NULL AND b.monthly_cost_limit_microusd IS NOT NULL AND
             (SELECT COALESCE(SUM(estimated_cost_microusd), 0) FROM gateway_usage_events WHERE created_at >= ?7) +
             (SELECT COALESCE(SUM(reserved_cost_microusd), 0) FROM gateway_budget_reservations WHERE expires_at > ?5) + ?4 > b.monthly_cost_limit_microusd)
         )
      )
      AND NOT (
        (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events WHERE created_at >= ?12) +
        (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations WHERE expires_at > ?5) + ?3 > ?13
        OR
        (?4 IS NOT NULL AND
          (SELECT COALESCE(SUM(estimated_cost_microusd), 0) FROM gateway_usage_events WHERE created_at >= ?12) +
          (SELECT COALESCE(SUM(reserved_cost_microusd), 0) FROM gateway_budget_reservations WHERE expires_at > ?5) + ?4 > ?14)
      )
      AND (SELECT COUNT(*) FROM gateway_budget_reservations WHERE expires_at > ?5) < ?15
      AND NOT EXISTS (
        SELECT 1 FROM scoped_budgets b
         WHERE ?8 IS NOT NULL AND b.scope_type = 'project' AND b.scope_id = ?8 AND b.hard_limit = 1 AND (
           (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events WHERE project_id = ?8) +
           (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations WHERE project_id = ?8 AND expires_at > ?5) + ?3 > b.token_limit
           OR
           (?4 IS NOT NULL AND
             (SELECT COALESCE(SUM(estimated_cost_microusd), 0) FROM gateway_usage_events WHERE project_id = ?8) +
             (SELECT COALESCE(SUM(reserved_cost_microusd), 0) FROM gateway_budget_reservations WHERE project_id = ?8 AND expires_at > ?5) + ?4 > b.cost_limit_microusd)
         )
      )
      AND NOT EXISTS (
        SELECT 1 FROM scoped_budgets b
         WHERE ?9 IS NOT NULL AND b.scope_type = 'workflow' AND b.scope_id = ?9 AND b.hard_limit = 1 AND (
           (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events WHERE workflow_run_id = ?9) +
           (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations WHERE workflow_run_id = ?9 AND expires_at > ?5) + ?3 > b.token_limit
           OR
           (?4 IS NOT NULL AND
             (SELECT COALESCE(SUM(estimated_cost_microusd), 0) FROM gateway_usage_events WHERE workflow_run_id = ?9) +
             (SELECT COALESCE(SUM(reserved_cost_microusd), 0) FROM gateway_budget_reservations WHERE workflow_run_id = ?9 AND expires_at > ?5) + ?4 > b.cost_limit_microusd)
           )
      )
      AND NOT EXISTS (
        SELECT 1 FROM agent_budgets b
         WHERE ?10 IS NOT NULL AND ?11 IS NOT NULL
           AND b.organization_id = ?10 AND b.agent_id = ?11 AND (
             ((SELECT COUNT(*) FROM gateway_budget_reservations
                WHERE organization_id = ?10 AND agent_id = ?11 AND expires_at > ?5) >= b.concurrency_limit)
             OR
             (b.hard_limit = 1 AND (
               (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events
                 WHERE organization_id = ?10 AND agent_id = ?11) +
               (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations
                 WHERE organization_id = ?10 AND agent_id = ?11 AND expires_at > ?5) + ?3 > b.token_limit
               OR
               (?4 IS NOT NULL AND
                 (SELECT COALESCE(SUM(estimated_cost_microusd), 0) FROM gateway_usage_events
                   WHERE organization_id = ?10 AND agent_id = ?11) +
                 (SELECT COALESCE(SUM(reserved_cost_microusd), 0) FROM gateway_budget_reservations
                   WHERE organization_id = ?10 AND agent_id = ?11 AND expires_at > ?5) + ?4 > b.cost_limit_microusd)
             ))
           )
      )
      AND (
        ?16 IS NULL OR ?17 IS NULL OR
        (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events WHERE node_run_id = ?16) +
        (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations
          WHERE node_run_id = ?16 AND expires_at > ?5) + ?3 <= ?17
      )
      AND (
        ?16 IS NULL OR ?18 IS NULL OR ?4 IS NULL OR
        (SELECT COALESCE(SUM(estimated_cost_microusd), 0) FROM gateway_usage_events WHERE node_run_id = ?16) +
        (SELECT COALESCE(SUM(reserved_cost_microusd), 0) FROM gateway_budget_reservations
          WHERE node_run_id = ?16 AND expires_at > ?5) + ?4 <= ?18
      )`,
  ).bind(
    crypto.randomUUID(), requestId, tokens, costMicrousd, now.toISOString(), expiresAt,
    monthStart(), context?.projectId ?? null, context?.workflowRunId ?? null,
    context?.organizationId ?? null, context?.agentId ?? null,
    dayStart(), dailyTokenLimit, dailyCostLimitMicrousd, globalConcurrencyLimit,
    context?.nodeRunId ?? null, context?.nodeTokenLimit ?? null, context?.nodeCostLimitMicrousd ?? null,
  ).run();
  if ((inserted.meta.changes ?? 0) === 1) return "ok";
  const globalConcurrency = await env.DB.prepare(
    `SELECT COUNT(*) AS active FROM gateway_budget_reservations WHERE expires_at > ?1`,
  ).bind(now.toISOString()).first<{ active: number }>();
  if (Number(globalConcurrency?.active ?? 0) >= globalConcurrencyLimit) return "global_concurrency_exceeded";
  const concurrencyExceeded = await env.DB.prepare(
    `SELECT 1 AS exceeded FROM agent_budgets b
      WHERE ?1 IS NOT NULL AND ?2 IS NOT NULL
        AND b.organization_id = ?1 AND b.agent_id = ?2
        AND (SELECT COUNT(*) FROM gateway_budget_reservations
              WHERE organization_id = ?1 AND agent_id = ?2 AND expires_at > ?3) >= b.concurrency_limit`,
  ).bind(context?.organizationId ?? null, context?.agentId ?? null, now.toISOString())
    .first<{ exceeded: number }>();
  if (concurrencyExceeded) return "agent_concurrency_exceeded";
  if (context?.nodeRunId && context.nodeTokenLimit) {
    const nodeTokenExceeded = await env.DB.prepare(
      `SELECT 1 AS exceeded WHERE
        (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events WHERE node_run_id = ?1) +
        (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations
          WHERE node_run_id = ?1 AND expires_at > ?2) + ?3 > ?4`,
    ).bind(context.nodeRunId, now.toISOString(), tokens, context.nodeTokenLimit).first<{ exceeded: number }>();
    if (nodeTokenExceeded) return "token_budget_exceeded";
  }
  if (context?.nodeRunId && context.nodeCostLimitMicrousd && costMicrousd !== null) {
    const nodeCostExceeded = await env.DB.prepare(
      `SELECT 1 AS exceeded WHERE
        (SELECT COALESCE(SUM(estimated_cost_microusd), 0) FROM gateway_usage_events WHERE node_run_id = ?1) +
        (SELECT COALESCE(SUM(reserved_cost_microusd), 0) FROM gateway_budget_reservations
          WHERE node_run_id = ?1 AND expires_at > ?2) + ?3 > ?4`,
    ).bind(context.nodeRunId, now.toISOString(), costMicrousd, context.nodeCostLimitMicrousd).first<{ exceeded: number }>();
    if (nodeCostExceeded) return "cost_budget_exceeded";
  }
  const tokenExceeded = await env.DB.prepare(
    `SELECT 1 AS exceeded WHERE EXISTS (
       SELECT 1 FROM gateway_budgets b WHERE b.id = 'default' AND b.hard_limit = 1
        AND b.monthly_token_limit IS NOT NULL AND
          (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events WHERE created_at >= ?1) +
          (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations WHERE expires_at > ?5) + ?2 > b.monthly_token_limit
     ) OR EXISTS (
       SELECT 1 FROM scoped_budgets b WHERE b.hard_limit = 1 AND (
         (?3 IS NOT NULL AND b.scope_type = 'project' AND b.scope_id = ?3 AND
          (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events WHERE project_id = ?3) +
          (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations WHERE project_id = ?3 AND expires_at > ?5) + ?2 > b.token_limit)
         OR
         (?4 IS NOT NULL AND b.scope_type = 'workflow' AND b.scope_id = ?4 AND
          (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events WHERE workflow_run_id = ?4) +
          (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations WHERE workflow_run_id = ?4 AND expires_at > ?5) + ?2 > b.token_limit)
       )
     ) OR EXISTS (
       SELECT 1 FROM agent_budgets b WHERE b.hard_limit = 1
        AND ?6 IS NOT NULL AND ?7 IS NOT NULL
        AND b.organization_id = ?6 AND b.agent_id = ?7
        AND (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events
              WHERE organization_id = ?6 AND agent_id = ?7) +
            (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations
              WHERE organization_id = ?6 AND agent_id = ?7 AND expires_at > ?5) + ?2 > b.token_limit
     ) OR (
       (SELECT COALESCE(SUM(total_tokens), 0) FROM gateway_usage_events WHERE created_at >= ?8) +
       (SELECT COALESCE(SUM(reserved_tokens), 0) FROM gateway_budget_reservations WHERE expires_at > ?5) + ?2 > ?9
     )`,
  ).bind(
    monthStart(), tokens, context?.projectId ?? null, context?.workflowRunId ?? null,
    now.toISOString(), context?.organizationId ?? null, context?.agentId ?? null,
    dayStart(), dailyTokenLimit,
  )
    .first<{ exceeded: number }>();
  return tokenExceeded ? "token_budget_exceeded" : "cost_budget_exceeded";
}

async function releaseBudget(env: Env, requestId: string): Promise<void> {
  if (!env.DB) return;
  await env.DB.prepare(`DELETE FROM gateway_budget_reservations WHERE request_id = ?1`).bind(requestId).run();
}

async function matchesKey(candidate: string, secret: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [candidateHash, secretHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
    crypto.subtle.digest("SHA-256", encoder.encode(secret)),
  ]);
  const actual = new Uint8Array(candidateHash);
  const expected = new Uint8Array(secretHash);
  let difference = 0;
  for (let index = 0; index < expected.length; index++) {
    difference |= actual[index] ^ expected[index];
  }
  return difference === 0;
}

function isTextMessage(value: unknown): value is ModelMessage {
  if (!value || typeof value !== "object") return false;
  const { role, content } = value as Record<string, unknown>;
  return (
    (role === "system" || role === "user" || role === "assistant") &&
    typeof content === "string" &&
    content.trim().length > 0
  );
}

function listGatewayModels(env: Env) {
  const providers = checkProviderConfiguration(env);
  return (MODEL_LIST as readonly ModelCatalogItem[]).filter((item) => {
    if (!enabled(env,item.modelId) || item.modelId.startsWith("doubao-seedream-") || !providers[item.provider].configured) {
      return false;
    }
    const endpointKey = item.volcengine?.endpointIdEnv;
    return !endpointKey || Boolean(env[endpointKey] ?? process.env[endpointKey]);
  });
}

export async function handleGateway(
  request: Request,
  env: Env,
  path: string,
  executionContext?: GatewayExecutionContext,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  const headers = new Headers(getCorsHeaders(request, env));
  headers.set("x-request-id", requestId);
  headers.set("access-control-expose-headers", "x-request-id");
  headers.set("cache-control", "no-store");

  function error(status: number, code: string, message: string, type = "invalid_request_error") {
    return jsonResponse({ error: { message, type, param: null, code } }, { status, headers });
  }

  if (!["/v1/models", "/v1/chat/completions", "/v1/usage/summary", "/v1/budget"].includes(path)) {
    return error(404, "not_found", "Unknown API endpoint.");
  }

  const method = path === "/v1/chat/completions" ? "POST" : path === "/v1/budget" ? request.method : "GET";
  const methodAllowed = path === "/v1/budget"
    ? request.method === "GET" || request.method === "PUT"
    : request.method === method;
  if (!methodAllowed) {
    headers.set("allow", path === "/v1/budget" ? "GET, PUT" : method);
    return error(405, "method_not_allowed", "Unsupported HTTP method.");
  }

  const secret = env.GATEWAY_BOOTSTRAP_KEY;
  if (!secret) return error(503, "gateway_disabled", "Developer API is disabled.", "server_error");

  const candidate = /^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!candidate || !(await matchesKey(candidate, secret))) {
    headers.set("www-authenticate", "Bearer");
    return error(
      401,
      "invalid_api_key",
      "Invalid gateway access key. Use GATEWAY_BOOTSTRAP_KEY, not an OpenAI, DeepSeek, or Volcengine API key.",
    );
  }

  const models = listGatewayModels(env);
  if (path === "/v1/usage/summary") {
    return jsonResponse(await readUsageSummary(env), { headers });
  }

  if (path === "/v1/budget") {
    if (request.method === "GET") {
      return jsonResponse((await readUsageSummary(env)).budget, { headers });
    }
    if (!env.DB) return error(503, "database_unavailable", "D1 is required to store budgets.", "server_error");
    let budgetBody: unknown;
    try { budgetBody = await request.json(); } catch { return error(400, "invalid_json", "Request body must be valid JSON."); }
    const value = budgetBody as Record<string, unknown>;
    const tokenLimit = value?.monthlyTokenLimit;
    const costLimit = value?.monthlyCostLimitUsd;
    const hardLimit = value?.hardLimit;
    if (!Number.isInteger(tokenLimit) || Number(tokenLimit) < 1 || Number(tokenLimit) > 1_000_000_000) {
      return error(400, "invalid_token_budget", "monthlyTokenLimit must be an integer from 1 to 1,000,000,000.");
    }
    if (typeof costLimit !== "number" || !Number.isFinite(costLimit) || costLimit <= 0 || costLimit > 1_000_000) {
      return error(400, "invalid_cost_budget", "monthlyCostLimitUsd must be greater than 0.");
    }
    if (typeof hardLimit !== "boolean") return error(400, "invalid_hard_limit", "hardLimit must be boolean.");
    await env.DB.prepare(
      `INSERT INTO gateway_budgets
        (id, monthly_token_limit, monthly_cost_limit_microusd, hard_limit, updated_at)
       VALUES ('default', ?1, ?2, ?3, ?4)
       ON CONFLICT(id) DO UPDATE SET monthly_token_limit = excluded.monthly_token_limit,
         monthly_cost_limit_microusd = excluded.monthly_cost_limit_microusd,
         hard_limit = excluded.hard_limit, updated_at = excluded.updated_at`,
    ).bind(tokenLimit, Math.round(costLimit * 1_000_000), hardLimit ? 1 : 0, new Date().toISOString()).run();
    return jsonResponse((await readUsageSummary(env)).budget, { headers });
  }

  if (path === "/v1/models") {
    const data = models.map(({ modelId, provider }) => ({
      id: modelId,
      object: "model",
      created: 0,
      owned_by: provider,
      pricing: getModelPrice(modelId, env),
    }));
    return jsonResponse({ object: "list", data }, { headers });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return error(400, "invalid_json", "Request body must be valid JSON.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return error(400, "invalid_body", "Request body must be a JSON object.");
  }

  const body = payload as Record<string, unknown>;
  const unsupportedField = Object.keys(body).find((field) => !COMPLETION_FIELDS.has(field));
  if (unsupportedField) {
    return error(400, "unsupported_parameter", `Unsupported parameter: ${unsupportedField}.`);
  }
  if (body.stream !== undefined && body.stream !== false) {
    return error(400, "unsupported_stream", "Only synchronous completions are supported.");
  }

  const modelId = body.model;
  if (typeof modelId !== "string" || !modelId) {
    return error(400, "invalid_model", "model must be a nonempty string.");
  }
  if (!models.some((model) => model.modelId === modelId)) {
    return error(404, "model_not_found", "Model is unavailable for text completions.");
  }

  const messages: unknown = body.messages;
  if (
    !Array.isArray(messages) || messages.length === 0 ||
    !messages.every(isTextMessage) || !messages.some(({ role }) => role === "user")
  ) {
    return error(400, "invalid_messages", "Use text messages with system, user or assistant roles and include a user message.");
  }
  const inputCharacters = messages.reduce((total, message) => total + (message.content as string).length, 0);
  if (inputCharacters > MAX_INPUT_CHARACTERS) {
    return error(413, "input_too_large", "Message content exceeds the input character limit.");
  }

  if (body.max_tokens !== undefined && body.max_completion_tokens !== undefined) {
    return error(400, "invalid_token_limit", "Provide only one output token limit.");
  }
  const maxOutputTokens = body.max_completion_tokens !== undefined
    ? body.max_completion_tokens
    : body.max_tokens === undefined ? 1024 : body.max_tokens;
  if (
    typeof maxOutputTokens !== "number" || !Number.isInteger(maxOutputTokens) ||
    maxOutputTokens < 1 || maxOutputTokens > MAX_OUTPUT_TOKENS
  ) {
    return error(400, "invalid_token_limit", "Output token limit must be an integer from 1 to 4096.");
  }

  const temperature = body.temperature;
  if (
    temperature !== undefined &&
    (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)
  ) {
    return error(400, "invalid_temperature", "temperature must be a number from 0 to 2.");
  }

  const selectedModel = models.find((model) => model.modelId === modelId)!;
  const price = getModelPrice(modelId, env);
  const estimatedInputTokens = messages.reduce((total, message) => total + estimateTextTokens(message.content as string), 0);
  const maximumCostMicrousd = estimateCostMicrousd(price, estimatedInputTokens, maxOutputTokens);
  const resolvedContext = await resolveExecutionContext(env, executionContext);
  const reservation = await reserveBudget(
    env, requestId, estimatedInputTokens + maxOutputTokens, maximumCostMicrousd, resolvedContext,
  );
  if (reservation === "token_budget_exceeded") {
    return error(429, reservation, "Token budget would be exceeded.", "budget_error");
  }
  if (reservation === "cost_budget_exceeded") {
    return error(429, reservation, "Cost budget would be exceeded.", "budget_error");
  }
  if (reservation === "agent_concurrency_exceeded") {
    return error(429, reservation, "Agent concurrency limit would be exceeded.", "budget_error");
  }
  if (reservation === "global_concurrency_exceeded") {
    return error(429, reservation, "Global model concurrency limit would be exceeded.", "budget_error");
  }

  let metering = false;
  try {
    const result = selectedModel.provider === "cloudflare" ? await (async () => {
      if (!env.AI) throw new Error("Missing Workers AI binding");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new Error("inference_timeout")),90_000);
      });
      const answer = await Promise.race([env.AI.run("@cf/meta/llama-3.1-8b-instruct-fp8-fast", {
        messages: messages.map(m=>({role:m.role,content:String(m.content)})),
        max_tokens: Math.min(2048,maxOutputTokens), temperature: temperature ?? 0.2, stream:false,
      }),deadline]).finally(()=>clearTimeout(timer)) as {response?:string;usage?:{prompt_tokens:number;completion_tokens:number}};
      if (!answer.response?.trim()) throw new Error("Empty model response");
      const inputTokens = answer.usage?.prompt_tokens ?? estimatedInputTokens;
      const outputTokens = answer.usage?.completion_tokens ?? estimateTextTokens(answer.response);
      return {text:answer.response,finishReason:"stop",usage:{inputTokens,outputTokens,totalTokens:inputTokens+outputTokens}};
    })() : await generateText({
      model: getModel(modelId, env),
      messages: messages.map(({ role, content }) => ({ role, content }) as ModelMessage),
      ...(selectedModel.provider === "openai" && modelId.startsWith("gpt-5") ? {} : { temperature }),
      maxOutputTokens,
      maxRetries: 0,
      timeout: 60_000,
      abortSignal: request.signal,
    });
    metering = true;
    const { inputTokens, outputTokens, totalTokens } = result.usage;
    const details = result.usage as {inputTokenDetails?:{cacheReadTokens?:number};outputTokenDetails?:{reasoningTokens?:number};raw?:Record<string,unknown>};
    const bounded = (n:unknown,limit=0)=> typeof n==="number" && Number.isSafeInteger(n) && n>=0 ? Math.min(n,limit) : 0;
    const cached = bounded(details.inputTokenDetails?.cacheReadTokens ?? details.raw?.prompt_cache_hit_tokens,inputTokens);
    const reasoning = bounded(details.outputTokenDetails?.reasoningTokens,outputTokens);
    const usage = inputTokens !== undefined && outputTokens !== undefined
      ? {
          prompt_tokens: inputTokens,
          cached_input_tokens: cached, reasoning_tokens: reasoning,
          completion_tokens: outputTokens,
          total_tokens: totalTokens ?? inputTokens + outputTokens,
          estimated_cost_usd: microusdToUsd(estimateCostMicrousd(price, inputTokens, outputTokens)),
        }
      : null;

    if (env.DB && usage) {
      await env.DB.prepare(
        `INSERT INTO gateway_usage_events
          (id, request_id, model_id, provider, input_tokens, output_tokens, total_tokens,
           estimated_cost_microusd, created_at, source, workflow_run_id, node_run_id,
           room_id, agent_id, execution_attempt_id, project_id, organization_id, cached_input_tokens, reasoning_tokens)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
         ON CONFLICT(request_id) DO NOTHING`,
      ).bind(
        crypto.randomUUID(), requestId, modelId, selectedModel.provider,
        usage.prompt_tokens, usage.completion_tokens, usage.total_tokens,
        estimateCostMicrousd(price, usage.prompt_tokens, usage.completion_tokens),
        new Date().toISOString(),
        resolvedContext?.source ?? null,
        resolvedContext?.workflowRunId ?? null,
        resolvedContext?.nodeRunId ?? null,
        resolvedContext?.roomId ?? null,
        resolvedContext?.agentId ?? null,
        resolvedContext?.executionAttemptId ?? null,
        resolvedContext?.projectId ?? null,
        resolvedContext?.organizationId ?? null, cached, reasoning,
      ).run();
    }

    await releaseBudget(env, requestId);
    return jsonResponse({
      id: `chatcmpl-${requestId}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [{
        index: 0,
        message: { role: "assistant", content: result.text },
        finish_reason: result.finishReason === "content-filter" ? "content_filter" : result.finishReason,
      }],
      usage,
      estimate: {
        input_tokens: estimatedInputTokens,
        max_output_tokens: maxOutputTokens,
        maximum_cost_usd: microusdToUsd(maximumCostMicrousd),
      },
    }, { headers });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    // Never return raw provider messages: they can include request content.
    if (metering) {
      // Keep the reservation until expiry if usage persistence was not confirmed.
      return error(503, "usage_record_failed", "模型已返回，计量写入未确认，请核对用量。", "server_error");
    }
    await releaseBudget(env, requestId);
    if (message === "inference_timeout") return error(504, "inference_timeout", "模型响应超时。", "server_error");
    if (message === "Empty model response") return error(502, "empty_output", "模型返回了空内容。", "server_error");
    if (selectedModel.provider === "cloudflare") {
      const code = message.match(/(?:^|\b)(3\d{3})\b/)?.[1] ?? "unknown";
      const quota = /quota|neuron|daily limit|free tier/i.test(message);
      return error(quota ? 429 : 502, quota ? "provider_budget_exceeded" : "workers_ai_error",
        (quota ? "Workers AI 可用额度不足" : "Workers AI 推理失败") + " (" + code + ")", "server_error");
    }
    return error(502, "upstream_error", "The model provider could not complete the request.", "server_error");
  }
}
