import type { Credentials, LithifyConfig } from "../config.ts";
import { appendCall } from "./call-log.ts";
import type { FetchLike } from "./http.ts";
import { HttpError } from "./http.ts";
import { classifyModel } from "./models.ts";
import {
  anthropicChat,
  anthropicCreditMessage,
  isAnthropicCreditError,
  openAiChat,
} from "./remote.ts";
import type { RemoteContext } from "./remote.ts";
import { CostTracker } from "./tracker.ts";
import type { CompleteRequest, CompleteResponse, ModelProvider } from "./types.ts";

export interface DirectProviderOptions {
  lithifyDir?: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  onWarn?: (message: string) => void;
}

/**
 * The optional `direct` provider (needs a Fireworks *Platform* key — a
 * separate account — because Nexus Pro/Team cannot pin an open model):
 *
 * - Student: pinned open model on the Fireworks inference API.
 * - Teacher: Anthropic Messages API directly.
 */
export function createDirectProvider(
  config: LithifyConfig,
  credentials: Credentials,
  options: DirectProviderOptions = {},
): ModelProvider {
  const tracker = new CostTracker(
    config.maxCostUsd,
    options.onWarn ?? ((message) => console.warn(`[lithify] ${message}`)),
  );

  const remoteContext = (secrets: readonly string[]): RemoteContext => ({
    fetchImpl: options.fetchImpl,
    sleep: options.sleep,
    timeoutMs: config.timeoutMs,
    retry: config.retry,
    secrets,
    pricing: config.pricing,
  });

  return {
    name: "direct",
    async complete(req: CompleteRequest): Promise<CompleteResponse> {
      tracker.ensureUnderLimit();
      if (req.role === "student") {
        if (credentials.fireworksApiKey === undefined) {
          throw new Error("FIREWORKS_API_KEY is not set (env or .env); direct student calls need a Fireworks Platform key.");
        }
        return finish(
          req,
          await openAiChat({
            baseUrl: config.fireworksPlatformBaseUrl,
            model: config.models.directStudent,
            apiKey: credentials.fireworksApiKey,
            system: req.system,
            messages: req.messages,
            maxTokens: req.maxTokens,
            ctx: remoteContext([credentials.fireworksApiKey]),
          }),
          options,
          tracker,
        );
      }

      if (credentials.anthropicApiKey === undefined) {
        throw new Error("ANTHROPIC_API_KEY is not set (env or .env); direct teacher calls need it.");
      }
      try {
        return finish(
          req,
          await anthropicChat({
            baseUrl: config.anthropicBaseUrl,
            model: config.models.directTeacher,
            apiKey: credentials.anthropicApiKey,
            system: req.system,
            messages: req.messages,
            maxTokens: req.maxTokens,
            ctx: remoteContext([credentials.anthropicApiKey]),
          }),
          options,
          tracker,
        );
      } catch (err) {
        if (err instanceof HttpError && isAnthropicCreditError(err.status, err.body)) {
          throw new Error(anthropicCreditMessage());
        }
        throw err;
      }
    },
  };
}

function finish(
  req: CompleteRequest,
  result: Awaited<ReturnType<typeof anthropicChat>>,
  options: DirectProviderOptions,
  tracker: CostTracker,
): CompleteResponse {
  tracker.record(result.modelUsed, result.costUsd);
  const response: CompleteResponse = {
    text: result.text,
    modelUsed: result.modelUsed,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    cacheReadTokens: result.usage.cacheReadTokens,
    cacheWriteTokens: result.usage.cacheWriteTokens,
    costUsd: result.costUsd,
    modelClass: classifyModel(result.modelUsed),
    costSource: result.costSource,
  };
  if (options.lithifyDir !== undefined) {
    appendCall(options.lithifyDir, {
      timestamp: new Date().toISOString(),
      role: req.role,
      model: response.modelUsed,
      inputTokens: response.inputTokens,
      outputTokens: response.outputTokens,
      cacheReadTokens: response.cacheReadTokens,
      cacheWriteTokens: response.cacheWriteTokens,
      costUsd: response.costUsd,
      costSource: result.costSource,
      modelClass: response.modelClass,
      latencyMs: 0,
    });
  }
  return response;
}
