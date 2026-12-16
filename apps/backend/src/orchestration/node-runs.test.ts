import { describe, expect, test } from "@jest/globals";
import { completeNodeRun, claimNodeRun, heartbeatNodeRun, recordNodeRunOutput } from "./node-runs";

function database(changes: number, calls: Array<{ sql: string; values: unknown[] }>): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          calls.push({ sql, values });
          return { run: async () => ({ meta: { changes } }) };
        },
      };
    },
  } as unknown as D1Database;
}

describe("node run leases", () => {
  test("claims a ready node with optimistic versioning", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const result = await claimNodeRun(database(1, calls), {
      nodeRunId: "node-1",
      expectedVersion: 4,
      workerId: "agent:a1:room:r1",
      leaseSeconds: 90,
    });
    expect(result).toEqual(expect.objectContaining({
      id: "node-1",
      version: 5,
      leaseOwner: "agent:a1:room:r1",
    }));
    expect(calls[0].sql).toContain("version = ?5");
    expect(calls[0].sql).toContain("lease_expires_at < ?3");
  });

  test("counts a guarded node transition even when D1 includes trigger writes", async () => {
    const input = { nodeRunId: "n", expectedVersion: 1, workerId: "agent" };
    expect((await claimNodeRun(database(2, []), input))?.version).toBe(2);
    for (const changes of [0, 1, 2]) {
      expect(await completeNodeRun(database(changes, []), { ...input, expectedVersion: 2, output: {} })).toBe(changes > 0);
    }
  });

  test("returns null when another worker won the claim", async () => {
    await expect(claimNodeRun(database(0, []), {
      nodeRunId: "node-1",
      expectedVersion: 4,
      workerId: "worker-2",
    })).resolves.toBeNull();
  });

  test("heartbeats only an unexpired lease owned by the same worker", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const lease = await heartbeatNodeRun(database(1, calls), {
      nodeRunId: "node-1",
      expectedVersion: 5,
      workerId: "agent:a1:room:r1",
    });
    expect(lease?.version).toBe(6);
    expect(calls[0].sql).toContain("lease_owner = ?5");
    expect(calls[0].sql).toContain("lease_expires_at >= ?2");
  });

  test("records output without marking the Workflow node complete early", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const version = await recordNodeRunOutput(database(1, calls), {
      nodeRunId: "node-1",
      expectedVersion: 6,
      workerId: "agent:a1:room:r1",
      output: { summary: "done" },
    });
    expect(version).toBe(7);
    expect(calls[0].values[0]).toBe(JSON.stringify({ summary: "done" }));
    expect(calls[0].sql).not.toContain("status = 'succeeded'");
  });
});
