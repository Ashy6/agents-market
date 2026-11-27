import { MODEL_LIST, modelList, type ModelCatalogItem, type ModelId } from "./list";
export type { ModelId } from "./list";

export type AgentConfig = {
  id: string;
  name: string;
  modelId: ModelId | (string & {});
  systemPrompt: string;
  temperature: number;
  category: string;
  editable?: boolean;
};

export function classifyAgent(name: string, modelId: string, systemPrompt = ""): string {
  const text = `${name} ${modelId} ${systemPrompt}`.toLowerCase();
  if (/产品|需求|prd|product/.test(text)) return "产品与规划";
  if (/代码|开发|前端|后端|测试|工程|code|engineer|debug/.test(text)) return "研发与测试";
  if (/设计|绘画|视觉|ui|ux|image|seedream/.test(text)) return "设计与创意";
  if (/数学|逻辑|推理|math|reason/.test(text)) return "分析与推理";
  if (/写作|语言|翻译|文案|writer|language/.test(text)) return "内容与语言";
  if (/老师|教学|教育|辅导|teacher|tutor/.test(text)) return "教育与培训";
  return "通用协作";
}

const BASE_AGENT_LIST: AgentConfig[] = [...modelList]
  .sort((a, b) => {
    const aRank = a.provider === "volcengine" ? 0 : 1;
    const bRank = b.provider === "volcengine" ? 0 : 1;
    if (aRank !== bRank) return aRank - bRank;
    return a.id - b.id;
  })
  .map((m) => ({
    id: `${m.modelId}-${m.id}`,
    name: m.defaultAgent.name,
    modelId: m.modelId,
    systemPrompt: m.defaultAgent.systemPrompt,
    temperature: m.defaultAgent.temperature,
    category: classifyAgent(m.defaultAgent.name, m.modelId, m.defaultAgent.systemPrompt),
    editable: false,
  }));

type ScopedAgentConfig = AgentConfig & { organizationId?: string };

const CUSTOM_AGENT_LIST: ScopedAgentConfig[] = [];

type AgentStoreEnv = {
  DB?: D1Database;
};

type AgentStoreScope = {
  organizationId?: string;
  userId?: string;
};

type D1AgentRow = {
  id: string;
  name: string;
  model_id: string;
  system_prompt: string;
  temperature: number;
};

function fromD1Row(row: D1AgentRow): AgentConfig {
  return {
    id: row.id,
    name: row.name,
    modelId: row.model_id,
    systemPrompt: row.system_prompt,
    temperature: row.temperature,
    category: classifyAgent(row.name, row.model_id, row.system_prompt),
    editable: true,
  };
}

export const AGENT_LIST: AgentConfig[] = BASE_AGENT_LIST;

export async function getAgentById(
  agentId: string,
  env: AgentStoreEnv = {},
  scope: AgentStoreScope = {},
): Promise<AgentConfig | undefined> {
  const builtIn = BASE_AGENT_LIST.find((a) => a.id === agentId);
  if (builtIn) return builtIn;

  if (!env.DB) {
    return CUSTOM_AGENT_LIST.find(
      (agent) => agent.id === agentId &&
        (!agent.organizationId || agent.organizationId === scope.organizationId),
    );
  }

  const row = await env.DB.prepare(
    `SELECT a.id, a.name, r.model_id, r.system_prompt, r.temperature
       FROM agents a
       JOIN agent_revisions r ON r.id = a.current_revision_id
      WHERE a.id = ?1 AND a.status = 'active'
        AND (a.organization_id IS NULL OR a.visibility = 'public' OR a.organization_id = ?2)
      LIMIT 1`,
  ).bind(agentId, scope.organizationId ?? "").first<D1AgentRow>();
  return row ? fromD1Row(row) : undefined;
}

export function getModelByModelId(modelId: string): ModelCatalogItem | undefined {
  return MODEL_LIST.find((m) => m.modelId === modelId);
}

export function listAvailableModelIds(): string {
  return MODEL_LIST.map((m) => m.modelId).join(", ");
}

export async function listAgents(
  env: AgentStoreEnv = {},
  scope: AgentStoreScope = {},
): Promise<AgentConfig[]> {
  if (!env.DB) {
    return [
      ...BASE_AGENT_LIST,
      ...CUSTOM_AGENT_LIST.filter(
        (agent) => !agent.organizationId || agent.organizationId === scope.organizationId,
      ),
    ];
  }

  const result = await env.DB.prepare(
    `SELECT a.id, a.name, r.model_id, r.system_prompt, r.temperature
       FROM agents a
       JOIN agent_revisions r ON r.id = a.current_revision_id
      WHERE a.status = 'active'
        AND (a.organization_id IS NULL OR a.visibility = 'public' OR a.organization_id = ?1)
      ORDER BY a.created_at DESC`,
  ).bind(scope.organizationId ?? "").all<D1AgentRow>();
  return [...BASE_AGENT_LIST, ...result.results.map(fromD1Row)];
}

export async function createAgent(input: {
  name: string;
  modelId: string;
  systemPrompt: string;
  temperature?: number;
}, env: AgentStoreEnv = {}, scope: AgentStoreScope = {}): Promise<AgentConfig> {
  const name = input.name.trim();
  if (!name) throw new Error("Invalid name");

  const modelId = input.modelId.trim();
  if (!modelId) throw new Error("Invalid modelId");

  const exists = MODEL_LIST.some((m) => m.modelId === modelId);
  if (!exists) throw new Error("Unknown modelId");

  const systemPrompt = input.systemPrompt.trim();
  if (!systemPrompt) throw new Error("Invalid systemPrompt");

  const rawTemperature = input.temperature;
  const temperature =
    typeof rawTemperature === "number" && !Number.isNaN(rawTemperature)
      ? Math.max(0, Math.min(2, rawTemperature))
      : 0.7;

  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

  const agent: AgentConfig = {
    id, name, modelId, systemPrompt, temperature,
    category: classifyAgent(name, modelId, systemPrompt),
    editable: true,
  };

  if (env.DB) {
    const revisionId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO agents
          (id, organization_id, slug, name, status, visibility, current_revision_id, created_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'active', 'private', NULL, ?5, ?6, ?6)`,
      ).bind(id, scope.organizationId ?? null, id, name, scope.userId ?? null, createdAt),
      env.DB.prepare(
        `INSERT INTO agent_revisions
          (id, agent_id, revision_no, model_id, system_prompt, temperature, capabilities_json, created_at)
         VALUES (?1, ?2, 1, ?3, ?4, ?5, '{}', ?6)`,
      ).bind(revisionId, id, modelId, systemPrompt, temperature, createdAt),
      env.DB.prepare(
        `UPDATE agents SET current_revision_id = ?1, updated_at = ?2 WHERE id = ?3`,
      ).bind(revisionId, createdAt, id),
    ]);
    return agent;
  }

  CUSTOM_AGENT_LIST.unshift({ ...agent, organizationId: scope.organizationId });
  return agent;
}

function normalizeAgentInput(input: {
  name: string;
  modelId: string;
  systemPrompt: string;
  temperature?: number;
}) {
  const name = input.name.trim();
  if (!name) throw new Error("Invalid name");
  const modelId = input.modelId.trim();
  if (!modelId) throw new Error("Invalid modelId");
  if (!MODEL_LIST.some((model) => model.modelId === modelId)) throw new Error("Unknown modelId");
  const systemPrompt = input.systemPrompt.trim();
  if (!systemPrompt) throw new Error("Invalid systemPrompt");
  const temperature = typeof input.temperature === "number" && Number.isFinite(input.temperature)
    ? Math.max(0, Math.min(2, input.temperature))
    : 0.7;
  return { name, modelId, systemPrompt, temperature };
}

export async function updateAgent(
  agentId: string,
  input: { name: string; modelId: string; systemPrompt: string; temperature?: number },
  env: AgentStoreEnv = {},
  scope: AgentStoreScope = {},
): Promise<AgentConfig> {
  if (BASE_AGENT_LIST.some((agent) => agent.id === agentId)) throw new Error("Built-in Agent cannot be edited");
  const value = normalizeAgentInput(input);
  if (!env.DB) {
    const index = CUSTOM_AGENT_LIST.findIndex(
      (agent) => agent.id === agentId && (!agent.organizationId || agent.organizationId === scope.organizationId),
    );
    if (index < 0) throw new Error("Agent not found");
    const updated = {
      ...CUSTOM_AGENT_LIST[index],
      ...value,
      category: classifyAgent(value.name, value.modelId, value.systemPrompt),
      editable: true,
    };
    CUSTOM_AGENT_LIST[index] = updated;
    return updated;
  }
  const owned = await env.DB.prepare(
    `SELECT id FROM agents WHERE id = ?1 AND organization_id = ?2 AND status = 'active'`,
  ).bind(agentId, scope.organizationId ?? "").first<{ id: string }>();
  if (!owned) throw new Error("Agent not found");
  const revisionId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO agent_revisions
        (id, agent_id, revision_no, model_id, system_prompt, temperature,
         capabilities_json, created_by, created_at)
       SELECT ?1, ?2, COALESCE(MAX(revision_no), 0) + 1, ?3, ?4, ?5, '{}', ?6, ?7
         FROM agent_revisions WHERE agent_id = ?2`,
    ).bind(
      revisionId, agentId, value.modelId, value.systemPrompt, value.temperature,
      scope.userId ?? null, now,
    ),
    env.DB.prepare(
      `UPDATE agents SET name = ?1, current_revision_id = ?2, updated_at = ?3
        WHERE id = ?4 AND organization_id = ?5 AND status = 'active'`,
    ).bind(value.name, revisionId, now, agentId, scope.organizationId ?? ""),
  ]);
  return {
    id: agentId,
    ...value,
    category: classifyAgent(value.name, value.modelId, value.systemPrompt),
    editable: true,
  };
}

export async function deleteAgent(
  agentId: string,
  env: AgentStoreEnv = {},
  scope: AgentStoreScope = {},
): Promise<void> {
  if (BASE_AGENT_LIST.some((agent) => agent.id === agentId)) throw new Error("Built-in Agent cannot be deleted");
  if (!env.DB) {
    const index = CUSTOM_AGENT_LIST.findIndex(
      (agent) => agent.id === agentId && (!agent.organizationId || agent.organizationId === scope.organizationId),
    );
    if (index < 0) throw new Error("Agent not found");
    CUSTOM_AGENT_LIST.splice(index, 1);
    return;
  }
  const owned = await env.DB.prepare(
    `SELECT id FROM agents WHERE id = ?1 AND organization_id = ?2 AND status = 'active'`,
  ).bind(agentId, scope.organizationId ?? "").first<{ id: string }>();
  if (!owned) throw new Error("Agent not found");
  const assignment = await env.DB.prepare(
    `SELECT 1 AS found FROM room_agent_assignments
      WHERE agent_id = ?1 AND active = 1 LIMIT 1`,
  ).bind(agentId).first<{ found: number }>();
  if (assignment) throw new Error("Agent is in an active room; remove it from the room first");
  await env.DB.prepare(
    `UPDATE agents SET status = 'disabled', updated_at = ?1
      WHERE id = ?2 AND organization_id = ?3`,
  ).bind(new Date().toISOString(), agentId, scope.organizationId ?? "").run();
}
