import { consumePublicMessageRateLimit } from "./security/public-rate-limit";
import { enabled } from "./lib/ai/availability";
import { buildPlan } from "./orchestration/planner";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  streamText,
} from "ai";
import { createAgent, deleteAgent, getAgentById, listAgents, updateAgent } from "./data/agents";
import { MODEL_LIST, modelList } from "./data/list";
import { getModel, type RegistryEnv } from "./lib/ai/registry";
import { checkProviderConfiguration } from "./lib/ai/providers";
import type { ChatRequestBody } from "./types/chat";

import type { AuthEnv, UserAuthContext } from "./auth";
import type { ProjectRoomAgent } from "./rooms/project-room-agent";
import type { ProjectWorkflowParams } from "./workflows/project-workflow";

export type Env = RegistryEnv & AuthEnv & {
  VERIFIED_TEXT_MODELS?: string;
  DB?: D1Database;
  ProjectRoomAgent?: DurableObjectNamespace<ProjectRoomAgent>;
  PROJECT_WORKFLOW?: Workflow<ProjectWorkflowParams>;
  ARTIFACTS?: R2Bucket;
  AGENT_INDEX?: VectorizeIndex;
  MODEL_PRICE_OVERRIDES_JSON?: string;
  GATEWAY_BOOTSTRAP_KEY?: string;
  AUTO_AGENT_EXECUTION?: string;
  AUTO_AGENT_ALLOWED_PROVIDERS?: string;
  AUTO_AGENT_MAX_PARALLEL?: string;
  AUTO_AGENT_MAX_ATTEMPTS?: string;
  AUTO_AGENT_MAX_OUTPUT_TOKENS?: string;
  AUTO_CHAT_EXECUTION?: string;
  AUTO_CHAT_HISTORY_LIMIT?: string;
  AUTO_CHAT_MAX_OUTPUT_TOKENS?: string;
  AUTO_CHAT_MAX_AGENTS_PER_TURN?: string;
  AUTO_CHAT_MAX_ATTEMPTS?: string;
  AUTO_CHAT_ALLOWED_MODELS?: string;
  PUBLIC_MESSAGES_PER_MINUTE?: string;
  PUBLIC_MESSAGES_PER_DAY?: string;
  PUBLIC_MAX_AGENTS_PER_MESSAGE?: string;
  PUBLIC_DAILY_TOKEN_LIMIT?: string;
  PUBLIC_DAILY_COST_LIMIT_USD?: string;
  PUBLIC_MAX_CONCURRENT_MODEL_CALLS?: string;
  /**
   * 允许跨域请求的来源列表。
   * - 空字符串：只允许同源请求
   * - 逗号分隔：例如 "https://a.com,https://b.com"
   * - 包含 "*"：允许任意来源（返回 *）
   */
  CORS_ORIGIN?: string;
};

export type AgentListItem = {
  id: string;
  name: string;
  modelId: string;
  systemPrompt: string;
  temperature: number;
  category: string;
  editable: boolean;
};

export type AgentListResponseBody = {
  items: AgentListItem[];
};

export type ModelListItem = (typeof modelList)[number];

export type ModelListResponseBody = {
  items: readonly ModelListItem[];
};

export type CreateAgentRequestBody = {
  name: string;
  modelId: string;
  systemPrompt: string;
  temperature?: number;
};

export type CreateAgentResponseBody = AgentListItem;

export function getCorsHeaders(
  request: Request,
  env: Env
): Record<string, string> {
  const requestOrigin = request.headers.get("Origin");
  const allowedOrigins = (env.CORS_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const allowedOrigin = allowedOrigins.includes("*")
      ? "*"
      : requestOrigin && allowedOrigins.includes(requestOrigin)
      ? requestOrigin
      : null;

  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Artifact-Type",
    "Vary": "Origin",
  };
  if (allowedOrigin) headers["Access-Control-Allow-Origin"] = allowedOrigin;
  return headers;
}

export function isCorsOriginAllowed(request: Request, env: Env): boolean {
  const requestOrigin = request.headers.get("Origin");
  if (!requestOrigin) return true;
  const allowedOrigins = (env.CORS_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return allowedOrigins.includes("*") || allowedOrigins.includes(requestOrigin);
}

export function jsonResponse(body: unknown, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type"))
    headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { ...init, headers });
}

export async function handleAgents(
  request: Request,
  env: Env,
  auth: UserAuthContext | null = null,
): Promise<Response> {
  const corsHeaders = getCorsHeaders(request, env);

  const items: AgentListItem[] = (await listAgents(env, { organizationId: auth?.organizationId })).filter(a=>enabled(env,a.modelId)).map((a) => ({
    id: a.id,
    modelId: a.modelId,
    name: a.name,
    systemPrompt: a.systemPrompt,
    temperature: a.temperature,
    category: a.category,
    editable: a.editable ?? false,
  }));

  const payload: AgentListResponseBody = { items };
  return jsonResponse(payload, { status: 200, headers: corsHeaders });
}

export async function handleModels(
  request: Request,
  env: Env
): Promise<Response> {
  const corsHeaders = getCorsHeaders(request, env);
  const payload: ModelListResponseBody = { items: modelList.filter(m=>enabled(env,m.modelId)).map(m=>({...m,planning:!!env.AUTO_AGENT_ALLOWED_PROVIDERS?.split(",").map(x=>x.trim()).includes(m.provider)&&(!env.AUTO_CHAT_ALLOWED_MODELS||env.AUTO_CHAT_ALLOWED_MODELS.split(",").map(x=>x.trim()).includes(m.modelId))})) };
  return jsonResponse(payload, { status: 200, headers: corsHeaders });
}

export function handleSoftwareDevelopmentWorkflowTemplate(
  request: Request,
  env: Env,
): Response {
  return jsonResponse(
    { workflow: buildPlan("软件开发","software") },
    { status: 200, headers: getCorsHeaders(request, env) },
  );
}

export async function handleCreateAgent(
  request: Request,
  env: Env,
  auth: UserAuthContext,
): Promise<Response> {
  const corsHeaders = getCorsHeaders(request, env);

  let body: CreateAgentRequestBody | undefined;
  try {
    body = (await request.json()) as CreateAgentRequestBody;
  } catch {
    return jsonResponse(
      { error: "Invalid JSON body，请求体必须是 JSON 格式" },
      { status: 400, headers: corsHeaders }
    );
  }

  try {
    if (!enabled(env,body.modelId)) throw new Error("该模型未通过可用性验证");
    const created = await createAgent({
      name: body.name,
      modelId: body.modelId,
      systemPrompt: body.systemPrompt,
      temperature: body.temperature,
    }, env, { organizationId: auth.organizationId, userId: auth.userId });

    const payload: CreateAgentResponseBody = {
      id: created.id,
      name: created.name,
      modelId: created.modelId,
      systemPrompt: created.systemPrompt,
      temperature: created.temperature,
      category: created.category,
      editable: created.editable ?? true,
    };
    return jsonResponse(payload, { status: 201, headers: corsHeaders });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid request，检查请求体是否正确";
    return jsonResponse({ error: message }, { status: 400, headers: corsHeaders });
  }
}

export async function handleUpdateAgent(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  agentId: string,
): Promise<Response> {
  const corsHeaders = getCorsHeaders(request, env);
  let body: CreateAgentRequestBody;
  try {
    body = await request.json() as CreateAgentRequestBody;
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, { status: 400, headers: corsHeaders });
  }
  try {
    if (!enabled(env,body.modelId)) throw new Error("该模型未通过可用性验证");
    const updated = await updateAgent(agentId, body, env, {
      organizationId: auth.organizationId,
      userId: auth.userId,
    });
    return jsonResponse(updated, { headers: corsHeaders });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to update Agent";
    const status = message === "Agent not found" ? 404 : 400;
    return jsonResponse({ error: message }, { status, headers: corsHeaders });
  }
}

export async function handleDeleteAgent(
  request: Request,
  env: Env,
  auth: UserAuthContext,
  agentId: string,
): Promise<Response> {
  const corsHeaders = getCorsHeaders(request, env);
  try {
    await deleteAgent(agentId, env, { organizationId: auth.organizationId, userId: auth.userId });
    return new Response(null, { status: 204, headers: corsHeaders });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to delete Agent";
    const status = message === "Agent not found" ? 404 : message.includes("active room") ? 409 : 400;
    return jsonResponse({ error: message }, { status, headers: corsHeaders });
  }
}

export async function handleHealthcheck(
  request: Request,
  env: Env
): Promise<Response> {
  const corsHeaders = getCorsHeaders(request, env);

  try {
    const providerStatus = checkProviderConfiguration(env);

    // Get available models for each provider
    const deepseekModels = providerStatus.deepseek.configured
      ? MODEL_LIST.filter((m) => enabled(env,m.modelId) && m.provider === "deepseek").map((m) => m.modelId)
      : [];

    const volcengineModels = providerStatus.volcengine.configured
      ? MODEL_LIST.filter((m) => enabled(env,m.modelId) && m.provider === "volcengine").map((m) => m.modelId)
      : [];

    const openaiModels = providerStatus.openai.configured
      ? MODEL_LIST.filter((m) => enabled(env,m.modelId) && m.provider === "openai").map((m) => m.modelId)
      : [];

    const payload = {
      status: "ok" as const,
      textModelsEnabled: MODEL_LIST.some(m=>enabled(env,m.modelId)),
      providers: {
        cloudflare: {configured:!!env.AI,models:MODEL_LIST.filter(m=>m.provider==="cloudflare"&&enabled(env,m.modelId)).map(m=>m.modelId)},
        deepseek: {
          configured: providerStatus.deepseek.configured,
          models: deepseekModels,
        },
        volcengine: {
          configured: providerStatus.volcengine.configured,
          models: volcengineModels,
        },
        openai: {
          configured: providerStatus.openai.configured,
          models: openaiModels,
        },
      },
      timestamp: new Date().toISOString(),
    };

    return jsonResponse(payload, { status: 200, headers: corsHeaders });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Healthcheck failed，检查配置是否正确";
    return jsonResponse(
      {
        status: "error" as const,
        message,
        providers: {
          deepseek: { configured: false, models: [] },
          volcengine: { configured: false, models: [] },
          openai: { configured: false, models: [] },
        },
        timestamp: new Date().toISOString(),
      },
      { status: 500, headers: corsHeaders }
    );
  }
}

function cosineSim(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] ** 2;
    nb += b[i] ** 2;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

export type AgentRecommendRequestBody = {
  query: string;
  topK?: number;
};

export type AgentRecommendItem = {
  agent: AgentListItem;
  score: number;
};

export type AgentRecommendResponseBody = {
  items: AgentRecommendItem[];
};

export async function handleAgentRecommend(
  request: Request,
  env: Env,
  auth: UserAuthContext,
): Promise<Response> {
  const corsHeaders = getCorsHeaders(request, env);

  let body: AgentRecommendRequestBody | undefined;
  try {
    body = (await request.json()) as AgentRecommendRequestBody;
  } catch {
    return jsonResponse(
      { error: "Invalid JSON body，请求体必须是 JSON 格式" },
      { status: 400, headers: corsHeaders }
    );
  }

  const query = typeof body?.query === "string" ? body.query.trim().toLowerCase() : "";
  if (!query || query.length > 500) {
    return jsonResponse({error:"需求应为 1 到 500 个字符"}, {status:400,headers:corsHeaders});
  }
  const topK = typeof body?.topK === "number" ? Math.min(10, Math.max(1, Math.floor(body.topK))) : 3;
  const agents = (await listAgents(env, {organizationId:auth.organizationId}))
    .filter(a => enabled(env,a.modelId));
  const terms = [...new Set(query.match(/[a-z0-9]+/g) ?? [])];
  for (const match of query.matchAll(/(?=([\u4e00-\u9fff]{2}))/g)) terms.push(match[1]);
  const candidates = agents.map(agent => {
    const title = agent.name.toLowerCase();
    const profile = [title,agent.category,agent.systemPrompt.slice(0,350)].join(" ").toLowerCase();
    const lexical = terms.reduce((sum,t)=>sum+(title.includes(t)?3:profile.includes(t)?1:0),0);
    return {agent,profile,lexical,score:lexical/(lexical+3)};
  }).sort((a,b)=>b.lexical-a.lexical);
  let mode = "keyword";
  if (env.AI && candidates.length && (await consumePublicMessageRateLimit(request,env,"recommend")).allowed) {
    // Bound inference cost. Embed current profiles and query in the same vector space.
    const pool = candidates.slice(0, 24);
    try {
      const result = await env.AI.run("@cf/baai/bge-m3", {text:[query,...pool.map(c=>c.profile)]});
      const vectors = "data" in result ? result.data : undefined;
      if (vectors && vectors.length === pool.length+1 && vectors.every(v=>v.length && v.length===vectors[0].length)) {
        pool.forEach((c,i)=>{ c.score = 0.75*cosineSim(vectors[0],vectors[i+1])+0.25*c.score });
        candidates.length = pool.length;
        mode = "semantic";
      }
    } catch {
      console.warn("Agent semantic search unavailable, using keyword matching");
    }
  }
  const items = candidates.filter(c=>c.score>0)
    .sort((a,b)=>b.score-a.score).slice(0,topK)
    .map(({agent,score})=>({agent:{id:agent.id,name:agent.name,modelId:agent.modelId,
      systemPrompt:agent.systemPrompt,temperature:agent.temperature},score}));
  const payload = { items, mode };
  return jsonResponse(payload, { status: 200, headers: corsHeaders });
}

export async function handleChat(
  request: Request,
  env: Env,
  auth: UserAuthContext,
): Promise<Response> {
  const corsHeaders = getCorsHeaders(request, env);

  let body: ChatRequestBody | undefined;
  try {
    body = (await request.json()) as ChatRequestBody;
  } catch {
    return jsonResponse(
      { error: "Invalid JSON body，请求体必须是 JSON 格式" },
      { status: 400, headers: corsHeaders }
    );
  }

  if (!Array.isArray(body.messages)) {
    return jsonResponse(
      { error: "Invalid messages，messages 必须是数组" },
      { status: 400, headers: corsHeaders }
    );
  }

  if (typeof body.agentId !== "string" || body.agentId.trim() === "") {
    return jsonResponse(
      { error: "Invalid agentId，agentId 不能为空" },
      { status: 400, headers: corsHeaders }
    );
  }

  const agent = await getAgentById(body.agentId.trim(), env, { organizationId: auth.organizationId });
  if (!agent) {
    return jsonResponse(
      { error: "Agent not found，Agent 不存在或已下架" },
      { status: 404, headers: corsHeaders }
    );
  }

  if (!enabled(env,agent.modelId)) return jsonResponse({error:"当前模型已停用，请选择可用的文本模型"},{status:503,headers:corsHeaders});
  const { modelId, systemPrompt, temperature } = agent;

  if (modelId.startsWith("doubao-seedream-")) {
    const stream = createUIMessageStream({
      execute: ({ writer }) => {
        const id =
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

        writer.write({ type: "text-start", id });
        writer.write({
          type: "text-delta",
          id,
          delta:
            "你选择的是 Seedream 图像生成模型，它不支持 /api/chat 的对话接口，所以这次请求会失败。\n\n" +
            "如果你想“AI 绘画创作”，需要走单独的“文生图/图生图”接口（不是 chat completion）。目前这个后端只实现了对话流式接口。\n\n" +
            "建议：先换用文字类模型（如 deepseek-v3-* 或 gpt-4o*）来生成绘画提示词；等后端加上图像生成接口后，再接入 Seedream。",
        });
        writer.write({ type: "text-end", id });
      },
    });

    const response = createUIMessageStreamResponse({ stream });
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(corsHeaders))
      headers.set(key, value);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const modelMessages = await convertToModelMessages(
    body.messages.map(({ id: _id, ...rest }) => rest)
  );

  if (["cf-llama-31-fast","gpt-5.4-mini","deepseek-flash"].includes(modelId)) {
    const { handleGateway } = await import("./gateway");
    const messages = [{role:"system",content:systemPrompt},...modelMessages.slice(-16)
      .filter(m=>m.role==="user"||m.role==="assistant")
      .map(m=>({role:m.role,content:typeof m.content==="string"?m.content:m.content.map(p=>p.type==="text"?p.text:"").join("")}))
      .filter(m=>m.content.trim())];
    const result=await handleGateway(new Request("https://internal/v1/chat/completions",{
      method:"POST",headers:{authorization:"Bearer "+(env.GATEWAY_BOOTSTRAP_KEY??""),"content-type":"application/json"},
      body:JSON.stringify({model:modelId,messages,temperature,max_tokens:800})
    }),env,"/v1/chat/completions",{source:"chat",organizationId:auth.organizationId,agentId:agent.id});
    const data=await result.json<{choices?:{message:{content:string}}[];error?:{code:string}}>();
    const delta=data.choices?.[0]?.message.content;
    if(!result.ok||!delta) return jsonResponse({error:data.error?.code??"模型未返回文本"},{status:result.ok?502:result.status,headers:corsHeaders});
    const stream=createUIMessageStream({execute:({writer})=>{
      const id=crypto.randomUUID();
      writer.write({type:"start"});
      writer.write({type:"text-start",id});
      writer.write({type:"text-delta",id,delta});
      writer.write({type:"text-end",id});
      writer.write({type:"finish"});
    }});
    return createUIMessageStreamResponse({stream,headers:corsHeaders});
  }

  let model: ReturnType<typeof getModel>;
  try {
    model = getModel(modelId, env);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid modelId，modelId 不存在";
    return jsonResponse(
      { error: message },
      { status: 400, headers: corsHeaders }
    );
  }

  const result = await streamText({
    model,
    messages: modelMessages,
    system: systemPrompt,
    temperature,
    maxRetries: 0,
    timeout: 60_000,
  });

  const response = result.toUIMessageStreamResponse({
    originalMessages: body.messages,
    onError: (error) => {
      if (error instanceof Error) return error.message;
      return "Unknown error";
    },
  });

  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders)) headers.set(key, value);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
