import {
  buildExecutionMessages,
  getAutomaticExecutorPolicy,
  redactExecutionData,
  runAutomaticExecutions,
} from "./automatic-executor";

describe("automatic Agent executor", () => {
  test("is disabled and provider-denied by default", () => {
    expect(getAutomaticExecutorPolicy({})).toEqual({
      enabled: false,
      allowedProviders: [],
      maxParallel: 2,
      maxAttempts: 3,
      maxOutputTokens: 1600,
    });
  });

  test("bounds numeric configuration", () => {
    expect(getAutomaticExecutorPolicy({
      AUTO_AGENT_EXECUTION: "enabled",
      AUTO_AGENT_ALLOWED_PROVIDERS: " OpenAI,deepseek ",
      AUTO_AGENT_MAX_PARALLEL: "99",
      AUTO_AGENT_MAX_ATTEMPTS: "4",
      AUTO_AGENT_MAX_OUTPUT_TOKENS: "2048",
    })).toMatchObject({
      enabled: true,
      allowedProviders: ["openai", "deepseek"],
      maxParallel: 2,
      maxAttempts: 4,
      maxOutputTokens: 2048,
    });
  });

  test("redacts common secrets before model egress", () => {
    const redacted = redactExecutionData(
      "api_key=abcdef123456 password: hunter2 Authorization: Bearer top-secret sk-abcdefghijklmnop",
    );
    expect(redacted).not.toContain("abcdef123456");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).not.toContain("top-secret");
    expect(redacted).not.toContain("sk-abcdefghijklmnop");
  });

  test("constructs role-constrained execution messages", () => {
    const messages = buildExecutionMessages(
      { nodeKey: "frontend", systemPrompt: "你是前端工程师" },
      { input: { requirement: "实现登录页" }, dependencies: { technical_design: "API v1" } },
    );
    expect(messages[0].content).toContain("不得输出任何密钥");
    expect(messages[1].content).toContain("frontend");
    expect(messages[1].content).toContain("technical_design");
  });

  test("does not touch storage while disabled", async () => {
    await expect(runAutomaticExecutions({})).resolves.toEqual({
      enabled: false,
      scanned: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
    });
  });
});
