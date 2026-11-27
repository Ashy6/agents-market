# Backend API（可直接交给另一个 AI 做接口对接/参数配置）

这份文档以“前端/调用方视角”描述接口：接口地址、入参、出参、错误码、以及推荐的调用方式与示例。

## 开发者网关用量与预算

开发者网关使用 `Authorization: Bearer <GATEWAY_BOOTSTRAP_KEY>`：

- `GET /v1/models`：模型目录及 USD/百万 Token 单价；自定义 Endpoint 未配置单价时 `pricing=null`。
- `POST /v1/chat/completions`：完成响应的 `usage` 包含 `estimated_cost_usd`。
- `GET /v1/usage/summary`：本月请求数、输入/输出 Token、估算费用和预算。
- `GET /v1/budget`：读取月度 Token/费用预算。
- `PUT /v1/budget`：更新 `monthlyTokenLimit`、`monthlyCostLimitUsd` 和 `hardLimit`。

费用是依据目录价计算的估算值，不替代模型提供商最终账单。单价可通过 `MODEL_PRICE_OVERRIDES_JSON` 覆盖。

## 项目、工作流与 Agent 预算

以下接口按组织与角色校验；当前单用户版本由 Worker 注入固定 Owner 身份，仅 Owner/Admin 可以修改，同组织成员可以读取：

- `GET /projects/{projectId}/budget`
- `PUT /projects/{projectId}/budget`
- `GET /workflow-runs/{workflowRunId}/budget`
- `PUT /workflow-runs/{workflowRunId}/budget`
- `GET /agents/{agentId}/budget`
- `PUT /agents/{agentId}/budget`

更新请求示例：

```json
{
  "tokenLimit": 100000,
  "costLimitUsd": 10,
  "hardLimit": true,
  "warningPercent": 80
}
```

Agent 预算请求额外包含 `concurrencyLimit`（1–100）。Agent 用量按组织隔离；并发限制始终硬执行，Token/费用是否硬拦截由 `hardLimit` 决定。

读取结果包含已结算的 `usage`、当前并发请求的 `reservedTokens / reservedCostUsd` 以及 `utilization`。硬限制在模型请求发出前通过单条条件写入原子预留，避免多个并行 Agent 同时读到相同余额后共同超支；请求结束或预留过期后按真实用量结算。

创建工作流时也可在 `POST /rooms/{roomId}/workflow-runs` 中传入 `tokenBudget`、`costBudgetUsd`、`hardBudgetLimit`、`budgetWarningPercent`。项目预算统计项目群聊和项目下工作流的用量；工作流预算只统计带该 `workflowRunId` 的调用。当前项目/工作流预算按累计总量计算，不自动按月清零。

## 可配置工作流 DAG

推荐先通过 `POST /projects/{projectId}/workflows` 创建草稿、`PUT /workflows/{workflowId}/draft` 保存草稿、`POST /workflows/{workflowId}/publish` 发布不可变版本，再向 `POST /rooms/{roomId}/workflow-runs` 提交 `requirement` 与 `workflowRevisionId`。为兼容旧调用，启动接口仍可直接提交 `workflow`，但工作台只使用发布版本。

```json
{
  "requirement": "开发活动报名系统",
  "workflow": {
    "id": "school-project-v1",
    "name": "学校项目协作流程",
    "version": 1,
    "nodes": [
      {
        "key": "plan",
        "name": "制定教学方案",
        "kind": "task",
        "agentRole": "teacher-lead",
        "dependencies": [],
        "rollbackTargets": [],
        "weight": 40
      },
      {
        "key": "approval",
        "name": "校长审批",
        "kind": "approval",
        "agentRole": "owner",
        "dependencies": ["plan"],
        "rollbackTargets": ["plan"],
        "weight": 10
      }
    ]
  }
}
```

节点类型为 `task | approval | review | merge`。没有相互依赖且处于同一拓扑层的节点会并行执行；下一层必须等待全部依赖成功。审批或审查节点至少要配置一个上游打回目标，多个目标中默认选择拓扑上最近的节点返工。当前 MVP 最多 30 个节点，不支持环路。节点可选配置 `position: { x, y }` 持久化画布坐标，以及 `condition`：来源必须是祖先节点，运算符支持 `equals | not_equals | exists | not_exists`；条件不满足会记录 `node.skipped` 并释放下游依赖。

## 工作流运行控制与恢复

以下接口仅组织 Owner/Admin 可操作，全部校验组织归属并写入工作流事件：

- `POST /workflow-runs/{runId}/control`，请求 `{ "action": "pause|resume|cancel" }`。
- `POST /workflow-runs/{runId}/node-runs/{nodeRunId}/retry`：为失败的 task/merge 创建新 attempt。
- `PUT /workflow-runs/{runId}/nodes/{nodeKey}/assignment`，请求 `{ "agentId": "..." }`。
- `GET /workflow-runs/{runId}/recovery`：列出失败节点、过期执行锁、自动审查失败和死信。
- `POST /workflow-runs/{runId}/restart-from-node`，请求 `{ "nodeKey": "frontend" }`：保留安全的已完成上游，创建从指定节点及其下游重新执行的派生运行。
- `POST /workflow-runs/{runId}/node-runs/{nodeRunId}/release-lease`：释放已过期租约并重新排队。
- `POST /workflow-runs/{runId}/node-runs/{nodeRunId}/manual-complete`：提交人工产出；仅显式 `optional` 节点支持 `action=skip`。

暂停会调用 Cloudflare Workflow `pause()`，同时令自动执行器和 Agent 领取接口停止分配新节点；已有执行锁按照现有租约完成或过期。继续调用 `resume()` 并恢复领取。取消调用 `terminate()`，将未完成节点标记为 `cancelled` 并清理租约。

改派仅允许目标群聊中的活跃 Agent，节点存在未过期租约时返回 `409`，避免负责人变化后旧 Agent 仍提交结果。运行详情的 `run.controlState` 为 `active | paused | cancelled`。

人工完成仍通过 Cloudflare Workflow 当前等待的 `node.completed:*` 事件推进，不会直接放行后续依赖。跳过动作只允许工作流定义中明确标记 `optional: true` 的 task/merge 节点。

定时维护对过期租约最多自动恢复两次，第三次写入 `workflow_dead_letters`。重新执行、人工完成或重新审查会把对应死信标记为已解决，但不会删除审计记录。

## 统一约定

### Base URL

本地（wrangler dev）：

- `http://localhost:3300/api`

线上（当前部署）：

- `https://api.market.twin-ai.online/api`

你给到的“完整 Chat 接口地址”为：

- `https://api.market.twin-ai.online/api/chat`

兼容性说明：

- Worker 同时支持无前缀与 `/api` 前缀：例如 `/chat` 与 `/api/chat` 都可用（推荐统一使用 `/api/*`）。

### Content-Type

- JSON 请求统一使用：`Content-Type: application/json`

### 身份认证

当前生产环境使用固定 Owner 身份，不要求终端用户提供登录令牌。OIDC 验证代码仅保留为历史兼容能力，不属于当前产品范围。

## 主 Agent 组队与群成员

- `POST /agents/team-plan`：提交 `requirement`；`createMissing=true` 时创建缺失的产品、技术负责人、独立审查、前端、后端和测试 Agent，并返回角色映射、数量和分类。
- `GET /rooms/{roomId}/members`：读取当前群聊活跃 Agent 及工作流顺序。
- `PUT /rooms/{roomId}/members`：owner/admin 提交 `agentIds`，原子更新群聊活跃成员及发言顺序，并同步 Durable Object 状态。
- `GET /rooms/{roomId}/workflow-runs`：读取群聊最近 50 次运行；工作台用它恢复最近未结束的运行并提供历史切换。

组队逻辑在服务端执行，不会为了规划团队而把需求发送给外部模型。

## 子 Agent 节点执行

子 Agent 使用 `ProjectRoomAgent` 签发的短期内部令牌，令牌 audience 为 `workflow:{runId}`：

- `POST /rooms/{roomId}/agents/{agentId}/execution-token`：owner/admin 提交 `workflowRunId`，为群内 Agent 签发 120 秒执行令牌。
- `GET /internal/workflow-runs/{runId}/node-runs/ready`：列出可领取或租约已过期的最新节点 attempt。
- `POST /internal/workflow-runs/{runId}/node-runs/{nodeRunId}/claim`：提交 `expectedVersion`，通过乐观锁领取节点。
- `POST /internal/workflow-runs/{runId}/node-runs/{nodeRunId}/heartbeat`：提交最新 `expectedVersion` 续租。
- `POST /internal/workflow-runs/{runId}/node-runs/{nodeRunId}/complete`：提交最新 `expectedVersion` 与 `output`；后端校验租约后保存输出并触发当前 Workflow 完成事件。

版本冲突、租约过期或所有者不匹配统一返回 `409`，执行器必须重新读取状态，不能覆盖其他 Agent 的结果。
节点会在创建 Workflow run 时写入 `workflow_node_assignments`；执行令牌的 Agent 身份必须与节点负责人一致，否则返回 `403`。

### CORS

- 预检请求：任意路径的 `OPTIONS` 返回 `204`，并带上 CORS 相关响应头。
- 允许来源由环境变量 `CORS_ORIGIN` 控制：
  - 未配置或为空：只允许同源请求
  - 逗号分隔：例如 `https://a.com,https://b.com`
  - 含 `*`：允许任意来源（返回 `*`）

### 通用错误响应

除流式接口外，错误通常为 JSON：

```json
{ "error": "..." }
```

注意：

- 如果你在浏览器里直接访问 `https://market-api.rowlandw3ai.shop/api/chat`（GET 请求），会得到 `404 {"error":"Not Found"}`，因为 `/chat` 只支持 `POST`。

## GET /api/health

用途：探活。

### Request

- Method: `GET`
- Path: `/api/health`（也可用 `/health`）

### Response

- `200 application/json`

```json
{ "ok": true }
```

### curl

```bash
curl -sS https://market-api.rowlandw3ai.shop/api/health
```

## GET /api/agents

用途：获取后端内置的 agent 列表（实际上是“模型列表 + 默认 systemPrompt/temperature”）。

### Request

- Method: `GET`
- Path: `/api/agents`（也可用 `/agents`）

### Response

- `200 application/json`

```ts
export type AgentListItem = {
  id: string
  name: string
  modelId: string
  systemPrompt: string
  temperature: number
  category: string
}

export type AgentListResponseBody = {
  items: AgentListItem[]
}
```

响应示例（节选）：

```json
{
  "items": [
    {
      "id": "doubao-pro-32k",
      "name": "中文长文本专家",
      "modelId": "doubao-pro-32k",
      "systemPrompt": "你是中文长文本处理专家，擅长分析、总结和创作长篇内容。回答时注重逻辑性和条理性，优先使用中文，必要时给出英文术语。",
      "temperature": 0.3
    }
  ]
}
```

### 重要规则

- 调用 `/api/chat` 时只传 `agentId`。模型、systemPrompt 和 temperature 由服务端 Agent 版本决定，客户端不能覆盖。

### curl

```bash
curl -sS https://market-api.rowlandw3ai.shop/api/agents | head -n 50
```

## POST /api/agents

用途：创建一个自定义 Agent（指定 modelId + 自定义 systemPrompt/temperature），用于后续 /api/chat 调用。

### Request

- Method: `POST`
- Path: `/api/agents`（也可用 `/agents`）
- Headers: `Content-Type: application/json`

入参类型：

```ts
export type CreateAgentRequestBody = {
  name: string
  modelId: string
  systemPrompt: string
  temperature?: number
}
```

### Response

- `201 application/json`

返回体类型与 GET /api/agents 的单个条目一致：

```ts
export type CreateAgentResponseBody = AgentListItem
```

### 常见错误与状态码

- `400 Invalid JSON body`：请求体不是合法 JSON
- `400 Invalid name`：name 为空或全是空白
- `400 Invalid modelId`：modelId 为空或全是空白
- `400 Unknown modelId`：modelId 不在后端支持列表中
- `400 Invalid systemPrompt`：systemPrompt 为空或全是空白

### curl

```bash
curl -sS \
  -H 'Content-Type: application/json' \
  -d '{"name":"自定义助手","modelId":"gpt-4o","systemPrompt":"你是一个专业助手","temperature":0.5}' \
  https://market-api.rowlandw3ai.shop/api/agents
```

## GET /api/models

用途：获取“模型列表”（modelId + 能力 + 推荐用途 + 默认 Agent 配置），用于前端创建 Agent 时做模型选择与提示。

### Request

- Method: `GET`
- Path: `/api/models`（也可用 `/models`）

### Response

- `200 application/json`

```ts
export type ModelCapabilities = {
  streaming: boolean
  tools: boolean
  vision: boolean
  json: boolean
}

export type ModelListItem = {
  id: number
  modelId: string
  provider: 'openai' | 'volcengine'
  displayName: string
  summary: string
  recommendedFor: readonly string[]
  capabilities: ModelCapabilities
  defaultAgent: {
    name: string
    systemPrompt: string
    temperature: number
  }
}

export type ModelListResponseBody = {
  items: readonly ModelListItem[]
}
```

### curl

```bash
curl -sS https://market-api.rowlandw3ai.shop/api/models | head -n 80
```

## GET /api/healthcheck

用途：检查后端当前 Provider 的配置情况，以及可用的模型列表（按 provider 归类）。

### Request

- Method: `GET`
- Path: `/api/healthcheck`（也可用 `/healthcheck`）

### Response

- `200 application/json`（成功）
- `500 application/json`（检查过程抛错）

类型定义：

```ts
export type ProviderId = 'openai' | 'volcengine'

export type HealthcheckResponseBody =
  | {
      status: 'ok'
      providers: Record<
        ProviderId,
        { configured: boolean; models: string[] }
      >
      timestamp: string
    }
  | {
      status: 'error'
      message: string
      providers: Record<ProviderId, { configured: false; models: never[] }>
      timestamp: string
    }
```

成功响应示例（节选）：

```json
{
  "status": "ok",
  "providers": {
    "volcengine": { "configured": true, "models": ["doubao-pro-32k", "doubao-lite"] },
    "openai": { "configured": false, "models": [] }
  },
  "timestamp": "2026-01-20T12:00:00.000Z"
}
```

### curl

```bash
curl -sS https://market-api.rowlandw3ai.shop/api/healthcheck
```

## POST /api/chat

用途：发送一组 UIMessage（Vercel AI SDK/AI SDK 的 UI 消息协议），返回 UI message stream（SSE）。

### Request

- Method: `POST`
- Path: `/api/chat`（也可用 `/chat`）
- Headers: `Content-Type: application/json`

入参类型（与后端实现一致）：

```ts
import type { UIMessage } from 'ai'

export type ChatRequestBody = {
  messages: UIMessage[]
  agentId: string
}
```

字段语义：

- `messages`：必填。UIMessage 数组。后端只校验它是数组；但随后会被 AI SDK 解析，因此请使用 `ai` 包的 UIMessage 结构。
- `agentId`：必填，且必须是当前组织可访问的 Agent。服务端忽略客户端伪造的模型、systemPrompt 和 temperature。

特殊行为：

- 如果 `modelId` 以 `doubao-seedream-` 开头：后端会返回一个“正常的 UI stream”，但内容会说明该模型不支持对话接口（这是后端显式写死的提示）。

### Response

成功：

- `200 text/event-stream`
- 响应头包含：`x-vercel-ai-ui-message-stream: v1`
- Body：AI SDK UI message stream（可直接交给 `@ai-sdk/react` / `ai` 的 transport 消费）

失败（非流式）：

- `4xx/5xx application/json`

```json
{ "error": "..." }
```

### 常见错误与状态码

- `400 Invalid JSON body`：请求体不是合法 JSON
- `400 Invalid messages`：`messages` 不是数组
- `400 Invalid modelId`：`modelId` 是空字符串（例如 `""` 或 `"   "`）
- `400 Missing modelId`：没有 `modelId`，同时后端无法取默认 agent（理论上不会发生，除非内置 agent 列表为空）
- `400 Unknown modelId: ...`：`modelId` 不在后端注册表中（错误信息会包含可用列表）
- `404 Not Found`：路径不存在，或使用了不支持的方法（例如 GET /api/chat）
- `500 ...`：调用模型/Provider 发生异常（由 Worker 统一捕获返回）

### 示例 1：使用 `@ai-sdk/react`（推荐，直接消费后端 stream）

```ts
import { Chat } from '@ai-sdk/react'
import { DefaultChatTransport, type UIMessage } from 'ai'

const chat = new Chat<UIMessage>({
  transport: new DefaultChatTransport({
    api: 'https://market-api.rowlandw3ai.shop/api/chat',
  }),
  messages: [],
})

await chat.sendMessage({
  id: 'u1',
  role: 'user',
  parts: [{ type: 'text', text: '你好' }],
})
```

### 示例 2：使用本仓库提供的轻量客户端（见 `src/docs/api.ts`）

```ts
import { createMarketApiClient } from './api'

const api = createMarketApiClient({
  apiBaseUrl: 'https://market-api.rowlandw3ai.shop/api',
})

const agents = await api.agents()
const firstAgent = agents.items[0]

const res = await api.chat({
  messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: '你好' }] }],
  modelId: firstAgent.modelId,
})

if (!res.ok) {
  const err = await res.json()
  throw new Error(err.error || `HTTP ${res.status}`)
}

console.log(res.headers.get('content-type'))
```

### 示例 3：curl（流式输出）

```bash
curl -N \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"id":"1","role":"user","parts":[{"type":"text","text":"你好"}]}]}' \
  https://market-api.rowlandw3ai.shop/api/chat
```
