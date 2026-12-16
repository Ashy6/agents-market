# Agents Market（前后端分离版 AI Chat）

本仓库采用「Vite 前端 + Cloudflare Workers 后端」的前后端分离架构：

- 前端只负责 UI、消息状态、读取流式输出
- 后端负责鉴权/业务逻辑/调用大模型，并把流通过 HTTP 返回给前端

## 多智能体协作流程

![多智能体协作流程图：从需求分析、团队组建、并行开发到验收交付](./docs/multi-agent-workflow.svg)

[查看原尺寸流程图（SVG）](./docs/multi-agent-workflow.svg)

## 目录结构

- [apps/web](file:///Users/ashy/Documents/code/agents-market/apps/web)：React + Vite 前端（默认 `http://localhost:5173`）
- [apps/backend](file:///Users/ashy/Documents/code/agents-market/apps/backend)：Cloudflare Workers 后端（本地默认 `http://localhost:3300`）
- [docs/qa](file:///Users/ashy/Documents/code/agents-market/docs/qa)：项目讨论沉淀的问答知识库
- [docs/auth0-mvp-setup.md](file:///Users/ashy/Documents/code/agents-market/docs/auth0-mvp-setup.md)：Auth0 单用户 MVP 配置与实施记录

## 环境变量

### 当前单用户 MVP

生产环境当前暂不启用用户登录：前端设置 `VITE_AUTH_MODE=local`，Worker 设置
`AUTH_MODE=disabled`，所有业务请求使用固定的 `user_local / org_local / owner` 身份。
该模式用于优先验证 Agent 市场、创建 Agent、项目群聊和工作流，不提供多用户隔离。
群聊自动回复已在严格限流、预算和并发安全阀下启用；自动工作流执行仍保持关闭，避免公开站点被滥用产生模型费用。
生产前端为 `https://market.twin-ai.online`，Worker API 使用自定义域名
`https://api.market.twin-ai.online`，避免客户端直接依赖 `workers.dev`。

参考 [.env.example](file:///Users/ashy/Documents/code/agents-market/.env.example)。

本地开发（Workers）：在 `apps/backend/.dev.vars` 配置环境变量（wrangler dev 会读取）。

部署到 Cloudflare：使用 `wrangler secret put` 写入敏感变量。

- 火山引擎（默认 provider）：
  - `VOLCENGINE_API_KEY` 或 `VOLC_API_KEY`
  - `VOLCENGINE_BASE_URL`（可选；例：`https://ark.cn-beijing.volces.com/api/v3`）
  - 火山方舟 Endpoint ID（如 `ep-xxxx`，按需配置你要用的模型）：
    - `VOLCENGINE_MODEL_DOUBAO_PRO`
    - `VOLCENGINE_MODEL_DEEPSEEK_R1`
    - `VOLCENGINE_MODEL_DEEPSEEK_V3`
    - `VOLCENGINE_MODEL_DOUBAO_SEEDREAM`
- OpenAI（当 provider=openai 时使用）：
  - `OPENAI_API_KEY`
  - `OPENAI_MODEL_ID`（可选，默认 `gpt-4o-mini`）
- 后端运行配置：
  - `CORS_ORIGIN`（默认 `http://localhost:5173`）
  - `AUTO_AGENT_EXECUTION`：设为 `enabled` 后，Cron 才会自动领取并执行工作流节点
  - `AUTO_AGENT_ALLOWED_PROVIDERS`：允许数据出境的模型服务商白名单，例如 `openai` 或 `deepseek,volcengine`；空值表示全部拒绝
  - `AUTO_AGENT_MAX_PARALLEL`、`AUTO_AGENT_MAX_ATTEMPTS`、`AUTO_AGENT_MAX_OUTPUT_TOKENS`：并发、失败重试和单节点输出上限
  - `AUTO_CHAT_EXECUTION`：群聊自动回复开关；`@all` 会按照群成员工作流顺序串行回复
  - `AUTO_CHAT_HISTORY_LIMIT`、`AUTO_CHAT_MAX_OUTPUT_TOKENS`：单次回复携带的历史消息数和输出上限

- 前端配置：
  - `VITE_BACKEND_CHAT_API`（可选，前端调用地址覆盖；不配则默认 `http://localhost:3300/chat`）
  - `VITE_AUTH_MODE=local`：单用户 MVP，前端直接使用固定 Owner；恢复多用户版本时改为 `oidc`
  - `VITE_OIDC_ISSUER`、`VITE_OIDC_CLIENT_ID`、`VITE_OIDC_AUDIENCE`：生产 OIDC 的身份提供商、SPA 应用和 API 标识

## 启动

安装依赖：

```bash
npm install
```

启动后端（Workers，本地端口 3300）：

```bash
npm run dev:backend
```

启动前端（Vite）：

```bash
npm run dev:web
```

访问前端：

- <http://localhost:5173/>

## API

自动执行器每分钟扫描一次可执行节点，复用节点租约锁与 `/v1/chat/completions` 的预算、Token 和费用记录。它默认关闭；只有同时设置执行开关和服务商白名单才会向外部模型发送节点上下文。组织 Owner/Admin 还可以调用 `POST /automation/executor/run` 手动触发一轮，`GET /automation/executor` 查看当前非敏感策略。

同一执行器也处理 `reviewing` 状态的独立审查节点。审查 Agent 必须返回 `approved / needs_changes / rejected`、理由和问题列表；非通过结果会触发工作流既有的打回与下一轮审查。单轮自动审查连续失败达到上限时节点转为 `blocked`，Owner/Admin 可调用 `POST /workflow-runs/{runId}/node-runs/{nodeRunId}/retry-review` 恢复该轮；真正达到五轮上限后仍由甲方决定停止或强制通过。

群聊自动回复已在生产环境启用。`@指定 Agent` 只进入该 Agent 的发言队列，`@all` 按群成员的 `workflowOrder` 逐个调用；上一位回复结束后才会释放下一位。新消息不会覆盖正在执行的消息，而是进入 Durable Object 的持久化待处理队列。所有回复会写入 `chat_messages`，刷新页面后可从 `GET /rooms/{roomId}/messages` 恢复。浏览器优先使用 WebSocket；连接不可用时自动切换为 `POST /rooms/{roomId}/messages` 发送并每 3 秒同步历史，发送能力不再被实时通道阻断。自动回复关闭时只保存消息，不积压以后可能意外重放的 Agent 任务。

公开单用户模式默认启用费用安全阀：单来源每分钟 10 条、每天 100 条群聊消息；单条消息最多调度 8 个 Agent；全站每天最多 100,000 Token / 5 USD，模型调用全局并发最多 2。消息限流使用来源 IP 的 SHA-256 摘要，不保存原始 IP；Token、费用和并发在 D1 预算预留语句中原子校验。

工作台的“制品与 Agent 产出”区域会聚合两类内容：节点 `output_json` 生成的可下载 JSON 产出，以及甲方上传到 R2 的文件制品。`GET /workflow-runs/{runId}/artifacts` 返回统一清单；节点产出由租户鉴权接口下载，R2 制品保持私有且最大 10 MiB。

工作流节点状态和进度由 `ProjectWorkflow` 写入 D1 后，通过房间 Durable Object 的 WebSocket 实时推送给工作台；前端保留 15 秒低频轮询作为断线恢复兜底。

工作流编辑器支持自由拖拽坐标、依赖连线、自动排列和键盘微调，坐标随草稿/发布版本持久化。运行失败后可以从指定节点派生新实例，安全复用已完成的上游产出；定时维护对卡死租约自动恢复两次，第三次转入死信并等待甲方重试、人工完成或重新审查。

工作台支持项目与工作流两级 Token/费用预算。Owner/Admin 可以配置软提示阈值和硬限制；模型网关会把并行调用的最大 Token 与预计费用原子预留，完成后再以真实用量结算，避免并发超支。详细接口见 [apps/backend/src/docs/API.md](file:///Users/ashy/Documents/code/agents-market/apps/backend/src/docs/API.md)。

工作台还提供可视化 DAG 编辑器。启动前可增删节点、设置依赖、Agent 角色、审批/审查、打回目标和并行组；服务端会拒绝环路、未知依赖和非法打回关系，并按拓扑层执行“层内并行、层间串行”。运行启动后 revision 冻结，避免编辑中的图污染正在执行的实例。

Worker 在统一响应出口附加 CORS 头，业务模块不需要分别维护跨域逻辑；WebSocket 升级响应保持原样。允许来源仍由 `CORS_ORIGIN` 白名单控制。

工作台支持暂停、继续和取消运行；暂停状态会同时作用于 Cloudflare Workflow 和 D1 调度门禁。失败的普通任务可生成新 attempt 重试，无有效租约的节点可以改派给群内其他活跃 Agent，所有控制操作均进入事件审计。

### GET /health

用于探活。

```bash
curl http://localhost:3300/health
```

### POST /chat

后端接口：`http://localhost:3300/chat`

前端通过 `@ai-sdk/react` 的 `DefaultChatTransport` 发送 UIMessage 数组，后端会：

1. 将 UIMessage 转为模型消息（ModelMessage）
2. 调用 `streamText`
3. 使用 `toUIMessageStreamResponse` 以 SSE 形式把 UI message stream 推给前端

默认行为：

- 未传 `provider/modelId` 时，默认使用火山引擎（`volcengine`）
- 未传 `modelId` 时，默认优先使用 `VOLCENGINE_MODEL_DOUBAO_LITE`，其次 `VOLCENGINE_MODEL_DOUBAO_PRO`

请求体示例（可选指定模型）：

```json
{
  "messages": [
    { "id": "1", "role": "user", "parts": [{ "type": "text", "text": "你好" }] }
  ],
  "data": {
    "provider": "volcengine",
    "modelId": "ep-20240604-xxxx"
  }
}
```

curl 示例：

```bash
curl -N \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"id":"1","role":"user","parts":[{"type":"text","text":"你好"}]}]}' \
  http://localhost:3300/chat
```

返回：

- 成功：SSE 流（AI SDK UI message stream），响应头包含 `x-vercel-ai-ui-message-stream: v1`
- 失败：JSON `{ "error": "..." }`

## 常用命令

```bash
npm run typecheck:web
npm run typecheck:backend
npm run build:web
npm run dev:backend
```
