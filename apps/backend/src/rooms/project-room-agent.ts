import {listAgents} from "../data/agents";
import {enabled} from "../lib/ai/availability";
import { consumePublicMessageRateLimit } from "../security/public-rate-limit";
import { Agent, type Connection, type ConnectionContext, type WSMessage } from "agents";
import type { Env } from "../api";
import { issueInternalToken } from "../auth";
import {
  executeRoomAgentTurn,
  getRoomChatMaxAttempts,
  getRoomChatPolicy,
  isRetryableRoomChatError,
  persistRoomTurnFailure,
} from "./chat-executor";
import {
  completeQueuedAgentTurn,
  createAgentTurnPlan,
  currentTurnAgent,
  enqueueAgentTurn,
  type AgentTurnPlan,
  type RoomAgentMember,
} from "./turn-router";

type RoomConnectionState = {
  clientAddress?: string;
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

export type UserRoomMessage = {
  type: "user-message";
  messageId: string;
  text: string;
  mentions: string[];
};

export type SubmittedRoomMessage = {
  accepted: boolean;
  messageId: string;
  senderId: string;
  text: string;
  mentions: string[];
  createdAt: string;
  currentAgentId: string | null;
  automationEnabled: boolean;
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
        const pausedMessageId = this.state.activeTurnPlan.messageId;
        this.setState({
          ...this.state,
          activeTurnPlan: null,
          pendingTurnPlans: [],
          processingTurn: null,
        });
        this.broadcast(JSON.stringify({
          type: "room.automation-paused",
          messageId: pausedMessageId,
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
      const maxAttempts = getRoomChatMaxAttempts(this.env);
      let finalError: unknown = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const reply = await executeRoomAgentTurn(this.env, {
            roomId: this.name,
            messageId: plan.messageId,
            agentId,
          });
          this.broadcast(JSON.stringify({ type: "room.agent-message", message: reply }));
          finalError = null;
          break;
        } catch (error) {
          finalError = error;
          if (attempt >= maxAttempts || !isRetryableRoomChatError(error)) break;
          this.broadcast(JSON.stringify({
            type: "room.turn-retrying",
            messageId: plan.messageId,
            agentId,
            attempt,
            maxAttempts,
          }));
          await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        }
      }
      if (finalError) {
        const failure = await persistRoomTurnFailure(this.env, {
          roomId: this.name,
          messageId: plan.messageId,
          agentId,
          attempts: maxAttempts,
          error: finalError,
        });
        this.broadcast(JSON.stringify({ type: "room.turn-failed", failure }));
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

  async submitUserMessage(message: UserRoomMessage, senderId: string): Promise<SubmittedRoomMessage> {
    if (
      message.type !== "user-message" ||
      typeof message.messageId !== "string" ||
      !message.messageId.trim() ||
      typeof message.text !== "string" ||
      !message.text.trim() ||
      message.text.length > 20_000 ||
      !Array.isArray(message.mentions) ||
      !message.mentions.every((mention) => typeof mention === "string")
    ) {
      throw new Error("Invalid room message");
    }
    let members=this.state.members;
    if(this.env.DB && getRoomChatPolicy(this.env).enabled){
      const scope=await this.env.DB.prepare("SELECT p.organization_id AS org FROM project_rooms r JOIN projects p ON p.id=r.project_id WHERE r.id=?1").bind(this.name).first<{org:string}>();
      if(!scope)throw new Error("群聊不存在");
      const available=new Set((await listAgents(this.env,{organizationId:scope.org})).filter(a=>enabled(this.env,a.modelId)).map(a=>a.id));
      members=this.state.members.filter(m=>available.has(m.agentId));
      if(!members.some(m=>m.active))throw new Error("群内没有可用智能体，请在成员设置中添加并同步");
    }
    const plan = createAgentTurnPlan({
      messageId: message.messageId,
      mentions: message.mentions,
      members,
    });
    const chatPolicy = getRoomChatPolicy(this.env);
    const configuredAgentLimit = Number(this.env.PUBLIC_MAX_AGENTS_PER_MESSAGE);
    const publicAgentLimit = Number.isInteger(configuredAgentLimit) && configuredAgentLimit > 0
      ? configuredAgentLimit
      : 3;
    const agentLimit = chatPolicy.enabled
      ? Math.min(publicAgentLimit, chatPolicy.maxAgentsPerTurn)
      : publicAgentLimit;
    if (plan.queue.length > agentLimit) {
      throw new Error(`单条消息最多可调度 ${agentLimit} 个 Agent`);
    }
    const automationEnabled = chatPolicy.enabled;
    const pending = this.state.pendingTurnPlans ?? [];
    if (automationEnabled && pending.length >= 100) {
      throw new Error("群聊待回复消息过多，请稍后重试");
    }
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
        senderId,
        JSON.stringify({ text: message.text.trim(), mentions: message.mentions }),
        message.messageId,
        createdAt,
      ).run();
      // D1 counts the sequence trigger too. Only a conflict writes zero rows.
      accepted = (inserted.meta.changes ?? 0) > 0;
    }

    const result: SubmittedRoomMessage = {
      accepted,
      messageId: message.messageId,
      senderId,
      text: message.text.trim(),
      mentions: message.mentions,
      createdAt,
      currentAgentId: currentTurnAgent(plan),
      automationEnabled,
    };
    if (!accepted) return result;

    if (automationEnabled) {
      this.setState({
        ...this.state,
        ...enqueueAgentTurn({ activeTurnPlan: this.state.activeTurnPlan, pendingTurnPlans: this.state.pendingTurnPlans ?? [] }, plan),
      });
    }
    this.broadcast(JSON.stringify({
      type: "room.user-message",
      roomId: this.name,
      message: { ...message, text: result.text, senderId, createdAt },
      turnPlan: plan,
      currentAgentId: result.currentAgentId,
    }));
    if (automationEnabled) {
      this.ensureTurnLoop();
    } else {
      this.broadcast(JSON.stringify({
        type: "room.automation-paused",
        messageId: message.messageId,
        reason: "消息已保存；群聊自动回复尚未启用",
      }));
    }
    return result;
  }

  onConnect(connection: Connection<RoomConnectionState>, context: ConnectionContext) {
    const userId = context.request.headers.get("x-agents-market-user-id");
    const organizationId = context.request.headers.get("x-agents-market-organization-id");
    const role = context.request.headers.get("x-agents-market-role") as RoomConnectionState["role"] | null;
    if (!userId || !organizationId || !role) throw new Error("Authenticated room context is missing");
    connection.setState({ userId, organizationId, role, clientAddress: context.request.headers.get("CF-Connecting-IP") ?? "unknown" });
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
    try {
      const identity=connection.state;
      if (!identity?.userId || identity.role==="viewer") throw new Error("没有发言权限");
      const limit=await consumePublicMessageRateLimit(new Request("https://internal/room",{
        headers:{"CF-Connecting-IP":identity.clientAddress || "unknown"}
      }),this.env);
      if(!limit.allowed) throw new Error(limit.window==="minute"?"发送过于频繁，请稍后重试":"今日群聊额度已用完");
      const result = await this.submitUserMessage(message, identity.userId);
      if (!result.accepted) {
        connection.send(JSON.stringify({ type: "room.message-duplicate", messageId: message.messageId }));
      }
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
