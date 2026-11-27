# 生产运维与恢复手册

## 日常检查

```bash
npm run smoke:production
```

该命令只读取健康检查、Agent、模型和项目列表，不创建、修改或删除业务数据。

Worker 已启用 Cloudflare Observability、源码映射和结构化日志。重点关注：

- `http.request`：HTTP 5xx 或耗时超过 3 秒的请求，包含 requestId、路径、状态码与耗时。
- `scheduled.maintenance`：卡死节点恢复、死信升级、定时执行器和限流记录清理结果。
- `scheduled.maintenance.failed`：定时任务失败，需要立即检查 Worker Logs / Issues。

## D1 备份与时间点恢复

Cloudflare D1 Time Travel 默认启用，无需额外创建定时备份。当前计划的可恢复窗口取决于 Cloudflare 套餐。

官方参考：[D1 Time Travel 与备份](https://developers.cloudflare.com/d1/reference/time-travel/)；[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)。

只读查看当前恢复书签：

```bash
npx wrangler d1 time-travel info agents-market --remote
```

查看指定时间对应的书签：

```bash
npx wrangler d1 time-travel info agents-market --remote --timestamp="2026-11-27T12:00:00Z"
```

恢复会原地覆盖数据库并中断正在执行的查询，属于破坏性操作。必须先记录当前书签、确认事故时间、暂停写入，并由项目所有者明确批准后才可执行：

```bash
npx wrangler d1 time-travel restore agents-market --remote --bookmark=<bookmark>
```

需要保存超过 Time Travel 窗口的快照时，再增加 D1 导出到 R2 的独立 Workflow；MVP 暂以平台自动时间点恢复为主。

## 发布后验收

1. 后端类型检查与 89+ 测试全部通过。
2. 前端类型检查、组件测试和生产构建通过。
3. 应用 D1 migration 后再部署 Worker。
4. 部署 Pages，确认 `_headers` 生效。
5. 运行 `npm run smoke:production`。
6. 在隔离项目验证群聊历史、`@all` 顺序、工作流版本和预算预留释放。
7. 检查 `recovery.scanned / recovered / deadLettered`；正常无卡死时均为 0。

## 工作流卡死与死信

定时维护每分钟先处理过期执行锁，再领取新任务。单个节点前两次租约过期会自动重新排队；第三次会停止自动重试并进入死信。甲方可以在工作台故障恢复中心选择节点重试、人工完成或重新审查。若需要从更早步骤重新开始，应先暂停活动运行，再使用“派生重启”；系统会创建新运行，不会改写原审计记录。

## 上游模型故障

当供应商不可用时，系统最多重试三次并把失败作为系统消息写入群聊；预算预留必须归零。不要通过无限重试解决供应商故障，应切换到已开通的模型端点后重新验证。
