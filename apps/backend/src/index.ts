import { consumePublicMessageRateLimit } from "./security/public-rate-limit";
import { handleGateway } from "./gateway";
import {
  downloadArtifact,
  downloadNodeOutput,
  listWorkflowArtifacts,
  uploadArtifact,
} from "./artifacts/api";
export { ProjectWorkflow } from "./workflows/project-workflow";
export { ProjectRoomAgent } from "./rooms/project-room-agent";
import {
  AuthenticationError,
  authenticateCloudflareAdmin,
  authenticateInternalToken,
  authenticateUser,
  issueInternalToken,
  optionalUser,
  provisionUserIdentity,
  type UserAuthContext,
} from "./auth";
import { routeAgentRequest } from "agents";
import { getRoomAccess } from "./rooms/access";
import {
  claimNodeExecution,
  completeNodeExecution,
  heartbeatNodeExecution,
  listReadyNodeExecutions,
} from "./orchestration/execution-api";
import { planAgentTeam } from "./orchestration/team-plan";
import { getRoomChatPolicy } from "./rooms/chat-executor";
import {
  getAutomaticExecutorPolicy,
  runAutomaticExecutions,
} from "./orchestration/automatic-executor";
import { getExecutionAudit } from "./orchestration/execution-audit";
import {
  createWorkflowDefinition,
  listWorkflowRevisions,
  listWorkflowDefinitions,
  publishWorkflowDefinition,
  restoreWorkflowRevision,
  updateWorkflowDraft,
} from "./orchestration/definitions-api";
import {
  controlWorkflowRun,
  reassignWorkflowNode,
  retryFailedNode,
} from "./orchestration/control-api";
import {
  listRecoveryIssues,
  manuallyCompleteNode,
  recoverStuckWorkflowNodes,
  releaseExpiredNodeLease,
  restartWorkflowFromNode,
} from "./orchestration/recovery-api";
import { readScopedBudget, updateScopedBudget } from "./billing/scoped-budgets";
import { readAgentBudget, updateAgentBudget } from "./billing/agent-budgets";
import { cleanupPublicRateLimits } from "./security/public-rate-limit";
import {
  createProject,
  createProjectRoom,
  createWorkflowRun,
  getWorkflowRun,
  issueAgentExecutionToken,
  listProjectRoomMembers,
  listRoomMessages,
  submitRoomMessage,
  listRoomWorkflowRuns,
  listProjectRooms,
  listProjects,
  retryAutomaticReview,
  sendWorkflowEvent,
  updateProjectRoomMembers,
} from "./rooms/api";
import {
  getCorsHeaders,
  isCorsOriginAllowed,
  handleAgentRecommend,
  handleAgents,
  handleChat,
  handleCreateAgent,
  handleDeleteAgent,
  handleHealthcheck,
  handleModels,
  handleUpdateAgent,
  handleSoftwareDevelopmentWorkflowTemplate,
  jsonResponse,
  type Env,
} from "./api";

function authenticationErrorResponse(error: unknown, headers: HeadersInit): Response {
  const status = error instanceof AuthenticationError ? error.status : 500;
  const message = error instanceof AuthenticationError ? error.message : "Authentication failed";
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Cache-Control", "no-store");
  if (status === 401) responseHeaders.set("WWW-Authenticate", "Bearer");
  return jsonResponse({ error: message }, { status, headers: responseHeaders });
}

async function requireUser(
  request: Request,
  env: Env,
  corsHeaders: HeadersInit,
): Promise<UserAuthContext | Response> {
  try {
    const auth = await authenticateUser(request, env);
    await provisionUserIdentity(env.DB, auth);
    return auth;
  } catch (error) {
    return authenticationErrorResponse(error, corsHeaders);
  }
}

// Worker 入口（Cloudflare Workers）
// - GET  /health       健康检查
// - GET  /agents       获取后端内置 agents 列表
// - POST /chat         发送聊天消息，返回 UI 消息流（SSE）
//
// 同时支持 /api 前缀（例如 /api/chat、/api/agents）。

const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const corsHeaders = getCorsHeaders(request, env);
    const pathname = url.pathname.startsWith("/api/")
      ? url.pathname.slice("/api".length)
      : url.pathname === "/api"
      ? "/"
      : url.pathname;

    if (!isCorsOriginAllowed(request, env)) {
      return jsonResponse(
        { error: "Origin not allowed" },
        { status: 403, headers: corsHeaders }
      );
    }

    if (env.AUTH_MODE==="guest" && request.method==="POST" &&
        /\/(execution-token|manual-complete|assignment)$/.test(pathname))
      return jsonResponse({error:"访客流程锁定已确认的角色和执行版本，不能手工代替 Agent 执行"},{status:403,headers:corsHeaders});
    // 处理 CORS 预检请求（浏览器在跨域 POST/带自定义头时会先发 OPTIONS）
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (env.AUTH_MODE === "guest" && request.method === "POST" &&
        (pathname === "/chat" || pathname.includes("team-plan") || pathname === "/automation/executor/run" || pathname.endsWith("/workflow-runs"))) {
      const quota=await consumePublicMessageRateLimit(request,env);
      if (!quota.allowed) return jsonResponse({error:"免费请求次数已达上限，请稍后重试"},{status:429,headers:corsHeaders});
    }

    if (pathname.startsWith("/v1/")) {
      return handleGateway(request, env, pathname);
    }

    if (pathname === "/auth/me" && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return jsonResponse({ user: auth }, { status: 200, headers: corsHeaders });
    }

    if (pathname === "/auth/admin/me" && request.method === "GET") {
      try {
        const admin = await authenticateCloudflareAdmin(request, env);
        return jsonResponse({ admin }, { status: 200, headers: corsHeaders });
      } catch (error) {
        return authenticationErrorResponse(error, corsHeaders);
      }
    }

    if (pathname === "/automation/executor" && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return jsonResponse(
        {
          policy: getAutomaticExecutorPolicy(env),
          chatPolicy: getRoomChatPolicy(env),
        },
        { status: 200, headers: corsHeaders },
      );
    }

    if (pathname === "/automation/executor/run" && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      if (auth.organizationRole !== "owner" && auth.organizationRole !== "admin") {
        return jsonResponse(
          { error: "Only organization owners and admins can run the executor" },
          { status: 403, headers: corsHeaders },
        );
      }
      return jsonResponse(
        await runAutomaticExecutions(env, auth.organizationId),
        { status: 200, headers: corsHeaders },
      );
    }

    const socketTokenMatch = /^\/rooms\/([^/]+)\/socket-token$/.exec(pathname);
    if (socketTokenMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      const roomId = decodeURIComponent(socketTokenMatch[1]);
      const access = await getRoomAccess(env.DB, roomId, auth.userId);
      if (!access || access.organizationId !== auth.organizationId) {
        return jsonResponse({ error: "Room not found" }, { status: 404, headers: corsHeaders });
      }
      try {
        const token = await issueInternalToken(env, {
          subject: auth.userId,
          audience: `room:${roomId}`,
          expiresInSeconds: 60,
        });
        return jsonResponse({ token, expiresInSeconds: 60 }, { status: 201, headers: corsHeaders });
      } catch (error) {
        return authenticationErrorResponse(error, corsHeaders);
      }
    }

    const executionTokenMatch = /^\/rooms\/([^/]+)\/agents\/([^/]+)\/execution-token$/.exec(pathname);
    if (executionTokenMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return issueAgentExecutionToken(
        request,
        env,
        auth,
        decodeURIComponent(executionTokenMatch[1]),
        decodeURIComponent(executionTokenMatch[2]),
      );
    }

    if (pathname.startsWith("/agent-rooms/")) {
      if (!env.ProjectRoomAgent || !env.DB) {
        return jsonResponse({ error: "ProjectRoomAgent and D1 bindings are required" }, { status: 503, headers: corsHeaders });
      }
      const routed = await routeAgentRequest(request, env, {
        prefix: "agent-rooms",
        cors: corsHeaders,
        onBeforeConnect: async (incoming, route) => {
          try {
            const url = new URL(incoming.url);
            const token = url.searchParams.get("socket_token");
            if (!token) return jsonResponse({ error: "Socket token required" }, { status: 401 });
            const internal = await authenticateInternalToken(token, env, `room:${route.name}`);
            const access = await getRoomAccess(env.DB, route.name, internal.subject);
            if (!access) return jsonResponse({ error: "Room access denied" }, { status: 403 });
            url.searchParams.delete("socket_token");
            const headers = new Headers(incoming.headers);
            headers.set("x-agents-market-user-id", internal.subject);
            headers.set("x-agents-market-organization-id", access.organizationId);
            headers.set("x-agents-market-role", access.role);
            return new Request(new Request(url.toString(), incoming), { headers });
          } catch (error) {
            return authenticationErrorResponse(error, corsHeaders);
          }
        },
        onBeforeRequest: async (incoming, route) => {
          try {
            const auth = await authenticateUser(incoming, env);
            await provisionUserIdentity(env.DB, auth);
            const access = await getRoomAccess(env.DB, route.name, auth.userId);
            if (!access) return jsonResponse({ error: "Room access denied" }, { status: 403 });
            const headers = new Headers(incoming.headers);
            headers.set("x-agents-market-user-id", auth.userId);
            headers.set("x-agents-market-organization-id", auth.organizationId);
            headers.set("x-agents-market-role", access.role);
            return new Request(incoming, { headers });
          } catch (error) {
            return authenticationErrorResponse(error, corsHeaders);
          }
        },
      });
      if (routed) return routed;
    }

    if (pathname === "/projects" && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      if (auth.organizationRole === "viewer") {
        return jsonResponse({ error: "Viewer role cannot create projects" }, { status: 403, headers: corsHeaders });
      }
      return createProject(request, env, auth);
    }

    if (pathname === "/projects" && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return listProjects(env, auth);
    }

    const agentBudgetMatch = /^\/agents\/([^/]+)\/budget$/.exec(pathname);
    if (agentBudgetMatch && (request.method === "GET" || request.method === "PUT")) {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      const agentId = decodeURIComponent(agentBudgetMatch[1]);
      return request.method === "GET"
        ? readAgentBudget(env, auth, agentId)
        : updateAgentBudget(request, env, auth, agentId);
    }

    const projectBudgetMatch = /^\/projects\/([^/]+)\/budget$/.exec(pathname);
    if (projectBudgetMatch && (request.method === "GET" || request.method === "PUT")) {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      const projectId = decodeURIComponent(projectBudgetMatch[1]);
      return request.method === "GET"
        ? readScopedBudget(env, auth, "project", projectId)
        : updateScopedBudget(request, env, auth, "project", projectId);
    }

    const projectWorkflowsMatch = /^\/projects\/([^/]+)\/workflows$/.exec(pathname);
    if (projectWorkflowsMatch && (request.method === "GET" || request.method === "POST")) {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      const projectId = decodeURIComponent(projectWorkflowsMatch[1]);
      return request.method === "GET"
        ? listWorkflowDefinitions(env, auth, projectId)
        : createWorkflowDefinition(request, env, auth, projectId);
    }

    const workflowDraftMatch = /^\/workflows\/([^/]+)\/draft$/.exec(pathname);
    if (workflowDraftMatch && request.method === "PUT") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return updateWorkflowDraft(request, env, auth, decodeURIComponent(workflowDraftMatch[1]));
    }

    const workflowPublishMatch = /^\/workflows\/([^/]+)\/publish$/.exec(pathname);
    if (workflowPublishMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return publishWorkflowDefinition(env, auth, decodeURIComponent(workflowPublishMatch[1]));
    }

    const workflowRevisionsMatch = /^\/workflows\/([^/]+)\/revisions$/.exec(pathname);
    if (workflowRevisionsMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return listWorkflowRevisions(env, auth, decodeURIComponent(workflowRevisionsMatch[1]));
    }

    const workflowRestoreMatch = /^\/workflows\/([^/]+)\/restore$/.exec(pathname);
    if (workflowRestoreMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return restoreWorkflowRevision(request, env, auth, decodeURIComponent(workflowRestoreMatch[1]));
    }

    const roomCreateMatch = /^\/projects\/([^/]+)\/rooms$/.exec(pathname);
    if (roomCreateMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      if (auth.organizationRole === "viewer") {
        return jsonResponse({ error: "Viewer role cannot create rooms" }, { status: 403, headers: corsHeaders });
      }
      return createProjectRoom(request, env, auth, decodeURIComponent(roomCreateMatch[1]));
    }

    const roomListMatch = /^\/projects\/([^/]+)\/rooms$/.exec(pathname);
    if (roomListMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return listProjectRooms(env, auth, decodeURIComponent(roomListMatch[1]));
    }

    const workflowCreateMatch = /^\/rooms\/([^/]+)\/workflow-runs$/.exec(pathname);
    if (workflowCreateMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return listRoomWorkflowRuns(env, auth, decodeURIComponent(workflowCreateMatch[1]));
    }
    if (workflowCreateMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return createWorkflowRun(request, env, auth, decodeURIComponent(workflowCreateMatch[1]));
    }

    const roomMembersMatch = /^\/rooms\/([^/]+)\/members$/.exec(pathname);
    if (roomMembersMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return listProjectRoomMembers(env, auth, decodeURIComponent(roomMembersMatch[1]));
    }
    if (roomMembersMatch && request.method === "PUT") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return updateProjectRoomMembers(request, env, auth, decodeURIComponent(roomMembersMatch[1]));
    }

    const roomMessagesMatch = /^\/rooms\/([^/]+)\/messages$/.exec(pathname);
    if (roomMessagesMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return listRoomMessages(env, auth, decodeURIComponent(roomMessagesMatch[1]));
    }
    if (roomMessagesMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return submitRoomMessage(request, env, auth, decodeURIComponent(roomMessagesMatch[1]));
    }

    const workflowEventMatch = /^\/workflow-runs\/([^/]+)\/events$/.exec(pathname);
    if (workflowEventMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return sendWorkflowEvent(request, env, { kind: "user", auth }, decodeURIComponent(workflowEventMatch[1]));
    }

    const workflowGetMatch = /^\/workflow-runs\/([^/]+)$/.exec(pathname);
    if (workflowGetMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return getWorkflowRun(env, auth, decodeURIComponent(workflowGetMatch[1]));
    }

    const workflowControlMatch = /^\/workflow-runs\/([^/]+)\/control$/.exec(pathname);
    if (workflowControlMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return controlWorkflowRun(request, env, auth, decodeURIComponent(workflowControlMatch[1]));
    }

    const nodeRetryMatch = /^\/workflow-runs\/([^/]+)\/node-runs\/([^/]+)\/retry$/.exec(pathname);
    if (nodeRetryMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return retryFailedNode(
        env, auth, decodeURIComponent(nodeRetryMatch[1]), decodeURIComponent(nodeRetryMatch[2]),
      );
    }

    const nodeAssignmentMatch = /^\/workflow-runs\/([^/]+)\/nodes\/([^/]+)\/assignment$/.exec(pathname);
    if (nodeAssignmentMatch && request.method === "PUT") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return reassignWorkflowNode(
        request, env, auth, decodeURIComponent(nodeAssignmentMatch[1]), decodeURIComponent(nodeAssignmentMatch[2]),
      );
    }

    const workflowRecoveryMatch = /^\/workflow-runs\/([^/]+)\/recovery$/.exec(pathname);
    if (workflowRecoveryMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return listRecoveryIssues(env, auth, decodeURIComponent(workflowRecoveryMatch[1]));
    }

    const workflowRestartMatch = /^\/workflow-runs\/([^/]+)\/restart-from-node$/.exec(pathname);
    if (workflowRestartMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return restartWorkflowFromNode(request, env, auth, decodeURIComponent(workflowRestartMatch[1]));
    }

    const leaseReleaseMatch = /^\/workflow-runs\/([^/]+)\/node-runs\/([^/]+)\/release-lease$/.exec(pathname);
    if (leaseReleaseMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return releaseExpiredNodeLease(
        env, auth, decodeURIComponent(leaseReleaseMatch[1]), decodeURIComponent(leaseReleaseMatch[2]),
      );
    }

    const manualCompletionMatch = /^\/workflow-runs\/([^/]+)\/node-runs\/([^/]+)\/manual-complete$/.exec(pathname);
    if (manualCompletionMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return manuallyCompleteNode(
        request, env, auth, decodeURIComponent(manualCompletionMatch[1]), decodeURIComponent(manualCompletionMatch[2]),
      );
    }

    const workflowBudgetMatch = /^\/workflow-runs\/([^/]+)\/budget$/.exec(pathname);
    if (workflowBudgetMatch && (request.method === "GET" || request.method === "PUT")) {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      const runId = decodeURIComponent(workflowBudgetMatch[1]);
      return request.method === "GET"
        ? readScopedBudget(env, auth, "workflow", runId)
        : updateScopedBudget(request, env, auth, "workflow", runId);
    }

    const workflowAuditMatch = /^\/workflow-runs\/([^/]+)\/execution-audit$/.exec(pathname);
    if (workflowAuditMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return getExecutionAudit(env, auth, decodeURIComponent(workflowAuditMatch[1]));
    }

    const retryReviewMatch = /^\/workflow-runs\/([^/]+)\/node-runs\/([^/]+)\/retry-review$/.exec(pathname);
    if (retryReviewMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return retryAutomaticReview(
        env,
        auth,
        decodeURIComponent(retryReviewMatch[1]),
        decodeURIComponent(retryReviewMatch[2]),
      );
    }

    const internalWorkflowEventMatch = /^\/internal\/workflow-runs\/([^/]+)\/events$/.exec(pathname);
    if (internalWorkflowEventMatch && request.method === "POST") {
      const runId = decodeURIComponent(internalWorkflowEventMatch[1]);
      const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token) return jsonResponse({ error: "Internal bearer token required" }, { status: 401, headers: corsHeaders });
      try {
        const internal = await authenticateInternalToken(token, env, `workflow:${runId}`);
        return sendWorkflowEvent(request, env, { kind: "internal", subject: internal.subject }, runId);
      } catch (error) {
        return authenticationErrorResponse(error, corsHeaders);
      }
    }

    const internalNodeExecutionMatch = /^\/internal\/workflow-runs\/([^/]+)\/node-runs\/([^/]+)\/(claim|heartbeat|complete)$/.exec(pathname);
    if (internalNodeExecutionMatch && request.method === "POST") {
      const runId = decodeURIComponent(internalNodeExecutionMatch[1]);
      const nodeRunId = decodeURIComponent(internalNodeExecutionMatch[2]);
      const action = internalNodeExecutionMatch[3];
      const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token) return jsonResponse({ error: "Internal bearer token required" }, { status: 401, headers: corsHeaders });
      try {
        const internal = await authenticateInternalToken(token, env, `workflow:${runId}`);
        if (action === "claim") return claimNodeExecution(request, env, internal.subject, runId, nodeRunId);
        if (action === "heartbeat") return heartbeatNodeExecution(request, env, internal.subject, runId, nodeRunId);
        return completeNodeExecution(request, env, internal.subject, runId, nodeRunId);
      } catch (error) {
        return authenticationErrorResponse(error, corsHeaders);
      }
    }

    const internalReadyNodesMatch = /^\/internal\/workflow-runs\/([^/]+)\/node-runs\/ready$/.exec(pathname);
    if (internalReadyNodesMatch && request.method === "GET") {
      const runId = decodeURIComponent(internalReadyNodesMatch[1]);
      const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token) return jsonResponse({ error: "Internal bearer token required" }, { status: 401, headers: corsHeaders });
      try {
        const internal = await authenticateInternalToken(token, env, `workflow:${runId}`);
        return listReadyNodeExecutions(env, internal.subject, runId);
      } catch (error) {
        return authenticationErrorResponse(error, corsHeaders);
      }
    }

    const artifactUploadMatch = /^\/workflow-runs\/([^/]+)\/artifacts$/.exec(pathname);
    if (artifactUploadMatch && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      if (auth.organizationRole === "viewer") {
        return jsonResponse({ error: "Viewer role cannot upload artifacts" }, { status: 403, headers: corsHeaders });
      }
      return uploadArtifact(request, env, auth, decodeURIComponent(artifactUploadMatch[1]));
    }

    if (artifactUploadMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return listWorkflowArtifacts(env, auth, decodeURIComponent(artifactUploadMatch[1]));
    }

    const nodeOutputDownloadMatch = /^\/workflow-runs\/([^/]+)\/node-runs\/([^/]+)\/output$/.exec(pathname);
    if (nodeOutputDownloadMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return downloadNodeOutput(
        env,
        auth,
        decodeURIComponent(nodeOutputDownloadMatch[1]),
        decodeURIComponent(nodeOutputDownloadMatch[2]),
      );
    }

    const artifactDownloadMatch = /^\/artifacts\/([^/]+)$/.exec(pathname);
    if (artifactDownloadMatch && request.method === "GET") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return downloadArtifact(env, auth, decodeURIComponent(artifactDownloadMatch[1]));
    }

    // GET /health：简单健康检查（不依赖外部服务），用于快速探活
    if (pathname === "/health") {
      return jsonResponse({ ok: true }, { status: 200, headers: corsHeaders });
    }

    // GET /healthcheck：更完整的健康检查（可能包含对模型/上游的连通性检查）
    if (pathname === "/healthcheck" && request.method === "GET") {
      try {
        return await handleHealthcheck(request, env);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Healthcheck failed，健康检查失败";
        return jsonResponse(
          { error: message },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    // POST /agents/team-plan：按工作流角色规划团队，并可创建缺失的专职 Agent
    if (pathname === "/agents/team-plan" && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      return planAgentTeam(request, env, auth);
    }

    // POST /agents/recommend：根据用户需求描述推荐 top-K agents（RAG 语义检索）
    if (pathname === "/agents/recommend" && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      try {
        return await handleAgentRecommend(request, env, auth);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Agent 推荐失败";
        return jsonResponse(
          { error: message },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    // GET /agents：返回后端内置的 agents 列表（用于前端选择/展示）
    if (pathname === "/agents" && request.method === "GET") {
      try {
        const auth = await optionalUser(request, env);
        if (auth) await provisionUserIdentity(env.DB, auth);
        return await handleAgents(request, env, auth);
      } catch (error) {
        if (error instanceof AuthenticationError) {
          return authenticationErrorResponse(error, corsHeaders);
        }
        const message =
          error instanceof Error ? error.message : "Error listing agents，列出 agents 时出错";
        return jsonResponse(
          { error: message },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    // POST /agents：创建/保存自定义 agent（供后续对话使用或持久化）
    if (pathname === "/agents" && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      if (auth.organizationRole === "viewer") {
        return jsonResponse(
          { error: "Viewer role cannot create agents" },
          { status: 403, headers: corsHeaders },
        );
      }
      try {
        return await handleCreateAgent(request, env, auth);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Error creating agent，创建 agent 时出错";
        return jsonResponse(
          { error: message },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    const agentDetailMatch = /^\/agents\/([^/]+)$/.exec(pathname);
    if (agentDetailMatch && (request.method === "PUT" || request.method === "DELETE")) {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      if (auth.organizationRole === "viewer") {
        return jsonResponse({ error: "Viewer role cannot manage agents" }, { status: 403, headers: corsHeaders });
      }
      const agentId = decodeURIComponent(agentDetailMatch[1]);
      return request.method === "PUT"
        ? handleUpdateAgent(request, env, auth, agentId)
        : handleDeleteAgent(request, env, auth, agentId);
    }

    // GET /models：返回可用模型列表（用于前端下拉选择）
    if (pathname === "/models" && request.method === "GET") {
      try {
        return await handleModels(request, env);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Error listing models，列出模型时出错";
        return jsonResponse(
          { error: message },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    if (pathname === "/workflow-templates/software-development" && request.method === "GET") {
      return handleSoftwareDevelopmentWorkflowTemplate(request, env);
    }

    // POST /chat：聊天接口（SSE 流式返回），由 handleChat 负责与模型交互并组装流
    if (pathname === "/chat" && request.method === "POST") {
      const auth = await requireUser(request, env, corsHeaders);
      if (auth instanceof Response) return auth;
      try {
        return await handleChat(request, env, auth);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Error calling model API，调用模型 API 时出错";
        return jsonResponse(
          { error: message },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    // 兜底：未匹配到任何路由
    return jsonResponse(
      { error: "Not Found，未匹配到任何路由" },
      { status: 404, headers: corsHeaders }
    );
  },

  async scheduled(
    _event: ScheduledController,
    env: Env,
    context: ExecutionContext,
  ): Promise<void> {
    context.waitUntil((async () => {
      // Recover expired ownership first so the executor never races the sweeper
      // while trying to reclaim the same node lease.
      const recovery = await recoverStuckWorkflowNodes(env);
      const [executor] = await Promise.all([
        runAutomaticExecutions(env),
        cleanupPublicRateLimits(env),
      ]);
      console.log(JSON.stringify({ event: "scheduled.maintenance", executor, recovery, timestamp: new Date().toISOString() }));
    })().catch((error) => {
      console.error(JSON.stringify({
        event: "scheduled.maintenance.failed",
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date().toISOString(),
      }));
      throw error;
    }));
  },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const startedAt = Date.now();
    const response = await worker.fetch(request, env);
    if (response.status === 101 || response.webSocket) return response;
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(getCorsHeaders(request, env))) {
      if (!headers.has(name)) headers.set(name, value);
    }
    const requestId = headers.get("x-request-id") || request.headers.get("x-request-id") || crypto.randomUUID();
    headers.set("x-request-id", requestId);
    headers.set("x-content-type-options", "nosniff");
    headers.set("x-frame-options", "DENY");
    headers.set("referrer-policy", "no-referrer");
    headers.set("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
    headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
    const durationMs = Date.now() - startedAt;
    const log = JSON.stringify({
      event: "http.request",
      requestId,
      method: request.method,
      path: new URL(request.url).pathname,
      status: response.status,
      durationMs,
    });
    if (response.status >= 500) console.error(log);
    else if (durationMs >= 3000) console.warn(log);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
  scheduled: worker.scheduled,
};
