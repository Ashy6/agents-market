import {
  buildRoomChatMessages,
  getRoomChatMaxAttempts,
  getRoomChatPolicy,
  isRetryableRoomChatError,
} from "./chat-executor";

describe("room chat executor", () => {
  test("is disabled and provider-denied by default", () => {
    expect(getRoomChatPolicy({})).toEqual({
      enabled: false,
      allowedProviders: [],
      allowedModels: [],
      historyLimit: 20,
      maxOutputTokens: 800,
      maxAgentsPerTurn: 1,
    });
  });

  test("builds ordered history and redacts secrets", () => {
    const messages = buildRoomChatMessages("你是后端工程师", "backend-agent", "后端工程师", [
      { senderType: "user", senderId: "owner", contentJson: JSON.stringify({ text: "设计登录 API，token=private-value" }) },
      { senderType: "agent", senderId: "frontend-agent", contentJson: JSON.stringify({ text: "我需要 /login" }) },
    ]);
    expect(messages.map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(messages[1].content).not.toContain("private-value");
    expect(messages[2].content).toContain("frontend-agent");
  });

  test("bounds chat configuration", () => {
    expect(getRoomChatPolicy({
      AUTO_CHAT_EXECUTION: "enabled",
      AUTO_AGENT_ALLOWED_PROVIDERS: " OpenAI,deepseek ",
      AUTO_CHAT_ALLOWED_MODELS: "gpt-4o-mini,deepseek-v3-general",
      AUTO_CHAT_HISTORY_LIMIT: "500",
      AUTO_CHAT_MAX_OUTPUT_TOKENS: "1200",
      AUTO_CHAT_MAX_AGENTS_PER_TURN: "50",
    })).toMatchObject({
      enabled: true,
      allowedProviders: ["openai", "deepseek"],
      allowedModels: ["gpt-4o-mini", "deepseek-v3-general"],
      historyLimit: 20,
      maxOutputTokens: 1200,
      maxAgentsPerTurn: 1,
    });
  });

  test("bounds retries and only retries transient gateway errors", () => {
    expect(getRoomChatMaxAttempts({})).toBe(3);
    expect(getRoomChatMaxAttempts({ AUTO_CHAT_MAX_ATTEMPTS: "5" })).toBe(5);
    expect(getRoomChatMaxAttempts({ AUTO_CHAT_MAX_ATTEMPTS: "20" })).toBe(3);
    expect(isRetryableRoomChatError(new Error("upstream_error:temporary"))).toBe(true);
    expect(isRetryableRoomChatError(new Error("provider_not_allowed"))).toBe(false);
  });
});
