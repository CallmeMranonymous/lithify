import type { ModelPricing } from "../config.ts";

/**
 * Normalised token usage. All providers are converted to this shape before any
 * cost is computed, so cached tokens are never counted twice:
 *
 * - `inputTokens` counts only fresh, uncached, non-cache-write input.
 * - Anthropic Messages: `input_tokens` already excludes cache reads and cache
 *   writes (`cache_read_input_tokens`, `cache_creation_input_tokens` are
 *   separate fields) — copied straight across.
 * - OpenAI Chat Completions: `prompt_tokens` *includes* cached tokens, so the
 *   `prompt_tokens_details.cached_tokens` subset is subtracted out.
 */
export interface TokenUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

/** Anthropic Messages API usage object. */
export interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** OpenAI Chat Completions (and compatible) usage object. */
export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

export function fromAnthropicUsage(usage: AnthropicUsage): TokenUsage {
  return {
    inputTokens: usage.input_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    outputTokens: usage.output_tokens,
  };
}

export function fromOpenAIUsage(usage: OpenAIUsage): TokenUsage {
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    // prompt_tokens includes cached tokens; pull them out into their own bucket.
    inputTokens: Math.max(0, usage.prompt_tokens - cached),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    outputTokens: usage.completion_tokens ?? 0,
  };
}

/** Rough token estimate (~4 chars per token) — good enough for cost math. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Compute cost from normalised token usage and configured prices.
 *
 * Returns null when the model has no configured price at all, or when a
 * non-empty token bucket has no configured price component (e.g. cache writes
 * on a model without a cache-write price). Null means *unpriced*, never $0.
 */
export function computeCost(
  pricing: ModelPricing | undefined,
  usage: TokenUsage,
): number | null {
  if (pricing === undefined) return null;
  if (usage.cacheReadTokens > 0 && pricing.cachedReadPerMillion === undefined) return null;
  if (usage.cacheWriteTokens > 0 && pricing.cacheWritePerMillion === undefined) return null;

  const cost =
    (usage.inputTokens / 1_000_000) * pricing.inputPerMillion +
    (usage.outputTokens / 1_000_000) * pricing.outputPerMillion +
    (usage.cacheReadTokens / 1_000_000) * (pricing.cachedReadPerMillion ?? 0) +
    (usage.cacheWriteTokens / 1_000_000) * (pricing.cacheWritePerMillion ?? 0);
  return Math.round(cost * 1e8) / 1e8;
}

/**
 * Render a cost for reports. A null cost is *unpriced* — never shown as $0,
 * which would understate spend.
 */
export function formatCostUsd(costUsd: number | null): string {
  return costUsd === null ? "unpriced" : `$${costUsd.toFixed(4)}`;
}
