import { parseScopedBudgetInput } from "./scoped-budgets";

describe("scoped budget input", () => {
  test("accepts a complete budget", () => {
    expect(parseScopedBudgetInput({
      tokenLimit: 100_000,
      costLimitUsd: 10,
      hardLimit: true,
      warningPercent: 75,
    })).toEqual({
      ok: true,
      value: { tokenLimit: 100_000, costLimitUsd: 10, hardLimit: true, warningPercent: 75 },
    });
  });

  test("defaults the warning threshold to 80 percent", () => {
    expect(parseScopedBudgetInput({ tokenLimit: 1, costLimitUsd: 0.01, hardLimit: false }))
      .toEqual({
        ok: true,
        value: { tokenLimit: 1, costLimitUsd: 0.01, hardLimit: false, warningPercent: 80 },
      });
  });

  test.each([
    [{ tokenLimit: 0, costLimitUsd: 1, hardLimit: true }, "tokenLimit"],
    [{ tokenLimit: 1.5, costLimitUsd: 1, hardLimit: true }, "tokenLimit"],
    [{ tokenLimit: 1, costLimitUsd: 0, hardLimit: true }, "costLimitUsd"],
    [{ tokenLimit: 1, costLimitUsd: 1, hardLimit: "yes" }, "hardLimit"],
    [{ tokenLimit: 1, costLimitUsd: 1, hardLimit: true, warningPercent: 101 }, "warningPercent"],
  ])("rejects invalid values", (input, field) => {
    const result = parseScopedBudgetInput(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(field);
  });
});
