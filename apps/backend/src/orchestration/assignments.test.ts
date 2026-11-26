import { describe, expect, test } from "@jest/globals";
import { assignAgentsToWorkflow, type AssignableAgent } from "./assignments";
import { SOFTWARE_DEVELOPMENT_WORKFLOW } from "./software-development";

const agents: AssignableAgent[] = [
  { id: "pm", name: "产品经理", modelId: "gpt-4o-mini", systemPrompt: "负责需求和 PRD", temperature: 0.2, category: "产品与规划", workflowOrder: 0 },
  { id: "frontend", name: "前端工程师", modelId: "gpt-4o-mini", systemPrompt: "负责 UI 前端代码", temperature: 0.2, category: "研发与测试", workflowOrder: 1 },
  { id: "backend", name: "后端工程师", modelId: "gpt-4o-mini", systemPrompt: "负责 API 数据库后端代码", temperature: 0.2, category: "研发与测试", workflowOrder: 2 },
  { id: "reviewer", name: "质量审查", modelId: "gpt-4o-mini", systemPrompt: "负责测试和独立审查", temperature: 0.1, category: "分析与推理", workflowOrder: 3 },
];

describe("workflow Agent assignments", () => {
  test("does not assign owner approval nodes to child Agents", () => {
    const assignments = assignAgentsToWorkflow(SOFTWARE_DEVELOPMENT_WORKFLOW, agents);
    expect(assignments.map((item) => item.nodeKey)).not.toContain("prd_approval");
    expect(assignments.map((item) => item.nodeKey)).not.toContain("owner_acceptance");
  });

  test("uses distinct Agents for parallel branches when possible", () => {
    const assignments = assignAgentsToWorkflow(SOFTWARE_DEVELOPMENT_WORKFLOW, agents);
    const frontend = assignments.find((item) => item.nodeKey === "frontend");
    const backend = assignments.find((item) => item.nodeKey === "backend");
    expect(frontend?.agentId).toBe("frontend");
    expect(backend?.agentId).toBe("backend");
    expect(frontend?.agentId).not.toBe(backend?.agentId);
  });

  test("falls back deterministically when the room has one Agent", () => {
    const assignments = assignAgentsToWorkflow(SOFTWARE_DEVELOPMENT_WORKFLOW, [agents[0]]);
    expect(assignments.every((item) => item.agentId === "pm")).toBe(true);
  });
});
