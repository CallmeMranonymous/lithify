import type { ModelPricing } from "../config.ts";

/** Rough token estimate (~4 chars per token) — good enough for cost math. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Compute cost from token counts and configured prices.
 * Returns null when the model has no configured price.
 */
export function computeCost(
  pricing: ModelPricing | undefined,
  inputTokens: number,
  outputTokens: number,
): number | null {
  if (pricing === undefined) return null;
  const cost =
    (inputTokens / 1_000_000) * pricing.inputPerMillion +
    (outputTokens / 1_000_000) * pricing.outputPerMillion;
  return Math.round(cost * 1e6) / 1e6;
}
