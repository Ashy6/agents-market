export type AuthMode = "disabled" | "oidc" | "guest";

export type AuthEnv = {
  AUTH_MODE?: AuthMode;
  OIDC_ISSUER?: string;
  OIDC_AUDIENCE?: string;
  OIDC_JWKS_URL?: string;
  OIDC_HS256_SECRET?: string;
  OIDC_ORG_CLAIM?: string;
  OIDC_ROLES_CLAIM?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  INTERNAL_TOKEN_SECRET?: string;
};

export type UserAuthContext = {
  kind: "user";
  subject: string;
  userId: string;
  organizationId: string;
  displayName: string;
  email?: string;
  issuer: string;
  organizationRole: "owner" | "admin" | "member" | "viewer";
};

export type AdminAuthContext = {
  kind: "admin";
  subject: string;
  email?: string;
  issuer: string;
};

export type InternalAuthContext = {
  kind: "internal";
  subject: string;
  audience: string;
  workflowRunId?: string;
};
