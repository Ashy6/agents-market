import { summarizeExecutionAudit, type ExecutionAuditItem } from "./execution-audit";

const base: ExecutionAuditItem = {
  id: "attempt-1",
  source: "workflow",
  status: "succeeded",
  agentId: "agent-1",
  agentName: "Frontend",
  nodeKey: "frontend",
  provider: "openai",
  modelId: "gpt-test",
  inputCharacters: 100,
  outputCharacters: 40,
  inputTokens: 25,
  outputTokens: 10,
  totalTokens: 35,
  estimatedCostUsd: 0.001,
  errorCode: null,
  errorMessage: null,
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: "2026-01-01T00:00:01.000Z",
  durationMs: 1000,
};

describe("execution audit summary", () => {
  test("counts statuses, distinct agents/models and completed duration", () => {
    const summary = summarizeExecutionAudit([
      base,
      { ...base, id: "attempt-2", status: "failed", durationMs: 3000 },
      { ...base, id: "attempt-3", status: "running", agentId: "agent-2", modelId: "gpt-other", durationMs: null },
    ]);
    expect(summary).toEqual({
      total: 3,
      byStatus: { running: 1, succeeded: 1, failed: 1 },
      agentCount: 2,
      modelCount: 2,
      averageDurationMs: 2000,
      totalTokens: 105,
      estimatedCostUsd: 0.003,
    });
  });
});
