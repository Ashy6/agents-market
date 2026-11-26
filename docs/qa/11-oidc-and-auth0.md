# OIDC 与 Auth0 MVP

## 问：Issuer、Client ID、Audience 这三个 ID 分别是什么？

答：Issuer 是签发 Token 的身份提供商地址；Client ID 标识浏览器中的 SPA 应用；Audience 标识后端 API。严格来说 Issuer 是 URL，Audience 也常用 URL 形式的逻辑标识，并不都是传统意义上的数字 ID。

## 问：能不能随便写三个静态值完成 OIDC？

答：不能。浏览器要从 Issuer 获取授权端点，后端要从 Issuer 获取公钥并验证 Token，Token 中还必须包含匹配的 Audience。伪造字符串只能通过表单格式，不能构成真实认证。

## 问：本地 MVP 如何跳过这三个生产参数？

答：前端使用 `VITE_AUTH_MODE=local`，本地 Worker 使用 `AUTH_MODE=disabled`，双方采用固定的 `user_local / org_local / owner`。该模式只用于本机开发，生产构建默认要求 OIDC，缺少参数时明确报错而不是匿名放行。

## 问：OIDC 是什么？

答：OIDC 是建立在 OAuth 2.0 上的身份协议。身份提供商登录用户并签发有签名的 Token，Agent Market 验证后获得用户身份。

## 问：OIDC 供应商是什么？

答：它是管理账号、登录页面、Token、签名密钥和会话的身份平台，例如 Auth0。它不是模型供应商。

## 问：为什么 MVP 选择 Auth0？

答：现有代码已经支持标准 Discovery、PKCE、Audience 和 JWKS，Auth0 可以直接接入，不需要引入新的认证框架。

## 问：SPA 为什么不能保存 Client Secret？

答：浏览器代码和网络请求可以被用户检查，任何放进前端的 Secret 都不再是秘密。SPA 使用 PKCE 而不是 Client Secret。

## 问：MVP 为什么不需要组织 claim？

答：第一版只有一个用户。后端会为没有组织 claim 的已认证用户派生个人空间，并将其设为 Owner。

## 问：MVP 需要哪三个 Auth0 参数？

答：Issuer、SPA Client ID 和 API Audience。详细步骤见 `docs/auth0-mvp-setup.md`。
