import { loadCredentials } from "../config.ts";
import type { LithifyConfig } from "../config.ts";
import { createDirectProvider } from "./direct.ts";
import type { DirectProviderOptions } from "./direct.ts";
import { createMockProvider } from "./mock.ts";
import type { MockProviderOptions } from "./mock.ts";
import { createNexusProvider } from "./nexus.ts";
import type { NexusProviderOptions } from "./nexus.ts";
import type { ModelProvider } from "./types.ts";

export interface ProviderOptions {
  /** Directory for `.lithify/calls.jsonl`. When set, calls are logged. */
  lithifyDir?: string;
}

/**
 * Build the provider named in config. `mock` is offline and deterministic;
 * `nexus` is the default for real runs (student through Auto, teacher through
 * Fireworks-Claude with a direct-Anthropic fallback); `direct` is optional
 * (teacher direct to Anthropic, student pinned on the Fireworks Platform).
 */
export function getProvider(config: LithifyConfig, options: ProviderOptions = {}): ModelProvider {
  const shared = options.lithifyDir !== undefined ? { lithifyDir: options.lithifyDir } : {};
  switch (config.provider) {
    case "mock":
      return createMockProvider(config, shared satisfies MockProviderOptions);
    case "nexus":
      return createNexusProvider(config, loadCredentials(), shared satisfies NexusProviderOptions);
    case "direct":
      return createDirectProvider(config, loadCredentials(), shared satisfies DirectProviderOptions);
    default: {
      const exhaustive: never = config.provider;
      throw new Error(`Unknown provider: ${String(exhaustive)}`);
    }
  }
}

export { createMockProvider } from "./mock.ts";
export type { MockProviderOptions } from "./mock.ts";
export type {
  CompleteRequest,
  CompleteResponse,
  ModelProvider,
  ModelRole,
  Msg,
} from "./types.ts";
export { appendCall, readCalls } from "./call-log.ts";
export type { CallLogEntry } from "./call-log.ts";
export {
  computeCost,
  estimateTokens,
  formatCostUsd,
  fromAnthropicUsage,
  fromOpenAIUsage,
} from "./cost.ts";
export type {
  AnthropicUsage,
  OpenAIUsage,
  TokenUsage,
} from "./cost.ts";
export { classifyModel } from "./models.ts";
export type { ModelClass } from "./models.ts";
export { createNexusProvider } from "./nexus.ts";
export type { NexusProviderOptions } from "./nexus.ts";
export { createDirectProvider } from "./direct.ts";
export type { DirectProviderOptions } from "./direct.ts";
export {
  anthropicChat,
  anthropicCreditMessage,
  isAnthropicCreditError,
  openAiChat,
  resolveCost,
} from "./remote.ts";
export type { CostSource, RemoteCallResult, RemoteContext } from "./remote.ts";
export {
  CostLimitError,
  CreditError,
  formatLocalTime,
  HttpError,
  parseUsageLimit,
  postJson,
  redact,
  TransientCallError,
  USAGE_LIMIT_CODE,
  UsageLimitError,
  usageLimitMessage,
} from "./http.ts";
export type { FetchLike, HttpOptions, HttpResponse } from "./http.ts";
export { CostTracker, estimateCallCostUsd } from "./tracker.ts";
export type { ObservedUsage } from "./tracker.ts";
