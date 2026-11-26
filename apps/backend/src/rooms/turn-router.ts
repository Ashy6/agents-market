export type RoomAgentMember = {
  agentId: string;
  workflowOrder: number;
  active: boolean;
};

export type AgentTurnPlan = {
  messageId: string;
  queue: string[];
  completed: string[];
};

export type AgentTurnQueue = {
  activeTurnPlan: AgentTurnPlan | null;
  pendingTurnPlans: AgentTurnPlan[];
};

export function createAgentTurnPlan(input: {
  messageId: string;
  mentions: string[];
  members: RoomAgentMember[];
}): AgentTurnPlan {
  const activeMembers = input.members
    .filter((member) => member.active)
    .sort((a, b) => a.workflowOrder - b.workflowOrder || a.agentId.localeCompare(b.agentId));
  const activeIds = new Set(activeMembers.map((member) => member.agentId));
  const mentionsAll = input.mentions.includes("all");
  const queue = mentionsAll
    ? activeMembers.map((member) => member.agentId)
    : [...new Set(input.mentions)].filter((agentId) => activeIds.has(agentId));

  if (queue.length === 0) {
    throw new Error("消息必须 @ 至少一个群内 Agent，或使用 @all");
  }
  return { messageId: input.messageId, queue, completed: [] };
}

export function currentTurnAgent(plan: AgentTurnPlan): string | null {
  return plan.queue[0] ?? null;
}

export function completeAgentTurn(plan: AgentTurnPlan, agentId: string): AgentTurnPlan {
  const expected = currentTurnAgent(plan);
  if (expected !== agentId) {
    throw new Error(`Agent ${agentId} cannot reply now; waiting for ${expected ?? "nobody"}`);
  }
  return {
    ...plan,
    queue: plan.queue.slice(1),
    completed: [...plan.completed, agentId],
  };
}

export function enqueueAgentTurn(queue: AgentTurnQueue, plan: AgentTurnPlan): AgentTurnQueue {
  return queue.activeTurnPlan
    ? { ...queue, pendingTurnPlans: [...queue.pendingTurnPlans, plan] }
    : { ...queue, activeTurnPlan: plan };
}

export function completeQueuedAgentTurn(queue: AgentTurnQueue, agentId: string): AgentTurnQueue {
  if (!queue.activeTurnPlan) throw new Error("No active Agent turn plan");
  const next = completeAgentTurn(queue.activeTurnPlan, agentId);
  if (next.queue.length > 0) return { ...queue, activeTurnPlan: next };
  return {
    activeTurnPlan: queue.pendingTurnPlans[0] ?? null,
    pendingTurnPlans: queue.pendingTurnPlans.slice(1),
  };
}
