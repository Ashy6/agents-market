import type { Env } from "../api";

export type PublicRateLimitResult = {
  allowed: boolean;
  retryAfterSeconds: number;
  limit: number;
  window: "minute" | "day";
};

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function digest(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function minuteWindow(now: Date): { key: string; retryAfterSeconds: number } {
  const start = new Date(now);
  start.setUTCSeconds(0, 0);
  return {
    key: `minute:${start.toISOString()}`,
    retryAfterSeconds: Math.max(1, 60 - now.getUTCSeconds()),
  };
}

function dayWindow(now: Date): { key: string; retryAfterSeconds: number } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const next = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return {
    key: `day:${start.toISOString().slice(0, 10)}`,
    retryAfterSeconds: Math.max(1, Math.ceil((next.getTime() - now.getTime()) / 1000)),
  };
}

async function consumeWindow(
  env: Env,
  scopeKey: string,
  windowKey: string,
  limit: number,
  now: string,
): Promise<boolean> {
  if (!env.DB) return false;
  const result = await env.DB.prepare(
    `INSERT INTO public_request_limits (scope_key, window_key, request_count, updated_at)
     VALUES (?1, ?2, 1, ?3)
     ON CONFLICT(scope_key, window_key) DO UPDATE SET
       request_count = public_request_limits.request_count + 1,
       updated_at = excluded.updated_at
     WHERE public_request_limits.request_count < ?4`,
  ).bind(scopeKey, windowKey, now, limit).run();
  return (result.meta.changes ?? 0) === 1;
}

export async function consumePublicMessageRateLimit(
  request: Request,
  env: Env,
  scope: "message" | "recommend" = "message",
): Promise<PublicRateLimitResult> {
  const minuteLimit = positiveInteger(env.PUBLIC_MESSAGES_PER_MINUTE, 10);
  const dayLimit = positiveInteger(env.PUBLIC_MESSAGES_PER_DAY, 100);
  if (env.AUTH_MODE !== "disabled" && env.AUTH_MODE !== "guest") {
    return { allowed: true, retryAfterSeconds: 0, limit: minuteLimit, window: "minute" };
  }
  if (!env.DB) {
    return { allowed: false, retryAfterSeconds: 60, limit: minuteLimit, window: "minute" };
  }
  const clientAddress = request.headers.get("CF-Connecting-IP")
    || request.headers.get("X-Forwarded-For")?.split(",", 1)[0]?.trim()
    || "unknown";
  const scopeKey = `${scope}:${await digest(clientAddress)}`;
  const now = new Date();
  const minute = minuteWindow(now);
  if (!await consumeWindow(env, scopeKey, minute.key, minuteLimit, now.toISOString())) {
    return { allowed: false, retryAfterSeconds: minute.retryAfterSeconds, limit: minuteLimit, window: "minute" };
  }
  const day = dayWindow(now);
  if (!await consumeWindow(env, scopeKey, day.key, dayLimit, now.toISOString())) {
    return { allowed: false, retryAfterSeconds: day.retryAfterSeconds, limit: dayLimit, window: "day" };
  }
  return { allowed: true, retryAfterSeconds: 0, limit: minuteLimit, window: "minute" };
}

export async function cleanupPublicRateLimits(env: Env): Promise<void> {
  if (!env.DB) return;
  const cutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  await env.DB.prepare(`DELETE FROM public_request_limits WHERE updated_at < ?1`).bind(cutoff).run();
}
