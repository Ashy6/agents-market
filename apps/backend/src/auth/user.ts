import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { AuthEnv, UserAuthContext } from "./types";

const remoteKeySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export class AuthenticationError extends Error {
  constructor(public readonly status: 401 | 503, message: string) {
    super(message);
  }
}

function bearerToken(request: Request): string | null {
  return /^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
}

async function stableId(prefix: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${hex.slice(0, 32)}`;
}

function stringClaim(payload: JWTPayload, claim: string): string | undefined {
  const value = payload[claim];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function roleClaims(payload: JWTPayload, claim: string): string[] {
  const value = payload[claim];
  if (Array.isArray(value)) return value.filter((role): role is string => typeof role === "string");
  if (typeof value === "string") return value.split(/[ ,]+/).filter(Boolean);
  return [];
}

async function verifyOidcToken(token: string, env: AuthEnv): Promise<JWTPayload> {
  const issuer = env.OIDC_ISSUER?.replace(/\/$/, "");
  const audience = env.OIDC_AUDIENCE;
  if (!issuer || !audience) {
    throw new AuthenticationError(503, "OIDC is enabled but OIDC_ISSUER or OIDC_AUDIENCE is missing");
  }

  if (env.OIDC_HS256_SECRET) {
    const result = await jwtVerify(token, new TextEncoder().encode(env.OIDC_HS256_SECRET), {
      issuer,
      audience,
      algorithms: ["HS256"],
    });
    return result.payload;
  }

  const jwksUrl = env.OIDC_JWKS_URL || `${issuer}/.well-known/jwks.json`;
  let keys = remoteKeySets.get(jwksUrl);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(jwksUrl));
    remoteKeySets.set(jwksUrl, keys);
  }
  const result = await jwtVerify(token, keys, { issuer, audience });
  return result.payload;
}

export async function authenticateUser(
  request: Request,
  env: AuthEnv,
): Promise<UserAuthContext> {
  if (env.AUTH_MODE === "guest") {
    // A high-entropy browser-held capability, never a public user/organization ID.
    const token = bearerToken(request);
    if (!token || !/^guest_[A-Za-z0-9_-]{43}$/.test(token))
      throw new AuthenticationError(401,"浏览器工作区凭证缺失，请刷新页面");
    const [userId,organizationId] = await Promise.all([
      stableId("user","guest:user:"+token),stableId("org","guest:org:"+token),
    ]);
    return {kind:"user",subject:userId,userId,organizationId,displayName:"访客",issuer:"guest",organizationRole:"owner"};
  }
  if ((env.AUTH_MODE ?? "disabled") === "disabled") {
    return {
      kind: "user",
      subject: "local-development-user",
      userId: "user_local",
      organizationId: "org_local",
      displayName: "Local Developer",
      issuer: "local",
      organizationRole: "owner",
    };
  }

  const token = bearerToken(request);
  if (!token) throw new AuthenticationError(401, "Bearer access token required");

  let payload: JWTPayload;
  try {
    payload = await verifyOidcToken(token, env);
  } catch (error) {
    if (error instanceof AuthenticationError) throw error;
    throw new AuthenticationError(401, "Invalid or expired access token");
  }
  if (!payload.sub || !payload.iss) throw new AuthenticationError(401, "Token subject or issuer is missing");

  const organizationClaim = env.OIDC_ORG_CLAIM || "organization_id";
  const externalOrganization = stringClaim(payload, organizationClaim);
  const roles = roleClaims(payload, env.OIDC_ROLES_CLAIM || "roles");
  const organizationRole = !externalOrganization
    ? "owner"
    : roles.includes("owner")
      ? "owner"
      : roles.includes("admin")
        ? "admin"
        : roles.includes("viewer")
          ? "viewer"
          : "member";
  const [userId, organizationId] = await Promise.all([
    stableId("user", `${payload.iss}:${payload.sub}`),
    stableId("org", `${payload.iss}:${externalOrganization || `personal:${payload.sub}`}`),
  ]);
  return {
    kind: "user",
    subject: payload.sub,
    userId,
    organizationId,
    displayName: stringClaim(payload, "name") || stringClaim(payload, "preferred_username") || "User",
    email: stringClaim(payload, "email"),
    issuer: payload.iss,
    organizationRole,
  };
}

export async function optionalUser(
  request: Request,
  env: AuthEnv,
): Promise<UserAuthContext | null> {
  if ((env.AUTH_MODE ?? "disabled") === "disabled" || request.headers.has("authorization")) {
    return authenticateUser(request, env);
  }
  return null;
}
