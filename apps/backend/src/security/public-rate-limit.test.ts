import { consumePublicMessageRateLimit } from "./public-rate-limit";
import type { Env } from "../api";

function database(changes: number): D1Database {
  return {
    prepare: () => ({
      bind: () => ({ run: async () => ({ meta: { changes } }) }),
    }),
  } as unknown as D1Database;
}

test("fails closed when public mode has no database", async () => {
  const result = await consumePublicMessageRateLimit(new Request("https://example.test"), {
    AUTH_MODE: "disabled",
  });
  expect(result).toMatchObject({ allowed: false, retryAfterSeconds: 60 });
});

test("allows authenticated mode without consuming the public limiter", async () => {
  const result = await consumePublicMessageRateLimit(new Request("https://example.test"), {
    AUTH_MODE: "oidc",
  });
  expect(result.allowed).toBe(true);
});

test("returns a minute limit when the atomic increment is rejected", async () => {
  const result = await consumePublicMessageRateLimit(new Request("https://example.test", {
    headers: { "CF-Connecting-IP": "203.0.113.10" },
  }), {
    AUTH_MODE: "disabled",
    DB: database(0),
    PUBLIC_MESSAGES_PER_MINUTE: "3",
  });
  expect(result).toMatchObject({ allowed: false, limit: 3, window: "minute" });
});
