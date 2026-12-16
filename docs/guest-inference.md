# 访客研发工作区与 Agent 推理治理

本记录更新 [早期验收记录](production-workflow-verification.md) 中的 OIDC 必选和返工限制。描述仓库配置，不代表生产环境已迁移。

## 身份与权限

浏览器用 Web Crypto 生成 256 位随机凭证，保存在本源 localStorage；后端分别哈希派生用户和组织 ID。凭证等同于该工作区权限，不能放在 URL 或日志中。相同浏览器配置文件共享身份，清除站点数据会丢失访问能力。共享电脑、跨设备同步、凭证撤销及找回仍需单独的账号方案。旧共享 org_local 不自动归给任何访客。

访客仅能在自己的组织操作；甲方审批按节点 ID 和版本竞争，过期或重复返回 409。已确认角色不可通过手动提交、改派或自行签发执行凭证绕过。最终验收可选择前端、后端、UI、PRD、技术方案、集成或测试，重新生成目标和后代的 attempt，保留其他分支。重走原图的门禁，使用同一运行预算。旧版本保留作审计。审查超限的例外放行必须填理由。

## Agent Infer 调研和成本

“Agent Infer”既可指 Agent 多轮推理，也有同名 [AgentInfer](https://github.com/wileyc427/AgentInfer)。后者是面向 .NET 的早期项目，重点是权限、类型化回复和工作流范围计量，不是可替换 OpenAI Key 的免费模型托管。当前 Worker 继续走 TypeScript 网关。

- 访客只允许 cf-llama-31-fast；即使错误配置两个外部 Key 与模型白名单，也不能经访客网关使用它们。额度不足时不降级到收费供应商。当前全局每日 100000 Token、估价 0.05 美元、同时两次模型调用，分支可并行就绪，实际限流排队。价格是估算，访客不付款。
- [Workers AI 定价](https://developers.cloudflare.com/workers-ai/platform/pricing/) 按账户共享每天 10000 Neurons，UTC 零点重置。付费账户超额可收费；应用计量不等于 Neurons，其他 Worker、推荐向量和失败请求还可能占用额度。仅在确认免费方案或账户级阻断后放行，不能以公共演示域名推断套餐。
- [OpenAI 缓存](https://developers.openai.com/api/docs/guides/prompt-caching) 依赖一致前缀。保持角色和输出契约在前、需求和动态输入在后。私聊仅取最近 16 条；执行输入剔除上游计量元数据，保留版本。普通任务最多 1400 输出 Token，审查 600，集成遵循供应商上限。优先减少返工与无效重试，不压缩冻结的接口契约。
- [DeepSeek 定价](https://api-docs.deepseek.com/quick_start/pricing/) 区分命中、未命中和时段。网关记录缓存读和推理 Token，均为输入/输出子集，不重复计费。预算按未命中价预留；当前估价不抵扣缓存折扣。未来按供应商、模型、时间对账，使用 (输入-命中)×未命中价+命中×缓存价+输出×输出价，再按百万单位换算。无命中字段时当前统计按 0，并不证明供应商未缓存。
- 如未来确需付费，单独使用非 guest 环境，通过 Worker Secret 配置 OPENAI_API_KEY 或 DEEPSEEK_API_KEY，使用不同的 GATEWAY_BOOTSTRAP_KEY 及 INTERNAL_TOKEN_SECRET。先验证模型与账单，再设置 VERIFIED_TEXT_MODELS、AUTO_AGENT_ALLOWED_PROVIDERS、AUTO_CHAT_ALLOWED_MODELS，禁止将供应商 Key 传入浏览器。当前没有启用这些外部付费路径。

## 本地复验与发布条件

Node 23.9 测试：npm run test:backend、npm run test:web、npm run typecheck:backend、npm run typecheck:web、npm run build:web。流程测试 apps/backend/src/workflows/guest.test.ts 使用内存 SQLite、全量迁移及真实网关逻辑，但替代了 Cloudflare 运行时和模型响应。基线 13 次工作流调用；最终退回前端共 18 次、技术方案 24 次、PRD 26 次，不含组队和私聊。

下载集成或交付节点 JSON 后，在独立验证主机准备可信本地 node:22-alpine 镜像和 Docker，再运行：

    node apps/backend/scripts/verify-delivery.mjs /path/to/delivery.json
    node --test apps/backend/scripts/verify-delivery.test.mjs

使用标准输入传入固定四个文件；不挂宿主目录、不拉取镜像、禁网、非 root、限制资源。输出文件摘要、时间及状态。仅代表生成测试的结果，不能证明业务正确；不应在共享生产 Worker 或开发机直接执行不可信代码。静态预览不执行脚本。尚未接入可信远程沙箱回执及独立业务用例，不能宣称已实现运行时自动验收。

发布前需确认免费账户边界，备份 D1 并处理旧运行，依次应用 0017、0018，前后端 guest 配套发布。旧运行默认不进入访客自动调度。先在隔离环境用两个浏览器验证访客隔离、群聊串行、断网重连、超限拒绝、真实模型交付和沙箱运行。实测前不修改线上共享库。
