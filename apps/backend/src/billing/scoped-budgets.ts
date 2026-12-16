import type { Env } from "../api";
import type { UserAuthContext } from "../auth";

export type BudgetScope = "project" | "workflow";

type ScopeAccess = {
  scopeId: string;
  projectId: string;
  organizationId: string;
};

export type ScopedBudgetInput = {
  tokenLimit: number;
  costLimitUsd: number;
  hardLimit: boolean;
  warningPercent: number;
};

export function parseScopedBudgetInput(body: Record<string, unknown>):
  | { ok: true; value: ScopedBudgetInput }
  | { ok: false; error: string } {
  const tokenLimit = body.tokenLimit;
  const costLimitUsd = body.costLimitUsd;
  const hardLimit = body.hardLimit;
  const warningPercent = body.warningPercent ?? 80;
  if (!Number.isInteger(tokenLimit) || Number(tokenLimit) < 1 || Number(tokenLimit) > 1_000_000_000) {
    return { ok: false, error: "tokenLimit must be an integer from 1 to 1,000,000,000" };
  }
  if (typeof costLimitUsd !== "number" || !Number.isFinite(costLimitUsd) || costLimitUsd <= 0 || costLimitUsd > 1_000_000) {
    return { ok: false, error: "costLimitUsd must be greater than 0 and at most 1,000,000" };
  }
  if (typeof hardLimit !== "boolean") return { ok: false, error: "hardLimit must be boolean" };
  if (!Number.isInteger(warningPercent) || Number(warningPercent) < 1 || Number(warningPercent) > 100) {
    return { ok: false, error: "warningPercent must be an integer from 1 to 100" };
  }
  return {
    ok: true,
    value: {
      tokenLimit: Number(tokenLimit),
      costLimitUsd,
      hardLimit,
      warningPercent: Number(warningPercent),
    },
  };
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function access(
  env: Env,
  auth: UserAuthContext,
  scope: BudgetScope,
  scopeId: string,
): Promise<ScopeAccess | null> {
  if (!env.DB) return null;
  if (scope === "project") {
    return env.DB.prepare(
      `SELECT id AS scopeId, id AS projectId, organization_id AS organizationId
         FROM projects WHERE id = ?1 AND organization_id = ?2`,
    ).bind(scopeId, auth.organizationId).first<ScopeAccess>();
  }
  return env.DB.prepare(
    `SELECT wr.id AS scopeId, project.id AS projectId, project.organization_id AS organizationId
       FROM workflow_runs wr
       JOIN project_rooms room ON room.id = wr.room_id
       JOIN projects project ON project.id = room.project_id
      WHERE wr.id = ?1 AND project.organization_id = ?2`,
  ).bind(scopeId, auth.organizationId).first<ScopeAccess>();
}

export async function readScopedBudget(
  env: Env,
  auth: UserAuthContext,
  scope: BudgetScope,
  scopeId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  const allowed = await access(env, auth, scope, scopeId);
  if (!allowed) return json({ error: `${scope} not found` }, 404);
  const usageWhere = scope === "project" ? "project_id = ?1" : "workflow_run_id = ?1";
  const reservationWhere = scope === "project" ? "project_id = ?1" : "workflow_run_id = ?1";
  const now = new Date().toISOString();
  const [budget, usage, reserved] = await Promise.all([
    env.DB.prepare(
      `SELECT token_limit AS tokenLimit, cost_limit_microusd AS costLimitMicrousd,
              hard_limit AS hardLimit, warning_percent AS warningPercent, updated_at AS updatedAt
         FROM scoped_budgets WHERE scope_type = ?1 AND scope_id = ?2`,
    ).bind(scope, scopeId).first<{
      tokenLimit: number; costLimitMicrousd: number; hardLimit: number; warningPercent: number; updatedAt: string;
    }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS totalTokens,
              COALESCE(SUM(estimated_cost_microusd), 0) AS costMicrousd
         FROM gateway_usage_events WHERE ${usageWhere}`,
    ).bind(scopeId).first<{ requests: number; totalTokens: number; costMicrousd: number }>(),
    env.DB.prepare(
      `SELECT COALESCE(SUM(reserved_tokens), 0) AS tokens,
              COALESCE(SUM(reserved_cost_microusd), 0) AS costMicrousd
         FROM gateway_budget_reservations WHERE ${reservationWhere} AND expires_at > ?2`,
    ).bind(scopeId, now).first<{ tokens: number; costMicrousd: number }>(),
  ]);
  const tokenLimit = budget ? Number(budget.tokenLimit) : null;
  const costLimitUsd = budget ? Number(budget.costLimitMicrousd) / 1_000_000 : null;
  const totalTokens = Number(usage?.totalTokens ?? 0);
  const estimatedCostUsd = Number(usage?.costMicrousd ?? 0) / 1_000_000;
  const tokenPercent = tokenLimit ? totalTokens / tokenLimit * 100 : 0;
  const costPercent = costLimitUsd ? estimatedCostUsd / costLimitUsd * 100 : 0;
  return json({
    scope,
    scopeId,
    budget: budget ? {
      tokenLimit,
      costLimitUsd,
      hardLimit: budget.hardLimit === 1,
      warningPercent: Number(budget.warningPercent),
      updatedAt: budget.updatedAt,
    } : null,
    usage: {
      requests: Number(usage?.requests ?? 0),
      totalTokens,
      estimatedCostUsd,
      reservedTokens: Number(reserved?.tokens ?? 0),
      reservedCostUsd: Number(reserved?.costMicrousd ?? 0) / 1_000_000,
    },
    utilization: {
      tokenPercent,
      costPercent,
      warning: budget ? Math.max(tokenPercent, costPercent) >= Number(budget.warningPercent) : false,
      exceeded: budget ? tokenPercent >= 100 || costPercent >= 100 : false,
    },
  });
}

export async function updateScopedBudget(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  scope: BudgetScope,
  scopeId: string,
): Promise<Response> {
  if (!env.DB) return json({ error: "D1 binding DB is required" }, 503);
  if (auth.organizationRole !== "owner" && auth.organizationRole !== "admin") {
    return json({ error: "Only organization owners and admins can update budgets" }, 403);
  }
  const allowed = await access(env, auth, scope, scopeId);
  if (!allowed) return json({ error: `${scope} not found` }, 404);
  let body: Record<string, unknown>;
  try { body = await request.json() as Record<string, unknown>; } catch { return json({ error: "Invalid JSON body" }, 400); }
  const parsed = parseScopedBudgetInput(body);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const { tokenLimit, costLimitUsd, hardLimit, warningPercent } = parsed.value;
  if (env.AUTH_MODE==="guest" && !hardLimit) return json({error:"免费工作区不能关闭预算保护"},400);
  const now = new Date().toISOString();
  const statements = [
    env.DB.prepare(
      `INSERT INTO scoped_budgets
        (id, scope_type, scope_id, token_limit, cost_limit_microusd, hard_limit,
         warning_percent, updated_by, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(scope_type, scope_id) DO UPDATE SET
         token_limit = excluded.token_limit,
         cost_limit_microusd = excluded.cost_limit_microusd,
         hard_limit = excluded.hard_limit,
         warning_percent = excluded.warning_percent,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    ).bind(
      crypto.randomUUID(), scope, scopeId, tokenLimit, Math.round(costLimitUsd * 1_000_000),
      hardLimit ? 1 : 0, warningPercent, auth.userId, now,
    ),
  ];
  if (scope === "workflow") statements.push(
    env.DB.prepare(
      `INSERT INTO workflow_events
        (id, workflow_run_id, sequence_no, event_type, actor_type, actor_id, payload_json, created_at)
       SELECT ?1, ?2, COALESCE(MAX(sequence_no), 0) + 1, 'budget.updated', 'user', ?3, ?4, ?5
         FROM workflow_events WHERE workflow_run_id = ?2`,
    ).bind(
      crypto.randomUUID(), scopeId, auth.userId,
      JSON.stringify({ tokenLimit, costLimitUsd, hardLimit, warningPercent }), now,
    ),
  );
  await env.DB.batch(statements);
  return readScopedBudget(env, auth, scope, scopeId);
}
