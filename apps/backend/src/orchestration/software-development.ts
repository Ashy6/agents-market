export type WorkflowNodeKind = "task" | "approval" | "review" | "merge";

export type WorkflowNodeDefinition = {
  key: string;
  name: string;
  kind: WorkflowNodeKind;
  agentRole: string;
  dependencies: string[];
  rollbackTargets: string[];
  parallelGroup?: string;
  weight: number;
  maxReviewRounds?: number;
};

export type WorkflowGraph = {
  id: string;
  name: string;
  version: number;
  nodes: WorkflowNodeDefinition[];
};

export type NodeStatus =
  | "pending"
  | "ready"
  | "running"
  | "reviewing"
  | "blocked"
  | "succeeded"
  | "failed"
  | "rejected"
  | "cancelled";

export const SOFTWARE_DEVELOPMENT_WORKFLOW: WorkflowGraph = {
  id: "software-development-v1",
  name: "软件项目：PRD → 技术方案 → 并行开发 → 验收",
  version: 1,
  nodes: [
    { key: "prd", name: "产品经理输出 PRD", kind: "task", agentRole: "product-manager", dependencies: [], rollbackTargets: [], weight: 10 },
    { key: "prd_approval", name: "甲方确认 PRD", kind: "approval", agentRole: "owner", dependencies: ["prd"], rollbackTargets: ["prd"], weight: 5 },
    { key: "technical_design", name: "组长输出技术方案与接口契约", kind: "task", agentRole: "tech-lead", dependencies: ["prd_approval"], rollbackTargets: ["prd"], weight: 15 },
    { key: "technical_approval", name: "甲方确认技术方案", kind: "approval", agentRole: "owner", dependencies: ["technical_design"], rollbackTargets: ["technical_design"], weight: 5 },
    { key: "design_review", name: "第三方轮询：方案审查", kind: "review", agentRole: "independent-reviewer", dependencies: ["technical_approval"], rollbackTargets: ["technical_design"], weight: 5, maxReviewRounds: 5 },
    { key: "frontend", name: "前端并行开发", kind: "task", agentRole: "frontend-engineer", dependencies: ["design_review"], rollbackTargets: ["technical_design"], parallelGroup: "implementation", weight: 20 },
    { key: "backend", name: "后端并行开发", kind: "task", agentRole: "backend-engineer", dependencies: ["design_review"], rollbackTargets: ["technical_design"], parallelGroup: "implementation", weight: 20 },
    { key: "integration", name: "联调与集成测试", kind: "merge", agentRole: "qa-engineer", dependencies: ["frontend", "backend"], rollbackTargets: ["frontend", "backend"], weight: 10 },
    { key: "delivery_review", name: "第三方轮询：交付审查", kind: "review", agentRole: "independent-reviewer", dependencies: ["integration"], rollbackTargets: ["frontend", "backend", "integration"], weight: 5, maxReviewRounds: 5 },
    { key: "owner_acceptance", name: "甲方最终验收", kind: "approval", agentRole: "owner", dependencies: ["delivery_review"], rollbackTargets: ["prd", "technical_design", "frontend", "backend", "integration"], weight: 5 },
  ],
};

export function validateWorkflowGraph(graph: WorkflowGraph): void {
  const byKey = new Map(graph.nodes.map((node) => [node.key, node]));
  if (byKey.size !== graph.nodes.length) throw new Error("Workflow node keys must be unique");
  if (graph.nodes.some((node) => node.weight <= 0)) throw new Error("Workflow node weights must be positive");

  for (const node of graph.nodes) {
    for (const dependency of node.dependencies) {
      if (!byKey.has(dependency)) throw new Error(`Unknown dependency: ${dependency}`);
      if (dependency === node.key) throw new Error(`Node cannot depend on itself: ${node.key}`);
    }
    for (const target of node.rollbackTargets) {
      if (!byKey.has(target)) throw new Error(`Unknown rollback target: ${target}`);
    }
  }

  const remaining = new Map(graph.nodes.map((node) => [node.key, node.dependencies.length]));
  const queue = graph.nodes.filter((node) => node.dependencies.length === 0).map((node) => node.key);
  let visited = 0;
  while (queue.length > 0) {
    const key = queue.shift()!;
    visited += 1;
    for (const node of graph.nodes) {
      if (!node.dependencies.includes(key)) continue;
      const count = (remaining.get(node.key) ?? 0) - 1;
      remaining.set(node.key, count);
      if (count === 0) queue.push(node.key);
    }
  }
  if (visited !== graph.nodes.length) throw new Error("Workflow graph must be acyclic");
}

export function getReadyNodeKeys(
  graph: WorkflowGraph,
  statuses: Readonly<Record<string, NodeStatus>>,
): string[] {
  return graph.nodes
    .filter((node) => (statuses[node.key] ?? "pending") === "pending")
    .filter((node) => node.dependencies.every((key) => statuses[key] === "succeeded"))
    .map((node) => node.key);
}

export function calculateWorkflowProgress(
  graph: WorkflowGraph,
  statuses: Readonly<Record<string, NodeStatus>>,
  nodeProgress: Readonly<Record<string, number>> = {},
): number {
  const totalWeight = graph.nodes.reduce((sum, node) => sum + node.weight, 0);
  const completedWeight = graph.nodes.reduce((sum, node) => {
    if (statuses[node.key] === "succeeded") return sum + node.weight;
    if (statuses[node.key] === "running" || statuses[node.key] === "reviewing") {
      const progress = Math.max(0, Math.min(100, nodeProgress[node.key] ?? 0));
      return sum + node.weight * (progress / 100);
    }
    return sum;
  }, 0);
  return Math.round((completedWeight / totalWeight) * 1000) / 10;
}

validateWorkflowGraph(SOFTWARE_DEVELOPMENT_WORKFLOW);
