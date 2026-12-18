import type { LithifyConfig } from "../config.ts";
import { createMockProvider } from "./mock.ts";
import type { ModelProvider } from "./types.ts";

export interface ProviderOptions {
  /** Directory for `.lithify/calls.jsonl`. When set, calls are logged. */
  lithifyDir?: string;
}

/**
 * Build the provider named in config. `nexus` and `direct` arrive in
 * milestone 4; until then asking for one is an explicit, early failure
 * rather than a silent wrong model.
 */
export function getProvider(
  config: LithifyConfig,
  options: ProviderOptions = {},
): ModelProvider {
  switch (config.provider) {
    case "mock":
      return createMockProvider(config, options);
    case "nexus":
    case "direct":
      throw new Error(
        `Provider "${config.provider}" is not implemented yet (milestone 4). ` +
          'Use --provider mock for offline runs.',
      );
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
