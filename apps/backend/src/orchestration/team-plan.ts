import type { Env } from "../api";
import type { UserAuthContext } from "../auth";
import { createAgent, listAgents, type AgentConfig } from "../data/agents";
import { scoreAgentForRole } from "./assignments";

const ROLE_DEFINITIONS = [
  { role: "product-manager", name: "产品经理 Agent", prompt: "负责澄清目标、边界、用户故事、验收标准并产出结构化 PRD。" },
  { role: "tech-lead", name: "技术负责人 Agent", prompt: "负责架构、技术选型、接口契约、风险控制，并协调前后端实现。" },
  { role: "independent-reviewer", name: "独立审查 Agent", prompt: "作为独立第三方进行方案与交付轮询审查，明确问题、证据、严重度和是否通过。" },
  { role: "frontend-engineer", name: "前端工程师 Agent", prompt: "负责前端架构、交互实现、可访问性、状态管理和前端测试。" },
  { role: "backend-engineer", name: "后端工程师 Agent", prompt: "负责 API、数据模型、并发一致性、安全、可观测性和后端测试。" },
  { role: "qa-engineer", name: "测试工程师 Agent", prompt: "负责测试策略、集成测试、回归测试、缺陷复现和发布质量门禁。" },
] as const;

type TeamPlanRequest = {
  requirement?: unknown;
  createMissing?: unknown;
  modelId?: unknown;
};

function response(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function marker(role: string): string {
  return `角色标识：${role}`;
}

export async function planAgentTeam(
  request: Request,
  env: Env,
  auth: UserAuthContext,
): Promise<Response> {
  let body: TeamPlanRequest;
  try { body = await request.json() as TeamPlanRequest; } catch {
    return response({ error: "Request body must be valid JSON" }, 400);
  }
  const requirement = typeof body.requirement === "string" ? body.requirement.trim() : "";
  if (!requirement) return response({ error: "requirement is required" }, 400);
  if (requirement.length > 20_000) return response({ error: "requirement is too long" }, 413);
  const createMissing = body.createMissing === true;
  if (createMissing && auth.organizationRole === "viewer") {
    return response({ error: "Viewer role cannot create missing Agents" }, 403);
  }
  const modelId = typeof body.modelId === "string" && body.modelId.trim()
    ? body.modelId.trim()
    : "gpt-4o-mini";
  let agents = await listAgents(env, { organizationId: auth.organizationId });
  const used = new Set<string>();
  const roles: Array<{ role: string; agent: AgentConfig; created: boolean }> = [];

  for (const definition of ROLE_DEFINITIONS) {
    let agent = agents.find((candidate) =>
      !used.has(candidate.id) && candidate.systemPrompt.includes(marker(definition.role))
    );
    let created = false;
    if (!agent && createMissing) {
      agent = await createAgent({
        name: definition.name,
        modelId,
        systemPrompt: `${marker(definition.role)}\n${definition.prompt}\n你必须基于上游已确认制品工作；发现冲突时停止并提交打回理由，不得静默改写上游决策。`,
        temperature: definition.role === "independent-reviewer" ? 0.1 : 0.3,
      }, env, { organizationId: auth.organizationId, userId: auth.userId });
      agents = [agent, ...agents];
      created = true;
    }
    if (!agent) {
      agent = [...agents]
        .filter((candidate) => !used.has(candidate.id))
        .sort((left, right) => scoreAgentForRole(right, definition.role) - scoreAgentForRole(left, definition.role))[0]
        ?? agents[0];
    }
    if (!agent) return response({ error: "No Agent or model is available for team planning" }, 409);
    used.add(agent.id);
    roles.push({ role: definition.role, agent, created });
  }

  return response({
    requirement,
    roles,
    agentIds: roles.map((item) => item.agent.id),
    summary: {
      childAgentCount: roles.length,
      createdCount: roles.filter((item) => item.created).length,
      reusedCount: roles.filter((item) => !item.created).length,
      categories: [...new Set(roles.map((item) => item.agent.category))],
    },
  }, createMissing ? 201 : 200);
}
