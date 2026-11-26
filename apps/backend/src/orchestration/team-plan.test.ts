import { describe, expect, test } from "@jest/globals";
import { planAgentTeam } from "./team-plan";

const auth = {
  kind: "user" as const,
  subject: "subject-1",
  userId: "user-1",
  organizationId: "org-1",
  organizationRole: "owner" as const,
  displayName: "Owner",
  issuer: "https://issuer.test",
};

describe("Agent team planner", () => {
  test("requires a project requirement", async () => {
    const response = await planAgentTeam(new Request("https://example.test", {
      method: "POST",
      body: JSON.stringify({}),
    }), {}, auth);
    expect(response.status).toBe(400);
  });

  test("returns one unique child Agent per software delivery role", async () => {
    const response = await planAgentTeam(new Request("https://example.test", {
      method: "POST",
      body: JSON.stringify({ requirement: "开发一个支持多 Agent 的系统" }),
    }), {}, auth);
    expect(response.status).toBe(200);
    const body = await response.json() as { agentIds: string[]; summary: { childAgentCount: number } };
    expect(body.summary.childAgentCount).toBe(6);
    expect(new Set(body.agentIds).size).toBe(6);
  });
});
