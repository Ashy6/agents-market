import { describe, expect, test } from "@jest/globals";
import { canSkipNode, classifyRecoveryIssue } from "./recovery-api";

describe("workflow recovery issue classification", () => {
  const now = "2026-11-27T00:00:00.000Z";

  test("classifies failed and expired leased nodes", () => {
    expect(classifyRecoveryIssue({ status: "failed", errorJson: null, leaseExpiresAt: null }, now)).toBe("failed");
    expect(classifyRecoveryIssue({ status: "running", errorJson: null, leaseExpiresAt: "2026-11-26T23:59:00.000Z" }, now)).toBe("expired_lease");
    expect(classifyRecoveryIssue({ status: "running", errorJson: null, leaseExpiresAt: "2026-11-27T00:01:00.000Z" }, now)).toBeNull();
  });

  test("recognizes automatic review failure without treating every blocked approval as an issue", () => {
    expect(classifyRecoveryIssue({
      status: "blocked",
      errorJson: JSON.stringify({ code: "automatic_review_failed" }),
      leaseExpiresAt: null,
    }, now)).toBe("review_failure");
    expect(classifyRecoveryIssue({ status: "blocked", errorJson: null, leaseExpiresAt: null }, now)).toBeNull();
  });

  test("only permits explicitly optional task or merge nodes to be skipped", () => {
    const base = { key: "node", name: "Node", agentRole: "agent", dependencies: [], rollbackTargets: [], weight: 1 };
    expect(canSkipNode({ ...base, kind: "task", optional: true })).toBe(true);
    expect(canSkipNode({ ...base, kind: "merge", optional: true })).toBe(true);
    expect(canSkipNode({ ...base, kind: "task" })).toBe(false);
    expect(canSkipNode({ ...base, kind: "review", optional: true })).toBe(false);
  });
});
