import { describe, expect, test } from "@jest/globals";
import {
  SOFTWARE_DEVELOPMENT_WORKFLOW,
  calculateWorkflowProgress,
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

  test("calculates weighted progress", () => {
    const progress = calculateWorkflowProgress(
      SOFTWARE_DEVELOPMENT_WORKFLOW,
      { prd: "succeeded", technical_design: "running" },
      { technical_design: 50 },
    );
    expect(progress).toBe(17.5);
  });
});
