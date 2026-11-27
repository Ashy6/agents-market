import { describe, expect, test } from "@jest/globals";
import {
  SOFTWARE_DEVELOPMENT_WORKFLOW,
  calculateWorkflowProgress,
  evaluateWorkflowCondition,
  getWorkflowLevels,
  getReadyNodeKeys,
  type NodeStatus,
  validateWorkflowGraph,
} from "./software-development";

describe("software development workflow", () => {
  test("is a valid acyclic graph", () => {
    expect(() => validateWorkflowGraph(SOFTWARE_DEVELOPMENT_WORKFLOW)).not.toThrow();
  });

  test("releases frontend and backend together after design review", () => {
    const statuses: Record<string, NodeStatus> = Object.fromEntries(
      SOFTWARE_DEVELOPMENT_WORKFLOW.nodes.map((node) => [node.key, "pending"]),
    );
    Object.assign(statuses, {
      prd: "succeeded",
      prd_approval: "succeeded",
      technical_design: "succeeded",
      technical_approval: "succeeded",
      design_review: "succeeded",
    });
    expect(getReadyNodeKeys(SOFTWARE_DEVELOPMENT_WORKFLOW, statuses)).toEqual(["frontend", "backend"]);
  });

  test("does not release integration until both parallel branches finish", () => {
    const statuses: Record<string, NodeStatus> = Object.fromEntries(
      SOFTWARE_DEVELOPMENT_WORKFLOW.nodes.map((node) => [node.key, "pending"]),
    );
    Object.assign(statuses, { frontend: "succeeded", backend: "running" });
    expect(getReadyNodeKeys(SOFTWARE_DEVELOPMENT_WORKFLOW, statuses)).not.toContain("integration");
  });

  test("builds serial levels with parallel implementation nodes", () => {
    expect(getWorkflowLevels(SOFTWARE_DEVELOPMENT_WORKFLOW).map((level) => level.map((node) => node.key)))
      .toEqual([
        ["prd"],
        ["prd_approval"],
        ["technical_design"],
        ["technical_approval"],
        ["design_review"],
        ["frontend", "backend"],
        ["integration"],
        ["delivery_review"],
        ["owner_acceptance"],
      ]);
  });

  test("rejects cycles and review nodes without rollback targets", () => {
    expect(() => validateWorkflowGraph({
      id: "cycle",
      name: "cycle",
      version: 1,
      nodes: [
        { key: "a", name: "A", kind: "task", agentRole: "agent", dependencies: ["b"], rollbackTargets: [], weight: 1 },
        { key: "b", name: "B", kind: "task", agentRole: "agent", dependencies: ["a"], rollbackTargets: [], weight: 1 },
      ],
    })).toThrow("acyclic");
    expect(() => validateWorkflowGraph({
      id: "review",
      name: "review",
      version: 1,
      nodes: [
        { key: "review", name: "Review", kind: "review", agentRole: "reviewer", dependencies: [], rollbackTargets: [], weight: 1 },
      ],
    })).toThrow("rollback target");
  });

  test("validates optional node flags", () => {
    const optional = structuredClone(SOFTWARE_DEVELOPMENT_WORKFLOW);
    optional.nodes[0].optional = true;
    expect(() => validateWorkflowGraph(optional)).not.toThrow();
    (optional.nodes[0] as unknown as { optional: string }).optional = "yes";
    expect(() => validateWorkflowGraph(optional)).toThrow("optional must be boolean");
  });

  test("validates persisted canvas positions", () => {
    const positioned = structuredClone(SOFTWARE_DEVELOPMENT_WORKFLOW);
    positioned.nodes[0].position = { x: 120, y: 80 };
    expect(() => validateWorkflowGraph(positioned)).not.toThrow();
    positioned.nodes[0].position = { x: -1, y: 80 };
    expect(() => validateWorkflowGraph(positioned)).toThrow("position");
  });

  test("validates and evaluates ancestor output conditions", () => {
    const conditional = structuredClone(SOFTWARE_DEVELOPMENT_WORKFLOW);
    conditional.nodes.find((node) => node.key === "frontend")!.condition = {
      sourceNodeKey: "technical_design",
      path: "decision.frontend",
      operator: "equals",
      value: true,
    };
    expect(() => validateWorkflowGraph(conditional)).not.toThrow();
    expect(evaluateWorkflowCondition(
      conditional.nodes.find((node) => node.key === "frontend")!.condition!,
      { decision: { frontend: true } },
    )).toBe(true);
    expect(evaluateWorkflowCondition(
      conditional.nodes.find((node) => node.key === "frontend")!.condition!,
      { decision: { frontend: false } },
    )).toBe(false);
  });

  test("rejects condition sources that are not ancestors", () => {
    const conditional = structuredClone(SOFTWARE_DEVELOPMENT_WORKFLOW);
    conditional.nodes.find((node) => node.key === "frontend")!.condition = {
      sourceNodeKey: "backend",
      operator: "exists",
    };
    expect(() => validateWorkflowGraph(conditional)).toThrow("must be an ancestor");
  });

  test("calculates weighted progress", () => {
    const progress = calculateWorkflowProgress(
      SOFTWARE_DEVELOPMENT_WORKFLOW,
      { prd: "succeeded", technical_design: "running" },
      { technical_design: 50 },
    );
    expect(progress).toBe(17.5);
  });
});
