import { generateText, type ModelMessage } from "ai";
import { getCorsHeaders, jsonResponse, type Env } from "./api";
import { MODEL_LIST, type ModelCatalogItem } from "./data/list";
import { checkProviderConfiguration } from "./lib/ai/providers";
import { getModel } from "./lib/ai/registry";

const MAX_OUTPUT_TOKENS = 4096;
const MAX_INPUT_CHARACTERS = 100_000;
const COMPLETION_FIELDS = new Set([
  "model", "messages", "stream", "temperature", "max_tokens", "max_completion_tokens",
]);

async function matchesKey(candidate: string, secret: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [candidateHash, secretHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
    crypto.subtle.digest("SHA-256", encoder.encode(secret)),
  ]);
  const actual = new Uint8Array(candidateHash);
  const expected = new Uint8Array(secretHash);
  let difference = 0;
  for (let index = 0; index < expected.length; index++) {
    difference |= actual[index] ^ expected[index];
  }
  return difference === 0;
}

function isTextMessage(value: unknown): value is ModelMessage {
  if (!value || typeof value !== "object") return false;
  const { role, content } = value as Record<string, unknown>;
  return (
    (role === "system" || role === "user" || role === "assistant") &&
    typeof content === "string" &&
    content.trim().length > 0
  );
}

function listGatewayModels(env: Env) {
  const providers = checkProviderConfiguration(env);
  return (MODEL_LIST as readonly ModelCatalogItem[]).filter((item) => {
    if (item.modelId.startsWith("doubao-seedream-") || !providers[item.provider].configured) {
      return false;
    }
    const endpointKey = item.volcengine?.endpointIdEnv;
    return !endpointKey || Boolean(env[endpointKey] ?? process.env[endpointKey]);
  });
}

export async function handleGateway(request: Request, env: Env, path: string): Promise<Response> {
  const requestId = crypto.randomUUID();
  const headers = new Headers(getCorsHeaders(request, env));
  headers.set("x-request-id", requestId);
  headers.set("access-control-expose-headers", "x-request-id");
  headers.set("cache-control", "no-store");

  function error(status: number, code: string, message: string, type = "invalid_request_error") {
    return jsonResponse({ error: { message, type, param: null, code } }, { status, headers });
  }

  if (path !== "/v1/models" && path !== "/v1/chat/completions") {
    return error(404, "not_found", "Unknown API endpoint.");
  }

  const method = path === "/v1/models" ? "GET" : "POST";
  if (request.method !== method) {
    headers.set("allow", method);
    return error(405, "method_not_allowed", "Unsupported HTTP method.");
  }

  const secret = env.GATEWAY_BOOTSTRAP_KEY;
  if (!secret) return error(503, "gateway_disabled", "Developer API is disabled.", "server_error");

  const candidate = /^Bearer ([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!candidate || !(await matchesKey(candidate, secret))) {
    headers.set("www-authenticate", "Bearer");
    return error(401, "invalid_api_key", "A valid Bearer API key is required.");
  }

  const models = listGatewayModels(env);
  if (path === "/v1/models") {
    const data = models.map(({ modelId, provider }) => ({
      id: modelId,
      object: "model",
      created: 0,
      owned_by: provider,
    }));
    return jsonResponse({ object: "list", data }, { headers });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return error(400, "invalid_json", "Request body must be valid JSON.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return error(400, "invalid_body", "Request body must be a JSON object.");
  }

  const body = payload as Record<string, unknown>;
  const unsupportedField = Object.keys(body).find((field) => !COMPLETION_FIELDS.has(field));
  if (unsupportedField) {
    return error(400, "unsupported_parameter", `Unsupported parameter: ${unsupportedField}.`);
  }
  if (body.stream !== undefined && body.stream !== false) {
    return error(400, "unsupported_stream", "Only synchronous completions are supported.");
  }

  const modelId = body.model;
  if (typeof modelId !== "string" || !modelId) {
    return error(400, "invalid_model", "model must be a nonempty string.");
  }
  if (!models.some((model) => model.modelId === modelId)) {
    return error(404, "model_not_found", "Model is unavailable for text completions.");
  }

  const messages: unknown = body.messages;
  if (
    !Array.isArray(messages) || messages.length === 0 ||
    !messages.every(isTextMessage) || !messages.some(({ role }) => role === "user")
  ) {
    return error(400, "invalid_messages", "Use text messages with system, user or assistant roles and include a user message.");
  }
  const inputCharacters = messages.reduce((total, message) => total + (message.content as string).length, 0);
  if (inputCharacters > MAX_INPUT_CHARACTERS) {
    return error(413, "input_too_large", "Message content exceeds the input character limit.");
  }

  if (body.max_tokens !== undefined && body.max_completion_tokens !== undefined) {
    return error(400, "invalid_token_limit", "Provide only one output token limit.");
  }
  const maxOutputTokens = body.max_completion_tokens !== undefined
    ? body.max_completion_tokens
    : body.max_tokens === undefined ? 1024 : body.max_tokens;
  if (
    typeof maxOutputTokens !== "number" || !Number.isInteger(maxOutputTokens) ||
    maxOutputTokens < 1 || maxOutputTokens > MAX_OUTPUT_TOKENS
  ) {
    return error(400, "invalid_token_limit", "Output token limit must be an integer from 1 to 4096.");
  }

  const temperature = body.temperature;
  if (
    temperature !== undefined &&
    (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)
  ) {
    return error(400, "invalid_temperature", "temperature must be a number from 0 to 2.");
  }

  try {
    const result = await generateText({
      model: getModel(modelId, env),
      messages: messages.map(({ role, content }) => ({ role, content }) as ModelMessage),
      temperature,
      maxOutputTokens,
      maxRetries: 0,
      timeout: 60_000,
      abortSignal: request.signal,
    });
    const { inputTokens, outputTokens, totalTokens } = result.usage;
    const usage = inputTokens !== undefined && outputTokens !== undefined
      ? {
          prompt_tokens: inputTokens,
          completion_tokens: outputTokens,
          total_tokens: totalTokens ?? inputTokens + outputTokens,
        }
      : null;

    return jsonResponse({
      id: `chatcmpl-${requestId}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [{
        index: 0,
        message: { role: "assistant", content: result.text },
        finish_reason: result.finishReason === "content-filter" ? "content_filter" : result.finishReason,
      }],
      usage,
    }, { headers });
  } catch {
    return error(502, "upstream_error", "The model provider could not complete the request.", "server_error");
  }
}
