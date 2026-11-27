# Auth0 单用户 MVP 配置与实施记录

更新日期：2026-11-27

> 版本状态：暂缓启用。当前生产版本使用固定 `user_local / org_local / owner` 身份，
> 不展示登录页，优先开发 Agent 市场、创建 Agent、群聊和工作流。本文保留为后续恢复 OIDC 时的实施记录。

## 决策记录

### 问：MVP 选择什么认证方案？

答：选择 Auth0 托管 OIDC，前端使用 Authorization Code + PKCE，Worker 使用 Auth0 的 RS256 JWKS 验证 Access Token。不引入 Auth0 专用前端 SDK，继续使用项目已有的标准 OIDC 实现。

### 问：为什么不自建登录系统？

答：MVP 的目标是验证多 Agent 编排，而不是开发密码、找回、MFA、会话、密钥轮换和攻击防护。托管 OIDC 可以显著缩小安全范围。

### 问：为什么暂时不做组织和角色？

答：第一版只有一个甲方用户。Access Token 没有组织 claim 时，后端会根据 `issuer + subject` 派生独立个人空间，并将该用户设为 Owner。这条行为由认证自动化测试保护。

## Auth0 控制台配置

### 第一步：创建 Single Page Application

在 Auth0 Dashboard 中创建应用：

```text
Name: Agent Market Web
Application Type: Single Page Application
```

配置生产地址：

```text
Allowed Callback URLs:
https://market.twin-ai.online/auth/callback
https://agents-market.pages.dev/auth/callback

Allowed Logout URLs:
https://market.twin-ai.online
https://agents-market.pages.dev/

Allowed Web Origins:
https://market.twin-ai.online
https://agents-market.pages.dev
```

需要本地联调时附加：

```text
http://localhost:5173/auth/callback
http://localhost:5173
```

只启用 Authorization Code；不要把 Client Secret 放入 SPA。

### 第二步：创建 API

```text
Name: Agent Market API
Identifier: https://agents-market-api
Signing Algorithm: RS256
```

Identifier 是 Audience，不要求它是可以访问的网页。

### 第三步：限制 MVP 用户

关闭数据库连接的公开注册，只创建甲方自己的账号。后续开放多用户时再启用注册、邀请、组织和角色。

## 需要记录的三个参数

```text
Issuer: https://<tenant>.auth0.com
Client ID: <Single Page Application Client ID>
Audience: https://agents-market-api
```

这些值本身会出现在浏览器登录请求中，不属于模型供应商密钥。仍应通过 Cloudflare 环境变量管理，避免不同环境互相污染。

## Cloudflare Pages 配置

为生产环境设置：

```text
VITE_OIDC_ISSUER=https://<tenant>.auth0.com
VITE_OIDC_CLIENT_ID=<client-id>
VITE_OIDC_AUDIENCE=https://agents-market-api
VITE_OIDC_SCOPE=openid profile email
```

Vite 环境变量在构建时注入。修改后必须重新部署 Pages。

## Cloudflare Worker 配置

生产 Worker 设置：

```text
AUTH_MODE=oidc
OIDC_ISSUER=https://<tenant>.auth0.com
OIDC_AUDIENCE=https://agents-market-api
```

Auth0 使用标准 JWKS 地址时无需设置 `OIDC_JWKS_URL`。MVP 不设置：

```text
OIDC_ORG_CLAIM
OIDC_ROLES_CLAIM
OIDC_HS256_SECRET
```

`OIDC_HS256_SECRET` 只用于自动化测试或受控私有身份系统，Auth0 生产配置使用 RS256。

## 验证清单

1. 未登录访问 `/workspace` 时显示登录页。
2. 登录跳转到 Auth0 Universal Login。
3. 回调地址必须精确匹配 `/auth/callback`。
4. 登录后 `/auth/me` 返回当前用户，角色为 `owner`。
5. 用户可以创建项目、群聊和工作流。
6. 退出后本地 Token 被清除并返回首页。
7. 过期、错误 Audience 和错误签名的 Token 返回 401。
8. 浏览器中不存在 Client Secret。
9. 自动 Agent 执行和自动群聊仍保持关闭。

## 从 MVP 升级到组织版本

后续需要团队协作时再增加：

- `organization_id` 或等价的签名组织 claim。
- `roles` claim，值限定为 `owner`、`admin`、`member`、`viewer`。
- 邀请、成员管理和组织切换界面。
- 跨租户隔离回归测试。
- Cloudflare Access 管理员入口保护。

## 当前阻塞

当前不激活 Auth0。恢复登录时，需要创建 Auth0 API、填写 Issuer/Client ID/Audience，重新构建 Pages、部署 Worker，并完成一次真实登录验证。

## 本地静态身份模式

当前单用户 MVP 不需要伪造 Auth0。前端使用 `VITE_AUTH_MODE=local`，后端使用 `AUTH_MODE=disabled`，二者共同提供固定的 `user_local / org_local / owner` 身份。

Issuer、Client ID 和 Audience 的静态示例只能验证配置格式，无法完成 OIDC Discovery、授权码交换和签名验证，因此不能把它们当成生产 OIDC 已完成。恢复多用户版本时必须显式把前后端切换回 `oidc`，不能与固定 Owner 模式混用。
