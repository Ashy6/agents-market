# Agents Market AI 开放平台改造方案

将现有助手聊天扩展为开发者可通过 API 调用、平台可按项目核算用量的 AI 开放平台。继续使用 React 和 Cloudflare Workers，复用现有模型注册表。站内聊天使用现有 AI SDK UI 消息协议，开发者接口采用 OpenAI Chat Completions 的文本子集。

## 第一阶段：验证开发者调用链路

- 在 Worker 中新增 `GET /v1/models` 与 `POST /v1/chat/completions`，复用现有公开模型 ID 到供应商模型的映射。
- 初始版本用 Worker Secret `GATEWAY_BOOTSTRAP_KEY` 验证 Bearer Key，适用于受控环境。没有配置密钥时关闭该入口。
- 首批支持纯文本消息、同步 JSON 回复、输出 Token 上限和实际用量返回。后续增加 SSE，并为中断、超时和上游用量缺失定义状态。
- 验收用同一调用协议切换两个已配置的供应商。自动化测试覆盖 Key 拒绝、模型过滤、参数校验、成功响应和上游失败。业务联调使用独立测试凭证。

## 第二阶段：组织、控制台和预付费

- 持久化组织、成员、项目、Key、价格版本、请求记录和账本。所有业务查询以组织和项目为边界。Key 只展示一次，后端保存校验摘要，支持撤销、模型权限与限额。
- 账本按组织维护余额，使用具备原子写入能力的存储执行预留、扣费和释放。金额用整数最小计价单位表示，按请求 ID 幂等结算。记录价格快照及实际用量，缺失用量进入待核对状态。
- 开发者控制台提供项目、Key、用量、账单和 Playground。管理后台提供定价、请求查询和测试充值。真实支付另接支付服务，验证回调并按订单 ID 幂等入账。
- 验收从测试充值、并发调用到查账跑通。验证余额不足、重复结算、跨组织访问和 Key 撤销。公开运行前对使用同一组供应商凭证的站内聊天入口一并实施认证和额度控制。

## 第三阶段：企业认证和渠道运营

- 通过 OIDC 登录并映射组织身份。后端检查角色及资源归属，平台角色与组织角色分离。调整余额、管理渠道和修改管理员权限要求 MFA 支持的会话，并保留审计记录。
- 渠道管理保存上游模型、凭证引用、启停状态和优先级。一个公开模型可绑定多个渠道。流式请求在输出首个事件前按故障类型尝试备用渠道，输出开始后记录中断并按用量规则收尾。
- 验收用两个组织验证权限隔离和 MFA，停用主渠道后检查备用渠道接管与日志归因。

## 第一批接口联调

把高熵测试密钥 `GATEWAY_BOOTSTRAP_KEY` 写入 `apps/backend/.dev.vars` 或 Worker Secret，并配置目标供应商。运行 `npm run dev:backend` 后调用：

```bash
curl -sS http://localhost:3300/v1/models \
  -H "Authorization: Bearer ${GATEWAY_BOOTSTRAP_KEY}"

curl -sS http://localhost:3300/v1/chat/completions \
  -H "Authorization: Bearer ${GATEWAY_BOOTSTRAP_KEY}" \
  -H 'Content-Type: application/json' \
  -d '{"model":"doubao-pro-32k","messages":[{"role":"user","content":"你好"}],"max_tokens":128}'
```

Shell 中需另外设置同名变量供 curl 展开。以模型列表返回的 ID 为准。当前响应中的用量来自供应商，暂未写入用量账本。

## 控制台预览

运行 `npm run dev:web`，从助手页面顶部进入「开发者控制台」，或直接访问 `/console`。默认演示模式展示固定示例响应和 Token 用量。切换到「真实网关」后，输入测试 Key、加载模型并发送请求。开发环境的 `/v1` 由 Vite 代理到本地 Worker。独立部署前端时，可以通过现有 `VITE_BACKEND_CHAT_API` 指定 Worker 的来源。
