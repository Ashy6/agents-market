import { MODEL_LIST, modelList, type ModelCatalogItem, type ModelId } from "./list";
export type { ModelId } from "./list";

export type AgentConfig = {
  id: string;
  name: string;
  modelId: ModelId | (string & {});
  systemPrompt: string;
  temperature: number;
};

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

  const agent: AgentConfig = { id, name, modelId, systemPrompt, temperature };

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
