import { jest } from "@jest/globals";
import worker from "./index";
import type { Env } from "./api";

const env: Env = {
  GATEWAY_BOOTSTRAP_KEY: "gateway-test-key",
  OPENAI_API_KEY: "upstream-test-key",
  VOLCENGINE_API_KEY: "volcengine-test-key",
  VOLCENGINE_MODEL_DOUBAO_SEEDREAM: "ep-image",
};

function call(path: string, payload?: unknown, key = env.GATEWAY_BOOTSTRAP_KEY, config = env) {
  return worker.fetch(new Request(`https://gateway.test${path}`, {
    method: payload === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  }), config);
}

const completion = {
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "Hello" }],
  max_tokens: 128,
};

test("disables the developer API without its secret and rejects incorrect keys", async () => {
  expect((await call("/v1/models", undefined, undefined, {})).status).toBe(503);
  const response = await call("/v1/models", undefined, "bad-key");
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBe("Bearer");
});

test("lists only configured text models", async () => {
  const response = await call("/v1/models");
  const body = await response.json() as { data: Array<{ id: string; pricing: unknown }> };
  expect(response.status).toBe(200);
  expect(body.data.map(({ id }) => id)).toEqual(["gpt-4o", "gpt-4o-mini"]);
  expect(body.data.every(({ pricing }) => pricing !== null)).toBe(true);
});

test("returns an empty usage summary when D1 is not bound", async () => {
  const response = await call("/v1/usage/summary");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    usage: { requests: 0, totalTokens: 0, estimatedCostUsd: 0 },
    budget: null,
  });
});

test("rejects unsupported streaming and conflicting token limits", async () => {
  expect((await call("/v1/chat/completions", { ...completion, stream: true })).status).toBe(400);
  expect((await call("/v1/chat/completions", { ...completion, max_completion_tokens: 32 })).status).toBe(400);
  expect((await call("/v1/chat/completions", { ...completion, model: "doubao-seedream-artist" })).status).toBe(404);
});

test.each([
  ["gpt-4o-mini", "gpt-4o-mini", "api.openai.com"],
  ["deepseek-v3-general", "deepseek-chat", "api.deepseek.com"],
])("routes %s and returns upstream usage", async (model, upstreamModel, host) => {
  const fetchMock = jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    id: "upstream-id",
    model: upstreamModel,
    choices: [{ index: 0, message: { role: "assistant", content: "Hello!" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  }));

  const response = await call("/v1/chat/completions", { ...completion, model }, undefined, {
    ...env,
    DEEPSEEK_API_KEY: "deepseek-test-key",
  });

  expect(response.status).toBe(200);
  expect(response.headers.get("x-request-id")).toBeTruthy();
  expect(await response.json()).toMatchObject({
    object: "chat.completion",
    model,
    choices: [{ message: { content: "Hello!" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  });
  const [url, init] = fetchMock.mock.calls[0];
  expect(new URL(String(url)).hostname).toBe(host);
  expect(JSON.parse(String(init?.body))).toMatchObject({ model: upstreamModel, messages: completion.messages });
});

test("returns a gateway error without exposing upstream error details", async () => {
  jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    error: { message: "private upstream detail" },
  }, { status: 401 }));
  const response = await call("/v1/chat/completions", completion);
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("private upstream detail");
});

test("Workers AI only exposes bound routes and returns text via the budgeted chat API",async()=>{
  const config={...env,VERIFIED_TEXT_MODELS:"cf-llama-31-fast"};
  expect(await (await call("/api/models",undefined,undefined,config)).json()).toMatchObject({items:[]});
  const run=jest.fn(async()=>({response:"收到",usage:{prompt_tokens:10,completion_tokens:2}}));
  const bound={...config,AI:{run} as unknown as Ai};
  expect(await (await call("/api/models",undefined,undefined,bound)).json()).toMatchObject({items:[{modelId:"cf-llama-31-fast"}]});
  const res=await call("/api/chat",{agentId:"cf-llama-31-fast-14",messages:[{id:"a",role:"user",parts:[{type:"text",text:"你好"}]}]},undefined,bound);
  expect(await res.text()).toContain("收到");
  expect(run).toHaveBeenCalledTimes(1);
});

test.each([["gpt-5.4-mini","api.openai.com"],["deepseek-flash","api.deepseek.com"]])("explicitly enabled %s uses its own provider",async(model,host)=>{
  const config={...env,DEEPSEEK_API_KEY:"test",VERIFIED_TEXT_MODELS:model,AUTO_AGENT_ALLOWED_PROVIDERS:"openai,deepseek"};
  const list=await call("/api/models",undefined,undefined,config);
  expect(await list.json()).toMatchObject({items:[{modelId:model,planning:true}]});
  const mock=jest.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({id:"test",model,choices:[{index:0,message:{role:"assistant",content:"OK"},finish_reason:"stop"}],usage:{prompt_tokens:5,completion_tokens:1,total_tokens:6}}));
  const result=await call("/v1/chat/completions",{...completion,model},undefined,config);
  expect(result.status).toBe(200);
  expect(new URL(String(mock.mock.calls[0][0])).hostname).toBe(host);
  expect(JSON.parse(String(mock.mock.calls[0][1]?.body)).model).toBe(model);
});

test("guest traffic cannot use paid providers even when keys and allowlists exist",async()=>{
  const config:Env={...env,AUTH_MODE:"guest",DEEPSEEK_API_KEY:"test",VERIFIED_TEXT_MODELS:"cf-llama-31-fast,gpt-5.4-mini,deepseek-flash",
    AI:{run:async()=>({response:"ok"})} as unknown as Ai};
  expect(await (await call("/v1/models",undefined,undefined,config)).json()).toMatchObject({data:[{id:"cf-llama-31-fast"}]});
  for(const model of ["gpt-5.4-mini","deepseek-flash"]){
    expect((await call("/v1/chat/completions",{...completion,model},undefined,config)).ok).toBe(false);
  }
});

test("classifies Workers AI quota failures without exposing provider text", async () => {
  const config = { ...env, VERIFIED_TEXT_MODELS: "cf-llama-31-fast",
    AI: { run: async () => { throw new Error("3036 daily free tier quota secret-value"); } } as unknown as Env["AI"] };
  const response = await call("/v1/chat/completions", { ...completion, model: "cf-llama-31-fast" }, undefined, config);
  const text = await response.text();
  expect(text).toContain("provider_budget_exceeded");
  expect(text).not.toContain("secret-value");
  expect(response.status).toBe(429);
});
