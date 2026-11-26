# Cloudflare 编排基础设施接入

当前代码已经包含 D1 schema、Agent 后端配置权、工作流 DAG、节点租约锁和群聊发言队列。默认配置只启用本地 D1，避免误操作线上账户。

## 线上资源接入顺序

1. 创建 D1 数据库 `agents-market`，把返回的 `database_id` 写入默认环境的 `[[d1_databases]]`，绑定名固定为 `DB`。
2. 执行 `npm run db:migrate:remote -w apps/backend`。
3. 创建 R2 bucket 保存 PRD、技术方案、代码包、测试报告和流程图 PNG；D1 的 `artifacts` 只保存版本、哈希和 R2 key。
4. 创建 Vectorize index 保存 Agent 能力向量；D1 继续作为 Agent 元数据与版本真相源。
5. 创建 R2 bucket `agents-market-artifacts` 和 Vectorize index `agents-market-agents`。
6. 配置 OIDC、Cloudflare Access 与 `INTERNAL_TOKEN_SECRET`，详见 [authentication.md](./authentication.md)。
7. Durable Object `ProjectRoomAgent` 和 Workflow `ProjectWorkflow` 已在 Wrangler 中声明；部署后 Workflow 负责耐久调度，节点状态与审计事件仍写入 D1。

## 当前执行边界

- 创建工作流时必须提交 `requirement`，最多 20,000 字符；原始需求写入 PRD 节点的不可变执行输入。
- `/agents/team-plan` 可按当前软件交付模板规划 6 类子 Agent，并在明确传入 `createMissing=true` 时补齐缺失角色；该步骤是本地确定性规划，不产生模型调用费用。
- owner/admin 可通过 `PUT /rooms/{roomId}/members` 随时同步群聊成员和 `@all` 发言顺序。
- Workflow 已负责 PRD、两次甲方审批、方案轮询、前后端并行、联调、交付轮询和最终验收，并支持最多 5 次打回。
- owner/admin 通过 `/rooms/{roomId}/agents/{agentId}/execution-token` 为群内 Agent 签发 120 秒、audience 绑定当前 Workflow 的执行令牌。Agent 先读取 `/internal/workflow-runs/{runId}/node-runs/ready`，再通过 `.../{nodeRunId}/claim` 领取节点，执行中调用 `.../heartbeat` 续租，最后调用 `.../complete` 提交输出。领取、续租和提交都校验节点版本、租约所有者、过期时间及群聊成员身份。
- 创建 Workflow run 时会把非审批节点固定分配给群内具体 Agent；分配综合角色关键词、Agent 分类和群聊顺序，并尽量让同一并行组使用不同 Agent。执行器只能看到和领取分配给自己的节点。
- 轮询审查事件同样校验节点负责人、群聊身份和节点 `reviewing` 状态，其他 Agent 不能代替独立审查 Agent 提交结论。
- 通用 `/internal/workflow-runs/{runId}/events` 保留给审批轮询等受信内部事件；浏览器用户只能提交甲方审批/驳回，不能伪造 Agent 完成事件。
- 仓库目前没有默认把需求和上游制品自动发送给第三方模型。启用自动执行器前，必须明确允许的数据分类、模型提供商、脱敏规则、预算和超时；否则 Workflow 会安全地停在 `ready` 状态等待受信执行器。

生产环境不要使用 `database_id = "local"`。`env.local` 只用于 `wrangler dev --env local` 和本地迁移。

## 并发规则

- 抢占任务使用 `node_runs.version` 的乐观锁，加 `lease_owner` / `lease_expires_at` 租约；更新影响行数不是 1 即视为抢占失败。
- 节点输出先在持有有效租约的前提下写入 D1，再向 Workflow 发送与当前 `node.ready` 后缀绑定的完成事件；Workflow 进入终态时清理租约。
- 工具调用必须带唯一 `idempotency_key`，重试前先读取 `tool_executions`。
- Agent 输出不直接覆盖制品，始终创建新版本并记录 `content_hash`。
- `workflow_events` 是只追加事件流；百分比是节点权重计算结果，不允许由 Agent 自报。
- 打回只允许指向工作流模板声明的 `rollbackTargets`，并创建新的 node attempt，不能改写旧执行记录。

## Token 与费用治理

- `gateway_usage_events` 按请求记录模型、输入/输出 Token 和估算费用，费用使用整数 micro-USD 保存，避免浮点累计误差。
- `gateway_budgets` 保存月度 Token 与费用预算，并支持软告警和硬拦截。
- 硬拦截使用 `gateway_budget_reservations` 原子预留请求上界；预留 3 分钟自动过期，避免 Worker 异常导致预算永久占用。
- 控制台请求前使用输入近似 Token 与最大输出 Token 计算上界；请求后使用提供商返回的实际 Token 重新估算。
- 模型单价集中在 `src/billing/pricing.ts`，可通过 `MODEL_PRICE_OVERRIDES_JSON` 覆盖。DeepSeek 旧别名和火山方舟自定义 Endpoint 必须按控制台实际模型配置单价。
- 费用均标记为估算，提供商账单仍是结算真相源。

## 线上资源状态

D1、R2、Vectorize、Durable Object 和 Workflow 已创建并部署。新增 migration 必须先执行远端迁移，再发布依赖新表的 Worker 版本。
