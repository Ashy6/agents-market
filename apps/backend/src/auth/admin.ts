import { createRemoteJWKSet, jwtVerify } from "jose";
import type { AdminAuthContext, AuthEnv } from "./types";
import { AuthenticationError } from "./user";

const accessKeySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export async function authenticateCloudflareAdmin(
  request: Request,
  env: AuthEnv,
): Promise<AdminAuthContext> {
  const team = env.CF_ACCESS_TEAM_DOMAIN?.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const audience = env.CF_ACCESS_AUD;
  if (!team || !audience) {
    throw new AuthenticationError(503, "Cloudflare Access admin authentication is not configured");
  }
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) throw new AuthenticationError(401, "Cloudflare Access assertion required");

  const issuer = `https://${team}`;
  const certsUrl = `${issuer}/cdn-cgi/access/certs`;
  let keys = accessKeySets.get(certsUrl);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(certsUrl));
    accessKeySets.set(certsUrl, keys);
  }
  try {
    const { payload } = await jwtVerify(token, keys, { issuer, audience });
    if (!payload.sub) throw new Error("missing subject");
    return {
      kind: "admin",
      subject: payload.sub,
      email: typeof payload.email === "string" ? payload.email : undefined,
      issuer,
    };
  } catch {
    throw new AuthenticationError(401, "Invalid Cloudflare Access assertion");
  }
}
