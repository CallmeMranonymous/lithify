import type { Credentials, LithifyConfig } from "../config.ts";
import { appendCall } from "./call-log.ts";
import type { FetchLike } from "./http.ts";
import { HttpError, UsageLimitError } from "./http.ts";
import { classifyModel } from "./models.ts";
import {
  anthropicChat,
  anthropicCreditMessage,
  isAnthropicCreditError,
  openAiChat,
} from "./remote.ts";
import type { RemoteCallResult, RemoteContext } from "./remote.ts";
import { CostTracker } from "./tracker.ts";
import type { CompleteRequest, CompleteResponse, ModelProvider } from "./types.ts";

export interface NexusProviderOptions {
  /** Directory for `.lithify/calls.jsonl`. When set, calls are logged. */
  lithifyDir?: string;
  fetchImpl?: FetchLike;
  /** Injectable for tests so retries don't actually sleep. */
  sleep?: (ms: number) => Promise<void>;
  onWarn?: (message: string) => void;
}

/**
 * The `nexus` provider (default for real runs).
 *
 * - Student: Nexus Auto (`model: "auto"`) through the OpenAI-compatible
 *   Fireworks endpoint. No `x-anthropic-api-key` header is ever sent on
 *   student calls, so `auto` stays on open models; the model is labelled
 *   from the response, and a Claude/GPT response is counted as closed.
 * - Teacher: Claude pinned through the Fireworks endpoint first
 *   (`x-anthropic-api-key`); if that fails, directly against the Anthropic
 *   Messages API. Insufficient Anthropic credit is reported clearly and
 *   never retried.
 * - Cost: the response's `usage.cost` when present, otherwise computed from
 *   config prices; the source is logged. maxCostUsd stops a run.
 */
export function createNexusProvider(
  config: LithifyConfig,
  credentials: Credentials,
  options: NexusProviderOptions = {},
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

  function requireKeys(role: CompleteRequest["role"]): { fireworks: string; anthropic: string | undefined } {
    if (credentials.fireworksApiKey === undefined) {
      throw new Error(
        "FIREWORKS_API_KEY is not set (env or .env); the nexus provider needs it for every call.",
      );
    }
    if (role === "teacher" && credentials.anthropicApiKey === undefined) {
      throw new Error(
        "Teacher calls need ANTHROPIC_API_KEY (env or .env) for the Fireworks Claude attempt " +
          "and the direct Anthropic fallback; none is set.",
      );
    }
    return { fireworks: credentials.fireworksApiKey, anthropic: credentials.anthropicApiKey };
  }

  return {
    name: "nexus",
    async complete(req: CompleteRequest): Promise<CompleteResponse> {
      tracker.ensureUnderLimit();
      const keys = requireKeys(req.role);
      const secrets = [credentials.fireworksApiKey, credentials.anthropicApiKey].filter(
        (s): s is string => s !== undefined,
      );
      const startedAt = Date.now();

      let result: RemoteCallResult;
      if (req.role === "student") {
        // Student calls go through `auto` with NO Anthropic credential, so
        // Nexus Auto cannot route them to a closed model.
        result = await openAiChat({
          baseUrl: config.nexusBaseUrl,
          model: config.models.nexusStudent,
          apiKey: keys.fireworks,
          system: req.system,
          messages: req.messages,
          maxTokens: req.maxTokens,
          ctx: remoteContext(secrets),
        });
      } else {
        try {
          result = await openAiChat({
            baseUrl: config.nexusBaseUrl,
            model: config.models.nexusTeacher,
            apiKey: keys.fireworks,
            system: req.system,
            messages: req.messages,
            maxTokens: req.maxTokens,
            ctx: remoteContext(secrets),
            extraHeaders: { "x-anthropic-api-key": keys.anthropic! },
          });
        } catch (fireworksError) {
          if (
            fireworksError instanceof UsageLimitError ||
            !(fireworksError instanceof HttpError)
          ) {
            // Usage limit stops the run; anything that is not an HTTP status
            // (e.g. the cost limit) is not a routing problem either.
            throw fireworksError;
          }
          // Fireworks rejected the pinned Claude call: fall back to Anthropic directly.
          try {
            result = await anthropicChat({
              baseUrl: config.anthropicBaseUrl,
              model: config.models.directTeacher,
              apiKey: keys.anthropic!,
              system: req.system,
              messages: req.messages,
              maxTokens: req.maxTokens,
              ctx: remoteContext(secrets),
            });
          } catch (anthropicError) {
            if (
              anthropicError instanceof HttpError &&
              isAnthropicCreditError(anthropicError.status, anthropicError.body)
            ) {
              throw new Error(anthropicCreditMessage());
            }
            throw anthropicError;
          }
        }
      }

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
          latencyMs: Math.max(0, Date.now() - startedAt),
        });
      }

      return response;
    },
  };
}
