import type { AgentConfig } from "../data/agents";
import type { WorkflowGraph, WorkflowNodeDefinition } from "./software-development";

export type AssignableAgent = AgentConfig & { workflowOrder: number };

export type WorkflowNodeAssignment = {
  nodeKey: string;
  agentRole: string;
  agentId: string;
};

const ROLE_HINTS: Record<string, string[]> = {
  "product-manager": ["产品", "需求", "prd", "product", "规划"],
  "tech-lead": ["架构", "技术", "工程", "代码", "推理", "lead", "architect"],
  "independent-reviewer": ["审查", "测试", "质量", "分析", "推理", "review", "qa"],
  "frontend-engineer": ["前端", "ui", "ux", "网页", "代码", "开发", "frontend"],
  "backend-engineer": ["后端", "接口", "数据库", "代码", "开发", "backend"],
  "qa-engineer": ["测试", "质量", "调试", "分析", "qa", "test", "debug"],
};

export function scoreAgentForRole(agent: AgentConfig, role: string): number {
  if (agent.systemPrompt.startsWith("角色标识："+role+"\n")) return 1000;
  const text = `${agent.name} ${agent.category} ${agent.systemPrompt}`.toLowerCase();
  return (ROLE_HINTS[role] ?? [role]).reduce(
    (score, hint) => score + (text.includes(hint.toLowerCase()) ? 10 : 0),
    0,
  );
}

function selectAgent(
  node: WorkflowNodeDefinition,
  agents: AssignableAgent[],
  usedInParallelGroup: ReadonlySet<string>,
): AssignableAgent {
  return [...agents].sort((left, right) => {
    const leftUnused = usedInParallelGroup.has(left.id) ? 0 : 1;
    const rightUnused = usedInParallelGroup.has(right.id) ? 0 : 1;
    if (leftUnused !== rightUnused) return rightUnused - leftUnused;
    const scoreDiff = scoreAgentForRole(right, node.agentRole) - scoreAgentForRole(left, node.agentRole);
    return scoreDiff || left.workflowOrder - right.workflowOrder || left.id.localeCompare(right.id);
  })[0];
}

export function assignAgentsToWorkflow(
  graph: WorkflowGraph,
  agents: AssignableAgent[],
): WorkflowNodeAssignment[] {
  if (agents.length === 0) throw new Error("At least one active room Agent is required");
  const usedByParallelGroup = new Map<string, Set<string>>();
  const assignments: WorkflowNodeAssignment[] = [];
  for (const node of graph.nodes) {
    if (node.kind === "approval" || node.agentRole === "owner") continue;
    const group = node.parallelGroup;
    const used = group ? (usedByParallelGroup.get(group) ?? new Set<string>()) : new Set<string>();
    const agent = selectAgent(node, agents, used);
    if (graph.id.startsWith("plan-") && !agent.systemPrompt.startsWith("角色标识："+node.agentRole+"\n")) {
      throw new Error("缺少已确认的角色："+node.agentRole);
    }
    assignments.push({ nodeKey: node.key, agentRole: node.agentRole, agentId: agent.id });
    if (group) {
      used.add(agent.id);
      usedByParallelGroup.set(group, used);
    }
  }
  return assignments;
}
