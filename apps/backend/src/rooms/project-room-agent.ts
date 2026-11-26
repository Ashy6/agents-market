import { Agent, type Connection, type ConnectionContext, type WSMessage } from "agents";
import type { Env } from "../api";
import { issueInternalToken } from "../auth";
import { executeRoomAgentTurn, getRoomChatPolicy } from "./chat-executor";
import {
  completeQueuedAgentTurn,
  createAgentTurnPlan,
  currentTurnAgent,
  enqueueAgentTurn,
  type AgentTurnPlan,
  type RoomAgentMember,
} from "./turn-router";

type RoomConnectionState = {
  userId: string;
  organizationId: string;
  role: "owner" | "admin" | "member" | "viewer";
};

type ProjectRoomState = {
  members: RoomAgentMember[];
  activeTurnPlan: AgentTurnPlan | null;
  pendingTurnPlans: AgentTurnPlan[];
  processingTurn: { messageId: string; agentId: string; startedAt: string } | null;
  workflowRunId: string | null;
  workflowProgress: number;
};

type UserRoomMessage = {
  type: "user-message";
  messageId: string;
  text: string;
  mentions: string[];
};

export class ProjectRoomAgent extends Agent<Env, ProjectRoomState> {
  initialState: ProjectRoomState = {
    members: [],
    activeTurnPlan: null,
    pendingTurnPlans: [],
    processingTurn: null,
    workflowRunId: null,
    workflowProgress: 0,
  };

  private turnLoopPromise: Promise<void> | null = null;

  onStart(): void {
    this.ensureTurnLoop();
  }

  private ensureTurnLoop(): void {
    if (this.turnLoopPromise || !this.state.activeTurnPlan) return;
    const loop = this.processTurnLoop().finally(() => {
      this.turnLoopPromise = null;
      if (this.state.activeTurnPlan && getRoomChatPolicy(this.env).enabled) {
        this.ensureTurnLoop();
      }
    });
    this.turnLoopPromise = loop;
    this.ctx.waitUntil(loop);
  }

  private async processTurnLoop(): Promise<void> {
    while (this.state.activeTurnPlan) {
      if (!getRoomChatPolicy(this.env).enabled) {
        this.setState({ ...this.state, processingTurn: null });
        this.broadcast(JSON.stringify({
          type: "room.automation-paused",
          messageId: this.state.activeTurnPlan.messageId,
          reason: "群聊自动回复尚未启用",
        }));
        return;
      }
      const plan = this.state.activeTurnPlan;
      const agentId = currentTurnAgent(plan);
      if (!agentId) {
        const pending = this.state.pendingTurnPlans ?? [];
        this.setState({
          ...this.state,
          activeTurnPlan: pending[0] ?? null,
          pendingTurnPlans: pending.slice(1),
          processingTurn: null,
        });
        continue;
      }
      this.setState({
        ...this.state,
        processingTurn: { messageId: plan.messageId, agentId, startedAt: new Date().toISOString() },
      });
      this.broadcast(JSON.stringify({ type: "room.agent-typing", messageId: plan.messageId, agentId }));
      try {
        const reply = await executeRoomAgentTurn(this.env, {
          roomId: this.name,
          messageId: plan.messageId,
          agentId,
        });
        this.broadcast(JSON.stringify({ type: "room.agent-message", message: reply }));
      } catch (error) {
        this.broadcast(JSON.stringify({
          type: "room.turn-failed",
          messageId: plan.messageId,
          agentId,
          error: error instanceof Error ? error.message : "Agent 回复失败",
        }));
      }

      const current = this.state.activeTurnPlan;
      if (!current || current.messageId !== plan.messageId || currentTurnAgent(current) !== agentId) {
        continue;
      }
      const pending = this.state.pendingTurnPlans ?? [];
      const queue = completeQueuedAgentTurn({ activeTurnPlan: current, pendingTurnPlans: pending }, agentId);
      this.setState({
        ...this.state,
        ...queue,
        processingTurn: null,
      });
      this.broadcast(JSON.stringify({
        type: "room.turn-completed",
        messageId: plan.messageId,
        completedAgentId: agentId,
        nextAgentId: queue.activeTurnPlan ? currentTurnAgent(queue.activeTurnPlan) : null,
      }));
    }
  }

  async configureMembers(members: RoomAgentMember[]): Promise<void> {
    const unique = new Map(members.map((member) => [member.agentId, member]));
    this.setState({ ...this.state, members: [...unique.values()] });
    this.broadcast(JSON.stringify({ type: "room.members-updated", members: this.state.members }));
  }

  async updateWorkflowProgress(
    workflowRunId: string,
    progress: number,
    node?: { nodeKey: string; status: string; progress: number },
  ): Promise<void> {
    this.setState({
      ...this.state,
      workflowRunId,
      workflowProgress: Math.max(0, Math.min(100, progress)),
    });
    this.broadcast(JSON.stringify({
      type: "workflow.progress",
      workflowRunId,
      progress: this.state.workflowProgress,
      node,
    }));
  }

  async issueWorkflowEventToken(workflowRunId: string, agentId: string): Promise<string> {
    if (!this.state.members.some((member) => member.active && member.agentId === agentId)) {
      throw new Error("Agent is not an active room member");
    }
    return issueInternalToken(this.env, {
      subject: `agent:${agentId}:room:${this.name}`,
      audience: `workflow:${workflowRunId}`,
      workflowRunId,
      expiresInSeconds: 120,
    });
  }

  async completeAgentTurn(agentId: string, messageId: string): Promise<void> {
    const plan = this.state.activeTurnPlan;
    if (!plan || plan.messageId !== messageId) throw new Error("Turn plan is no longer active");
    const pending = this.state.pendingTurnPlans ?? [];
    const queue = completeQueuedAgentTurn({ activeTurnPlan: plan, pendingTurnPlans: pending }, agentId);
    this.setState({
      ...this.state,
      ...queue,
      processingTurn: null,
    });
    this.broadcast(JSON.stringify({
      type: "room.turn-completed",
      messageId,
      completedAgentId: agentId,
      nextAgentId: queue.activeTurnPlan ? currentTurnAgent(queue.activeTurnPlan) : null,
    }));
    this.ensureTurnLoop();
  }

  onConnect(connection: Connection<RoomConnectionState>, context: ConnectionContext) {
    const userId = context.request.headers.get("x-agents-market-user-id");
    const organizationId = context.request.headers.get("x-agents-market-organization-id");
    const role = context.request.headers.get("x-agents-market-role") as RoomConnectionState["role"] | null;
    if (!userId || !organizationId || !role) throw new Error("Authenticated room context is missing");
    connection.setState({ userId, organizationId, role });
    connection.send(JSON.stringify({ type: "room.state", roomId: this.name, state: this.state }));
  }

  async onMessage(connection: Connection<RoomConnectionState>, raw: WSMessage): Promise<void> {
    if (typeof raw !== "string") {
      connection.send(JSON.stringify({ type: "error", error: "Binary room messages are not supported" }));
      return;
    }
    let message: UserRoomMessage;
    try {
      message = JSON.parse(raw) as UserRoomMessage;
    } catch {
      connection.send(JSON.stringify({ type: "error", error: "Room message must be valid JSON" }));
      return;
    }
    if (
      message.type !== "user-message" ||
      typeof message.messageId !== "string" ||
      typeof message.text !== "string" ||
      !Array.isArray(message.mentions)
    ) {
      connection.send(JSON.stringify({ type: "error", error: "Invalid room message" }));
      return;
    }
    try {
      const plan = createAgentTurnPlan({
        messageId: message.messageId,
        mentions: message.mentions,
        members: this.state.members,
      });
      const pending = this.state.pendingTurnPlans ?? [];
      if (pending.length >= 100) throw new Error("群聊待回复消息过多，请稍后重试");
      let accepted = true;
      const createdAt = new Date().toISOString();
      if (this.env.DB) {
        const inserted = await this.env.DB.prepare(
          `INSERT INTO chat_messages
            (id, room_id, sender_type, sender_id, content_json, reply_to_id, idempotency_key, created_at)
           VALUES (?1, ?2, 'user', ?3, ?4, NULL, ?5, ?6)
           ON CONFLICT(room_id, idempotency_key) DO NOTHING`,
        ).bind(
          message.messageId,
          this.name,
          connection.state?.userId ?? "unknown",
          JSON.stringify({ text: message.text, mentions: message.mentions }),
          message.messageId,
          createdAt,
        ).run();
        accepted = (inserted.meta.changes ?? 0) === 1;
      }

      if (!accepted) {
        connection.send(JSON.stringify({ type: "room.message-duplicate", messageId: message.messageId }));
        return;
      }
      this.setState({
        ...this.state,
        ...enqueueAgentTurn({ activeTurnPlan: this.state.activeTurnPlan, pendingTurnPlans: pending }, plan),
      });

      this.broadcast(JSON.stringify({
        type: "room.user-message",
        roomId: this.name,
        message: { ...message, senderId: connection.state?.userId ?? "unknown", createdAt },
        turnPlan: plan,
        currentAgentId: currentTurnAgent(plan),
      }));
      this.ensureTurnLoop();
    } catch (error) {
      connection.send(JSON.stringify({
        type: "error",
        error: error instanceof Error ? error.message : "Unable to route room message",
      }));
    }
  }

  onRequest(request: Request): Response {
    if (request.method === "GET" && new URL(request.url).pathname.endsWith("/status")) {
      return Response.json({ roomId: this.name, state: this.state });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  }
}
