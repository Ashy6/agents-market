# OIDC 与 Auth0 MVP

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
