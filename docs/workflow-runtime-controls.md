# 工作流运行控制与故障恢复 MVP

更新日期：2026-11-27

## 双层控制状态

Cloudflare Workflow 实例负责真正的暂停、恢复和终止；D1 `workflow_runs.control_state` 负责应用层调度门禁和界面展示。控制接口先调用 Cloudflare 实例，成功后再更新 D1 并写入审计事件。

自动执行器和 Agent 领取接口只接受 `control_state=active` 的运行，防止工作流虽然暂停但外部执行器仍领取任务。已有租约不会被粗暴抢占，节点可以完成当前提交或等待租约过期。

工作台加载群聊时会读取最近运行，并自动恢复最近一个未结束的工作流。用户也可以在历史下拉框中查看已结束运行，或显式选择“新建运行”回到编辑状态。

## 取消

取消会终止 Cloudflare 实例，将 Workflow Run 标记为 `cancelled`，并把所有未完成节点标记为 `cancelled`、清空租约。已经成功的节点及制品保留用于审计，不删除历史记录。

## 失败节点重试

普通 task/merge 在自动执行达到上限并进入 `failed` 后，Owner/Admin 可以创建新的 `node_runs` attempt。新 attempt 复制原输入、清空输出和错误，以 `ready` 状态重新进入租约领取流程。审批和审查使用各自既有的打回/轮询恢复通道。

## Agent 改派

改派前必须同时满足：

- 操作者是组织 Owner/Admin。
- 目标 Agent 是当前群聊的活跃成员。
- 节点尚未成功或取消。
- 节点没有未过期执行租约。

改派更新 `workflow_node_assignments` 并写入 `node.reassigned` 事件，不修改已经冻结的工作流 revision。

## 后续能力

- 从指定 Cloudflare step 重启整个 errored 实例。
- 跳过明确标记为非关键的节点。
- 甲方人工提交节点产出并继续流程。
- 卡死租约巡检、死信列表、状态对账和自动修复。
- 控制操作失败后的 Cloudflare/D1 状态补偿事务。
