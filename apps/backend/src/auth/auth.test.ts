import { describe, expect, test } from "@jest/globals";
import { SignJWT } from "jose";
import { authenticateInternalToken, authenticateUser, issueInternalToken } from "./index";

const secret = "0123456789abcdef0123456789abcdef";

describe("authentication", () => {
  test("accepts a valid OIDC token and derives stable tenant ids", async () => {
    const token = await new SignJWT({
      name: "Alice",
      email: "alice@example.com",
      organization_id: "school-1",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("https://issuer.example")
      .setAudience("agents-market")
      .setSubject("alice")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(secret));

    const request = new Request("https://api.example/auth/me", {
      headers: { authorization: `Bearer ${token}` },
    });
    const context = await authenticateUser(request, {
      AUTH_MODE: "oidc",
      OIDC_ISSUER: "https://issuer.example",
      OIDC_AUDIENCE: "agents-market",
      OIDC_HS256_SECRET: secret,
    });
    expect(context.displayName).toBe("Alice");
    expect(context.userId).toMatch(/^user_/);
    expect(context.organizationId).toMatch(/^org_/);
    expect(context.organizationRole).toBe("member");
  });

  test("rejects a missing bearer token when OIDC is enabled", async () => {
    await expect(authenticateUser(new Request("https://api.example/auth/me"), {
      AUTH_MODE: "oidc",
      OIDC_ISSUER: "https://issuer.example",
      OIDC_AUDIENCE: "agents-market",
    })).rejects.toMatchObject({ status: 401 });
  });

  test("treats an OIDC user without organization claims as owner of a personal workspace", async () => {
    const token = await new SignJWT({ name: "MVP Owner", email: "owner@example.com" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("https://issuer.example")
      .setAudience("agents-market")
      .setSubject("mvp-owner")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(secret));
    const request = new Request("https://api.example/auth/me", {
      headers: { authorization: `Bearer ${token}` },
    });
    const context = await authenticateUser(request, {
      AUTH_MODE: "oidc",
      OIDC_ISSUER: "https://issuer.example",
      OIDC_AUDIENCE: "agents-market",
      OIDC_HS256_SECRET: secret,
    });
    expect(context.organizationRole).toBe("owner");
    expect(context.organizationId).toMatch(/^org_/);
    expect(context.displayName).toBe("MVP Owner");
  });

  test("issues short-lived audience-bound internal tokens", async () => {
    const env = { INTERNAL_TOKEN_SECRET: secret };
    const token = await issueInternalToken(env, {
      subject: "project-room:room-1",
      audience: "workflow-executor",
      workflowRunId: "run-1",
    });
    const context = await authenticateInternalToken(token, env, "workflow-executor");
    expect(context.workflowRunId).toBe("run-1");
    await expect(authenticateInternalToken(token, env, "wrong-audience")).rejects.toMatchObject({ status: 401 });
  });
});

test("guest workspaces are stable, isolated, and cannot be claimed with a user ID",async()=>{
  const guest=(value:string)=>authenticateUser(new Request("https://test",{headers:{Authorization:"Bearer "+value}}),{AUTH_MODE:"guest"});
  const a="guest_"+"a".repeat(43);
  const owner=await guest(a);
  expect(await guest(a)).toEqual(owner);
  expect((await guest("guest_"+"b".repeat(43))).organizationId).not.toBe(owner.organizationId);
  expect(JSON.stringify(owner)).not.toContain(a);
  await expect(guest(owner.userId)).rejects.toThrow();
  await expect(guest("")).rejects.toThrow();
});
