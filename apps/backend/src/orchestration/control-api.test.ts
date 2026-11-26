import { describe, expect, jest, test } from "@jest/globals";
import type { Env } from "../api";
import type { UserAuthContext } from "../auth";
import { controlWorkflowRun, validateControlTransition } from "./control-api";

const auth: UserAuthContext = {
  kind: "user",
  subject: "user-1",
  userId: "user-1",
  organizationId: "org-1",
  displayName: "Owner",
  issuer: "test",
  organizationRole: "owner",
};

describe("workflow controls", () => {
  test("validates pause, resume, and terminal transitions", () => {
    expect(validateControlTransition("running", "active", "pause")).toBeNull();
    expect(validateControlTransition("running", "paused", "resume")).toBeNull();
    expect(validateControlTransition("running", "paused", "pause")).toContain("not active");
    expect(validateControlTransition("succeeded", "active", "cancel")).toContain("cannot be controlled");
  });

  test("pauses the Cloudflare instance before recording the control state", async () => {
    const pause = jest.fn<() => Promise<void>>().mockResolvedValue();
    const batch = jest.fn<(statements: D1PreparedStatement[]) => Promise<D1Result[]>>()
      .mockResolvedValue([]);
    const db = {
      prepare(sql: string) {
        return {
          bind(..._values: unknown[]) {
            return {
              first: async () => sql.includes("SELECT wr.id")
                ? { id: "run-1", status: "running", controlState: "active", roomId: "room-1" }
                : null,
            };
          },
        };
      },
      batch,
    } as unknown as D1Database;
    const env = {
      DB: db,
      PROJECT_WORKFLOW: { get: async () => ({ pause }) },
    } as unknown as Env;
    const result = await controlWorkflowRun(new Request("https://test/control", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "pause" }),
    }), env, auth, "run-1");
    expect(result.status).toBe(202);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledTimes(1);
    await expect(result.json()).resolves.toEqual(expect.objectContaining({ controlState: "paused" }));
  });
});
