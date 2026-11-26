import { SignJWT, jwtVerify } from "jose";
import type { AuthEnv, InternalAuthContext } from "./types";
import { AuthenticationError } from "./user";

const ISSUER = "agents-market-internal";

function key(env: AuthEnv): Uint8Array {
  if (!env.INTERNAL_TOKEN_SECRET || env.INTERNAL_TOKEN_SECRET.length < 32) {
    throw new AuthenticationError(503, "INTERNAL_TOKEN_SECRET must contain at least 32 characters");
  }
  return new TextEncoder().encode(env.INTERNAL_TOKEN_SECRET);
}

export async function issueInternalToken(
  env: AuthEnv,
  input: { subject: string; audience: string; workflowRunId?: string; expiresInSeconds?: number },
): Promise<string> {
  const expiresIn = Math.max(30, Math.min(300, input.expiresInSeconds ?? 120));
  return new SignJWT(input.workflowRunId ? { workflow_run_id: input.workflowRunId } : {})
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(ISSUER)
    .setSubject(input.subject)
    .setAudience(input.audience)
    .setIssuedAt()
    .setExpirationTime(`${expiresIn}s`)
    .setJti(crypto.randomUUID())
    .sign(key(env));
}

export async function authenticateInternalToken(
  token: string,
  env: AuthEnv,
  audience: string,
): Promise<InternalAuthContext> {
  try {
    const { payload } = await jwtVerify(token, key(env), {
      issuer: ISSUER,
      audience,
      algorithms: ["HS256"],
    });
    if (!payload.sub) throw new Error("missing subject");
    return {
      kind: "internal",
      subject: payload.sub,
      audience,
      workflowRunId: typeof payload.workflow_run_id === "string" ? payload.workflow_run_id : undefined,
    };
  } catch (error) {
    if (error instanceof AuthenticationError) throw error;
    throw new AuthenticationError(401, "Invalid or expired internal token");
  }
}
