# Agent Market 问答知识库

本目录把产品讨论、架构决策和实现经验整理成可持续维护的问答知识库。回答描述的是当前项目采用的方案；当代码行为变化时，应同步更新对应文档。

## 基础认知

1. [AI Agent 的发展阶段](./01-agent-evolution.md)
2. [多 Agent 的角色与组织](./02-multi-agent-roles.md)
3. [主 Agent、子 Agent 与团队规划](./03-team-planning-and-rag.md)

## 编排与协作

4. [工作流建模与状态机](./04-workflow-orchestration.md)
5. [串行、并行与汇聚](./05-serial-parallel-execution.md)
6. [并发锁、租约和幂等](./06-locking-and-idempotency.md)
7. [群聊、@指定 Agent 与 @all](./07-group-chat-routing.md)
8. [审批、轮询审查和打回](./08-review-and-rollback.md)

## 平台与数据

9. [Cloudflare 部署架构](./09-cloudflare-architecture.md)
10. [多租户、数据安全与权限](./10-security-and-tenancy.md)
11. [OIDC 与 Auth0 MVP](./11-oidc-and-auth0.md)
12. [Token、价格和预算](./12-token-cost-and-budget.md)
13. [制品、输出与版本](./13-artifacts-and-outputs.md)
14. [审计、监控与故障恢复](./14-audit-observability-recovery.md)

## 产品与交付

15. [MVP 范围和实施顺序](./15-mvp-scope-and-roadmap.md)
16. [测试、部署和上线检查](./16-testing-deployment-checklist.md)

相关过程文档：

- [Auth0 单用户 MVP 配置与实施记录](../auth0-mvp-setup.md)
- [产品后续开发路线图](../product-roadmap.md)
- [身份认证与令牌边界](../authentication.md)
- [Cloudflare 编排部署](../cloudflare-orchestration-setup.md)
