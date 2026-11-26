import { parseAgentBudgetInput } from "./agent-budgets";

describe("agent budget input", () => {
  test("accepts token, cost, and concurrency limits", () => {
    expect(parseAgentBudgetInput({
      tokenLimit: 50_000,
      costLimitUsd: 5,
      hardLimit: true,
      warningPercent: 75,
      concurrencyLimit: 3,
    })).toEqual({
      ok: true,
      value: {
        tokenLimit: 50_000,
        costLimitUsd: 5,
        hardLimit: true,
        warningPercent: 75,
        concurrencyLimit: 3,
      },
    });
  });

  test.each([0, 1.5, 101, undefined])("rejects invalid concurrency %p", (concurrencyLimit) => {
    const result = parseAgentBudgetInput({
      tokenLimit: 100,
      costLimitUsd: 1,
      hardLimit: true,
      concurrencyLimit,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("concurrencyLimit");
  });
});
