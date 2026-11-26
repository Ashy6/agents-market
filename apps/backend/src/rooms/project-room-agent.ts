import { Agent, type Connection, type ConnectionContext, type WSMessage } from "agents";
import type { Env } from "../api";
import { issueInternalToken } from "../auth";
import {
  completeAgentTurn as advanceAgentTurn,
  createAgentTurnPlan,
  currentTurnAgent,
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
    workflowRunId: null,
    workflowProgress: 0,
  };

  async configureMembers(members: RoomAgentMember[]): Promise<void> {
    const unique = new Map(members.map((member) => [member.agentId, member]));
    this.setState({ ...this.state, members: [...unique.values()] });
    this.broadcast(JSON.stringify({ type: "room.members-updated", members: this.state.members }));
  }

  async updateWorkflowProgress(workflowRunId: string, progress: number): Promise<void> {
    this.setState({
      ...this.state,
      workflowRunId,
      workflowProgress: Math.max(0, Math.min(100, progress)),
    });
    this.broadcast(JSON.stringify({
      type: "workflow.progress",
      workflowRunId,
      progress: this.state.workflowProgress,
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
    const next = advanceAgentTurn(plan, agentId);
    this.setState({ ...this.state, activeTurnPlan: next.queue.length > 0 ? next : null });
    this.broadcast(JSON.stringify({
      type: "room.turn-completed",
      messageId,
      completedAgentId: agentId,
      nextAgentId: currentTurnAgent(next),
    }));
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
      this.setState({ ...this.state, activeTurnPlan: plan });

      if (this.env.DB) {
        await this.env.DB.prepare(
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
          new Date().toISOString(),
        ).run();
      }

      this.broadcast(JSON.stringify({
        type: "room.user-message",
        roomId: this.name,
        message,
        turnPlan: plan,
        currentAgentId: currentTurnAgent(plan),
      }));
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
