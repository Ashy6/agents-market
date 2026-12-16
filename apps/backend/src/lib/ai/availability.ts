import type { Env } from "../../api";
import { MODEL_LIST, type ModelCatalogItem } from "../../data/list";
import { checkProviderConfiguration } from "./providers";

export function enabled(env: Env, id: string): boolean {
  if (env.AUTH_MODE === "guest" && (id !== "cf-llama-31-fast" || !env.AI)) return false;
  if (env.VERIFIED_TEXT_MODELS === undefined) return !["cf-llama-31-fast","gpt-5.4-mini","deepseek-flash"].includes(id);
  const item = (MODEL_LIST as readonly ModelCatalogItem[]).find(m=>m.modelId===id);
  return !!item && !id.startsWith("doubao-seedream-") &&
    env.VERIFIED_TEXT_MODELS.split(",").map(s=>s.trim()).includes(id) &&
    checkProviderConfiguration(env)[item.provider].configured &&
    (!item.volcengine || !!env[item.volcengine.endpointIdEnv]);
}
