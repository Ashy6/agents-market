export type WorkflowNodeKind = "task" | "approval" | "review" | "merge";
export type WorkflowConditionOperator = "equals" | "not_equals" | "exists" | "not_exists";
export type WorkflowConditionValue = string | number | boolean | null;

export type WorkflowCondition = {
  sourceNodeKey: string;
  path?: string;
  operator: WorkflowConditionOperator;
  value?: WorkflowConditionValue;
};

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
  optional?: boolean;
  tokenBudget?: number;
  costBudgetUsd?: number;
  position?: { x: number; y: number };
  condition?: WorkflowCondition;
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
  if (!graph || typeof graph !== "object") throw new Error("Workflow graph is required");
  if (typeof graph.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(graph.id)) {
    throw new Error("Workflow id must contain 1-64 letters, numbers, underscores or hyphens");
  }
  if (typeof graph.name !== "string" || graph.name.trim().length < 1 || graph.name.length > 120) {
    throw new Error("Workflow name must contain 1-120 characters");
  }
  if (!Number.isInteger(graph.version) || graph.version < 1) throw new Error("Workflow version must be a positive integer");
  if (!Array.isArray(graph.nodes) || graph.nodes.length < 1 || graph.nodes.length > 30) {
    throw new Error("Workflow must contain 1-30 nodes");
  }
  for (const node of graph.nodes) {
    if (!node || typeof node !== "object") throw new Error("Workflow nodes must be objects");
    if (typeof node.key !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(node.key)) {
      throw new Error("Node keys must contain 1-64 letters, numbers, underscores or hyphens and start with a letter");
    }
    if (typeof node.name !== "string" || node.name.trim().length < 1 || node.name.length > 120) {
      throw new Error(`Node ${node.key} name must contain 1-120 characters`);
    }
    if (!["task", "approval", "review", "merge"].includes(node.kind)) throw new Error(`Invalid node kind: ${node.key}`);
    if (typeof node.agentRole !== "string" || node.agentRole.length < 1 || node.agentRole.length > 80) {
      throw new Error(`Node ${node.key} agentRole is required`);
    }
    if (!Array.isArray(node.dependencies) || !Array.isArray(node.rollbackTargets)) {
      throw new Error(`Node ${node.key} dependencies and rollbackTargets must be arrays`);
    }
    if ((node.kind === "approval" || node.kind === "review") && node.rollbackTargets.length < 1) {
      throw new Error(`Node ${node.key} requires at least one rollback target`);
    }
    if (!Number.isFinite(node.weight) || node.weight <= 0 || node.weight > 1000) {
      throw new Error("Workflow node weights must be positive and at most 1000");
    }
    if (node.parallelGroup !== undefined && (typeof node.parallelGroup !== "string" || node.parallelGroup.length > 64)) {
      throw new Error(`Node ${node.key} parallelGroup must be at most 64 characters`);
    }
    if (node.kind === "review" && node.maxReviewRounds !== undefined &&
      (!Number.isInteger(node.maxReviewRounds) || node.maxReviewRounds < 1 || node.maxReviewRounds > 10)) {
      throw new Error(`Node ${node.key} maxReviewRounds must be an integer from 1 to 10`);
    }
    if (node.optional !== undefined && typeof node.optional !== "boolean") {
      throw new Error(`Node ${node.key} optional must be boolean`);
    }
    if (node.tokenBudget !== undefined && (!Number.isInteger(node.tokenBudget) || node.tokenBudget < 128 || node.tokenBudget > 1_000_000)) {
      throw new Error(`Node ${node.key} tokenBudget must be an integer from 128 to 1000000`);
    }
    if (node.costBudgetUsd !== undefined &&
      (typeof node.costBudgetUsd !== "number" || !Number.isFinite(node.costBudgetUsd) || node.costBudgetUsd <= 0 || node.costBudgetUsd > 10000)) {
      throw new Error(`Node ${node.key} costBudgetUsd must be greater than 0 and at most 10000`);
    }
    if (node.position !== undefined && (
      !node.position || typeof node.position !== "object" ||
      typeof node.position.x !== "number" || !Number.isFinite(node.position.x) || node.position.x < 0 || node.position.x > 5000 ||
      typeof node.position.y !== "number" || !Number.isFinite(node.position.y) || node.position.y < 0 || node.position.y > 5000
    )) {
      throw new Error(`Node ${node.key} position must contain finite x/y coordinates from 0 to 5000`);
    }
    if (node.condition !== undefined) {
      if (!node.condition || typeof node.condition !== "object") throw new Error(`Node ${node.key} condition must be an object`);
      if (typeof node.condition.sourceNodeKey !== "string") throw new Error(`Node ${node.key} condition sourceNodeKey is required`);
      if (!["equals", "not_equals", "exists", "not_exists"].includes(node.condition.operator)) {
        throw new Error(`Node ${node.key} condition operator is invalid`);
      }
      if (node.condition.path !== undefined &&
        (typeof node.condition.path !== "string" || !/^[a-zA-Z0-9_.-]{1,160}$/.test(node.condition.path))) {
        throw new Error(`Node ${node.key} condition path is invalid`);
      }
      if ((node.condition.operator === "equals" || node.condition.operator === "not_equals") && !("value" in node.condition)) {
        throw new Error(`Node ${node.key} condition value is required`);
      }
      if (node.condition.value !== undefined && node.condition.value !== null &&
        !["string", "number", "boolean"].includes(typeof node.condition.value)) {
        throw new Error(`Node ${node.key} condition value must be a string, number, boolean, or null`);
      }
    }
  }
  const byKey = new Map(graph.nodes.map((node) => [node.key, node]));
  if (byKey.size !== graph.nodes.length) throw new Error("Workflow node keys must be unique");

  for (const node of graph.nodes) {
    for (const dependency of node.dependencies) {
      if (!byKey.has(dependency)) throw new Error(`Unknown dependency: ${dependency}`);
      if (dependency === node.key) throw new Error(`Node cannot depend on itself: ${node.key}`);
    }
    for (const target of node.rollbackTargets) {
      if (!byKey.has(target)) throw new Error(`Unknown rollback target: ${target}`);
    }
    if (node.condition && !byKey.has(node.condition.sourceNodeKey)) {
      throw new Error(`Unknown condition source: ${node.condition.sourceNodeKey}`);
    }
  }

  const isAncestor = (node: WorkflowNodeDefinition, candidate: string): boolean => {
    const queue = [...node.dependencies];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const key = queue.shift()!;
      if (key === candidate) return true;
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push(...(byKey.get(key)?.dependencies ?? []));
    }
    return false;
  };
  for (const node of graph.nodes) {
    if (node.kind !== "approval" && node.kind !== "review") continue;
    for (const target of node.rollbackTargets) {
      if (!isAncestor(node, target)) throw new Error(`Rollback target ${target} must be an ancestor of ${node.key}`);
    }
  }
  for (const node of graph.nodes) {
    if (node.condition && !isAncestor(node, node.condition.sourceNodeKey)) {
      throw new Error(`Condition source ${node.condition.sourceNodeKey} must be an ancestor of ${node.key}`);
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

export function getWorkflowLevels(graph: WorkflowGraph): WorkflowNodeDefinition[][] {
  validateWorkflowGraph(graph);
  const completed = new Set<string>();
  const remaining = new Map(graph.nodes.map((node) => [node.key, node]));
  const levels: WorkflowNodeDefinition[][] = [];
  while (remaining.size > 0) {
    const level = graph.nodes.filter((node) => remaining.has(node.key) && node.dependencies.every((key) => completed.has(key)));
    if (level.length === 0) throw new Error("Workflow graph must be acyclic");
    levels.push(level);
    for (const node of level) {
      completed.add(node.key);
      remaining.delete(node.key);
    }
  }
  return levels;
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

export function evaluateWorkflowCondition(condition: WorkflowCondition, sourceOutput: unknown): boolean {
  let actual = sourceOutput;
  if (condition.path) {
    for (const segment of condition.path.split(".")) {
      if (actual === null || typeof actual !== "object" || !(segment in actual)) {
        actual = undefined;
        break;
      }
      actual = (actual as Record<string, unknown>)[segment];
    }
  }
  if (condition.operator === "exists") return actual !== undefined;
  if (condition.operator === "not_exists") return actual === undefined;
  const equal = Object.is(actual, condition.value) ||
    (typeof actual === "object" && typeof condition.value === "object" &&
      JSON.stringify(actual) === JSON.stringify(condition.value));
  return condition.operator === "equals" ? equal : !equal;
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
