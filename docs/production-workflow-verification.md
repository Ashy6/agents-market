# 软件研发工作流：生产验收记录

当前结论：本地编排验证通过，未通过生产放行。参见 [流程图](multi-agent-workflow.svg)。

## 发布顺序

1. 建立独立的预发布 D1、Workflow、Durable Object 和存储资源，不复用匿名演示库。备份并先应用 0017_room_sequence.sql；新代码查询 sequence_no，不能先发代码。老实例的审批事件没有版本后缀，须排空或隔离，不能直接切换。
2. 使用 AUTH_MODE=oidc，配置 OIDC_ISSUER、OIDC_AUDIENCE、OIDC_JWKS_URL，核对前端登录、组织映射和 owner 身份。对匿名、viewer、跨组织用户做负向测试。禁止把匿名演示的固定用户当审批人。
3. 通过 Worker Secret 分别注入 OPENAI_API_KEY、GATEWAY_BOOTSTRAP_KEY、INTERNAL_TOKEN_SECRET；不得进入 VITE 变量、群聊或日志。先用合成请求检查模型、费用与限额，再在隔离环境配置 VERIFIED_TEXT_MODELS=gpt-5.4-mini、AUTO_CHAT_ALLOWED_MODELS=gpt-5.4-mini、AUTO_AGENT_ALLOWED_PROVIDERS=openai。模型列举成功不代表可推理。
4. 确认预算、限流、告警和停止开关后，预发布设置 AUTO_AGENT_EXECUTION=enabled、AUTO_AGENT_MAX_OUTPUT_TOKENS=4096、AUTO_AGENT_MAX_PARALLEL=3，按实际配额设置全局并发。自动执行仅接受已发布标准软件图和硬预算。先用新项目验证；旧实例不能假设已具备相同保护。
5. 走通组队确认、PRD 审查与打回、技术冻结、三路开发审查、集成、测试、质量审查、最终验收。核对集成、最终验收及交付节点的四个文件。浏览器只预览源码，不执行生成代码。

## 本地验证

Node 23.9，后端 Jest 101 项、前端 Vitest 15 项，双端类型检查及前端构建通过。工作流测试使用 SQLite 和真实审批 API，模拟 Workflow 事件及模型，不是 Cloudflare 集成测试。迁移用同时间戳历史消息、重复消息和两个房间验证。OpenAI 官方网络探测超时，未确定密钥有效性。

## 尚未放行

- 隔离构建与自动运行生成的测试，记录文件摘要、退出码、日志和验收人；模型文本不能证明测试通过。四文件格式不覆盖任意工程。
- 需求或架构级打回需要使所有下游失效并重走审批；当前默认回到最近修正节点。审查超限的例外放行需要有依据的人工记录。
- 验证审批认领与事件投递之间宕机的补偿、群聊落库与排队之间断电恢复、并行超预算及费用对账、跨租户与旧实例隔离。
- 验证多实例同时请求的成本上限、真实 OpenAI 使用量、密钥轮换、RAG 组队和临时角色回收；未完成前保持公网自动执行关闭。
