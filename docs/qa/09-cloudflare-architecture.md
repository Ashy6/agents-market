# Cloudflare 部署架构

## 问：Pages 在系统中负责什么？

答：Pages 托管 React/Vite 前端静态资源。它不保存模型密钥，也不直接执行需要可信权限的业务逻辑。

## 问：Workers 负责什么？

答：Workers 提供鉴权、API、模型网关、预算控制、编排接口和租户边界，是浏览器与后端资源之间的可信入口。

## 问：Durable Object 为什么适合群聊？

答：同一个房间可以路由到同一个有状态实例，便于维护 WebSocket、串行发言队列和房间级顺序。

## 问：Cloudflare Workflows 用来做什么？

答：Workflows 承载长时间、可等待事件的编排，例如等待甲方审批、等待 Agent 完成或多轮审查。

## 问：D1、R2 和 Vectorize 分别保存什么？

答：D1 保存业务状态和事件；R2 保存文件制品；Vectorize 保存用于语义检索的 Agent 或知识向量。

## 问：为什么不能把所有逻辑都放在 Durable Object？

答：Durable Object 适合局部顺序和实时连接，不应成为唯一业务数据库。可查询、可审计的长期状态仍应写入 D1。
