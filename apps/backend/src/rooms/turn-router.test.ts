import { describe, expect, test } from "@jest/globals";
import { completeAgentTurn, createAgentTurnPlan, currentTurnAgent } from "./turn-router";

const members = [
  { agentId: "backend", workflowOrder: 20, active: true },
  { agentId: "frontend", workflowOrder: 10, active: true },
  { agentId: "disabled", workflowOrder: 0, active: false },
];

describe("room turn routing", () => {
  test("only routes to explicitly mentioned agents", () => {
    const plan = createAgentTurnPlan({ messageId: "m1", mentions: ["backend"], members });
    expect(plan.queue).toEqual(["backend"]);
  });

  test("orders @all replies by workflow order", () => {
    const plan = createAgentTurnPlan({ messageId: "m1", mentions: ["all"], members });
    expect(plan.queue).toEqual(["frontend", "backend"]);
  });

  test("prevents agents from抢答", () => {
    const plan = createAgentTurnPlan({ messageId: "m1", mentions: ["all"], members });
    expect(() => completeAgentTurn(plan, "backend")).toThrow(/cannot reply now/);
    const next = completeAgentTurn(plan, "frontend");
    expect(currentTurnAgent(next)).toBe("backend");
  });
});
