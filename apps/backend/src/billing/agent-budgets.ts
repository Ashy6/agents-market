import type { Env } from "../api";
import type { UserAuthContext } from "../auth";
import { getAgentById } from "../data/agents";
import { parseScopedBudgetInput, type ScopedBudgetInput } from "./scoped-budgets";

export type AgentBudgetInput = ScopedBudgetInput & { concurrencyLimit: number };

export function parseAgentBudgetInput(body: Record<string, unknown>):
  | { ok: true; value: AgentBudgetInput }
  | { ok: false; error: string } {
  const common = parseScopedBudgetInput(body);
  if (!common.ok) return common;
  const concurrencyLimit = body.concurrencyLimit;
  if (!Number.isInteger(concurrencyLimit) || Number(concurrencyLimit) < 1 || Number(concurrencyLimit) > 100) {
    return { ok: false, error: "concurrencyLimit must be an integer from 1 to 100" };
  }
  return { ok: true, value: { ...common.value, concurrencyLimit: Number(concurrencyLimit) } };
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function agentExists(env: Env, auth: UserAuthContext, agentId: string): Promise<boolean> {
  return Boolean(await getAgentById(agentId, env, { organizationId: auth.organizationId }));
}

export async function readAgentBudget(
  env: Env,
  auth: UserAuthContext,
  agentId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  if (!await agentExists(env, auth, agentId)) return json({ error: "Agent not found" }, 404);
  const now = new Date().toISOString();
  const [budget, usage, reserved] = await Promise.all([
    env.DB.prepare(
      `SELECT token_limit AS tokenLimit, cost_limit_microusd AS costLimitMicrousd,
              hard_limit AS hardLimit, warning_percent AS warningPercent,
              concurrency_limit AS concurrencyLimit, updated_at AS updatedAt
         FROM agent_budgets WHERE organization_id = ?1 AND agent_id = ?2`,
    ).bind(auth.organizationId, agentId).first<{
      tokenLimit: number; costLimitMicrousd: number; hardLimit: number;
      warningPercent: number; concurrencyLimit: number; updatedAt: string;
    }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS totalTokens,
              COALESCE(SUM(estimated_cost_microusd), 0) AS costMicrousd
         FROM gateway_usage_events WHERE organization_id = ?1 AND agent_id = ?2`,
    ).bind(auth.organizationId, agentId).first<{ requests: number; totalTokens: number; costMicrousd: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS activeConcurrency, COALESCE(SUM(reserved_tokens), 0) AS tokens,
              COALESCE(SUM(reserved_cost_microusd), 0) AS costMicrousd
         FROM gateway_budget_reservations
        WHERE organization_id = ?1 AND agent_id = ?2 AND expires_at > ?3`,
    ).bind(auth.organizationId, agentId, now).first<{
      activeConcurrency: number; tokens: number; costMicrousd: number;
    }>(),
  ]);
  const tokenLimit = budget ? Number(budget.tokenLimit) : null;
  const costLimitUsd = budget ? Number(budget.costLimitMicrousd) / 1_000_000 : null;
  const totalTokens = Number(usage?.totalTokens ?? 0);
  const estimatedCostUsd = Number(usage?.costMicrousd ?? 0) / 1_000_000;
  const tokenPercent = tokenLimit ? totalTokens / tokenLimit * 100 : 0;
  const costPercent = costLimitUsd ? estimatedCostUsd / costLimitUsd * 100 : 0;
  return json({
    agentId,
    budget: budget ? {
      tokenLimit,
      costLimitUsd,
      hardLimit: budget.hardLimit === 1,
      warningPercent: Number(budget.warningPercent),
      concurrencyLimit: Number(budget.concurrencyLimit),
      updatedAt: budget.updatedAt,
    } : null,
    usage: {
      requests: Number(usage?.requests ?? 0),
      totalTokens,
      estimatedCostUsd,
      reservedTokens: Number(reserved?.tokens ?? 0),
      reservedCostUsd: Number(reserved?.costMicrousd ?? 0) / 1_000_000,
      activeConcurrency: Number(reserved?.activeConcurrency ?? 0),
    },
    utilization: {
      tokenPercent,
      costPercent,
      warning: budget ? Math.max(tokenPercent, costPercent) >= Number(budget.warningPercent) : false,
      exceeded: budget ? tokenPercent >= 100 || costPercent >= 100 : false,
    },
  });
}

export async function updateAgentBudget(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  agentId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  if (auth.organizationRole !== "owner" && auth.organizationRole !== "admin") {
    return json({ error: "Only organization owners and admins can update budgets" }, 403);
  }
  if (!await agentExists(env, auth, agentId)) return json({ error: "Agent not found" }, 404);
  let body: Record<string, unknown>;
  try { body = await request.json() as Record<string, unknown>; } catch { return json({ error: "Invalid JSON body" }, 400); }
  const parsed = parseAgentBudgetInput(body);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const { tokenLimit, costLimitUsd, hardLimit, warningPercent, concurrencyLimit } = parsed.value;
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO agent_budgets
      (id, organization_id, agent_id, token_limit, cost_limit_microusd, hard_limit,
       warning_percent, concurrency_limit, updated_by, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT(organization_id, agent_id) DO UPDATE SET
       token_limit = excluded.token_limit,
       cost_limit_microusd = excluded.cost_limit_microusd,
       hard_limit = excluded.hard_limit,
       warning_percent = excluded.warning_percent,
       concurrency_limit = excluded.concurrency_limit,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).bind(
    crypto.randomUUID(), auth.organizationId, agentId, tokenLimit,
    Math.round(costLimitUsd * 1_000_000), hardLimit ? 1 : 0, warningPercent,
    concurrencyLimit, auth.userId, now,
  ).run();
  return readAgentBudget(env, auth, agentId);
}
