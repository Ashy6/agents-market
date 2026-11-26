import type { Env } from "../api";

export type ModelPrice = {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  currency: "USD";
  source: "catalog" | "override";
};

const CATALOG: Record<string, Omit<ModelPrice, "source">> = {
  "gpt-4o": { inputUsdPerMillion: 2.5, outputUsdPerMillion: 10, currency: "USD" },
  "gpt-4o-mini": { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6, currency: "USD" },
  "deepseek-v3-general": { inputUsdPerMillion: 0.28, outputUsdPerMillion: 0.42, currency: "USD" },
  "deepseek-v3-writer": { inputUsdPerMillion: 0.28, outputUsdPerMillion: 0.42, currency: "USD" },
  "deepseek-v3-agent": { inputUsdPerMillion: 0.28, outputUsdPerMillion: 0.42, currency: "USD" },
  "deepseek-r1-math": { inputUsdPerMillion: 0.55, outputUsdPerMillion: 2.19, currency: "USD" },
  "deepseek-r1-code": { inputUsdPerMillion: 0.55, outputUsdPerMillion: 2.19, currency: "USD" },
  "deepseek-r1-logic": { inputUsdPerMillion: 0.55, outputUsdPerMillion: 2.19, currency: "USD" },
};

function overrides(env: Env): Record<string, { inputUsdPerMillion: number; outputUsdPerMillion: number }> {
  if (!env.MODEL_PRICE_OVERRIDES_JSON) return {};
  try {
    const parsed = JSON.parse(env.MODEL_PRICE_OVERRIDES_JSON) as Record<string, { inputUsdPerMillion: number; outputUsdPerMillion: number }>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function getModelPrice(modelId: string, env: Env): ModelPrice | null {
  const override = overrides(env)[modelId];
  if (
    override && Number.isFinite(override.inputUsdPerMillion) && override.inputUsdPerMillion >= 0 &&
    Number.isFinite(override.outputUsdPerMillion) && override.outputUsdPerMillion >= 0
  ) {
    return { ...override, currency: "USD", source: "override" };
  }
  const price = CATALOG[modelId];
  return price ? { ...price, source: "catalog" } : null;
}

export function estimateCostMicrousd(
  price: ModelPrice | null,
  inputTokens: number,
  outputTokens: number,
): number | null {
  if (!price) return null;
  return Math.round(inputTokens * price.inputUsdPerMillion + outputTokens * price.outputUsdPerMillion);
}

export function estimateTextTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const character of text) {
    if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(character)) cjk += 1;
    else other += 1;
  }
  return Math.max(1, cjk + Math.ceil(other / 4));
}

export function microusdToUsd(microusd: number | null): number | null {
  return microusd === null ? null : Math.round(microusd) / 1_000_000;
}
