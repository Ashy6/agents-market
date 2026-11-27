# 身份认证与令牌边界

> 历史设计文档：当前产品固定使用单 Owner 身份，按产品决定不实施 OIDC、多账户和多租户。以下内容仅保留供未来重新评估时参考，不属于当前开发计划。

MVP 的 Auth0 单用户实施步骤见 [auth0-mvp-setup.md](./auth0-mvp-setup.md)。MVP 不提供组织 claim 时，登录用户进入由 `issuer + subject` 派生的个人空间并成为 Owner；这不是关闭认证，Worker 仍会完整验证签名、Issuer、Audience 和过期时间。

## 用户认证：OIDC Authorization Code + PKCE

前端使用标准 OIDC Discovery、Authorization Code 和 PKCE S256。后端只接受并验证 access token，不接受前端传入的 userId、organizationId 或角色。

生产 Worker 默认 `AUTH_MODE=oidc`。必须配置：

- `OIDC_ISSUER`
- `OIDC_AUDIENCE`
- `OIDC_JWKS_URL`（提供商不是标准 `/.well-known/jwks.json` 时必填）
- `OIDC_ORG_CLAIM`，默认 `organization_id`
- `OIDC_ROLES_CLAIM`，默认 `roles`

前端配置：

- `VITE_OIDC_ISSUER`
- `VITE_OIDC_CLIENT_ID`，必须是允许 PKCE 的 public SPA client
- `VITE_OIDC_AUDIENCE`
- `VITE_OIDC_SCOPE`
- 回调地址：`https://你的前端域名/auth/callback`

`OIDC_HS256_SECRET` 只用于自动化测试或受控的私有身份提供商。普通生产 OIDC 应使用远端 JWKS 和非对称签名。

组织角色映射为 `owner`、`admin`、`member`、`viewer`。没有组织 claim 的用户进入独立个人空间并成为 owner；组织用户默认是 member，只有签名角色 claim 才能提升权限。

## 管理端：Cloudflare Access

`/auth/admin/me` 验证 Cloudflare Access 注入的 `Cf-Access-Jwt-Assertion`。配置：

- `CF_ACCESS_TEAM_DOMAIN`，例如 `team.cloudflareaccess.com`
- `CF_ACCESS_AUD`，Access Application Audience

应在 Cloudflare Zero Trust 中直接保护 `/console` 和管理 API；Worker 内的 JWT 验证是第二层防线。

## Agent / Workflow 内部令牌

内部调用使用独立 HS256 短期 JWT：

- Secret：`INTERNAL_TOKEN_SECRET`，至少 32 个随机字符
- 最长有效期：5 分钟
- 每个令牌绑定 audience，例如 `room:{roomId}` 或 `workflow:{runId}`
- 用户 access token、开发者网关 Key 和内部令牌不可互换

浏览器建立群聊 WebSocket 前，先调用 `POST /rooms/{roomId}/socket-token` 获取 60 秒连接令牌。URL 中的令牌只用于握手，进入 Durable Object 前会被移除。

## 本地开发

`wrangler dev --env local` 明确设置 `AUTH_MODE=disabled`，使用固定的本地用户与组织。此模式不能部署为生产环境。
