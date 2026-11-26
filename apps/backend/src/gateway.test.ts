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
