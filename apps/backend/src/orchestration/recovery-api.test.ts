import { describe, expect, jest, test } from "@jest/globals";
import type { Env } from "../api";
import { canSkipNode, classifyRecoveryIssue, descendantNodeKeys, recoverStuckWorkflowNodes } from "./recovery-api";
import { SOFTWARE_DEVELOPMENT_WORKFLOW } from "./software-development";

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

  test("identifies a dead letter and all downstream nodes for a safe restart", () => {
    expect(classifyRecoveryIssue({
      status: "failed",
      errorJson: JSON.stringify({ code: "stuck_node_dead_letter" }),
      leaseExpiresAt: null,
    }, now)).toBe("dead_letter");
    expect([...descendantNodeKeys(SOFTWARE_DEVELOPMENT_WORKFLOW, "frontend")]).toEqual([
      "frontend", "integration", "delivery_review", "owner_acceptance",
    ]);
    expect(descendantNodeKeys(SOFTWARE_DEVELOPMENT_WORKFLOW, "frontend").has("backend")).toBe(false);
  });

  test("auto-recovers twice and dead-letters the next expired lease", async () => {
    const makeEnv = (recoveryCount: number, status = "running") => {
      const batch = jest.fn(async () => [] as D1Result[]);
      const db = {
        prepare(sql: string) {
          return {
            bind(..._values: unknown[]) {
              return {
                all: async () => sql.includes("SELECT node.id") ? { results: [{
                  id: "node-1", runId: "run-1", nodeKey: "task", status,
                  leaseOwner: "worker-1", recoveryCount,
                }] } : { results: [] },
                run: async () => ({ meta: { changes: 1 } }),
              };
            },
          };
        },
        batch,
      } as unknown as D1Database;
      return { env: { DB: db } as Env, batch };
    };

    const recoverable = makeEnv(1);
    await expect(recoverStuckWorkflowNodes(recoverable.env)).resolves.toEqual({ scanned: 1, recovered: 1, deadLettered: 0 });
    expect(recoverable.batch).not.toHaveBeenCalled();

    const terminal = makeEnv(2);
    await expect(recoverStuckWorkflowNodes(terminal.env)).resolves.toEqual({ scanned: 1, recovered: 0, deadLettered: 1 });
    expect(terminal.batch).toHaveBeenCalledTimes(1);
  });
});
