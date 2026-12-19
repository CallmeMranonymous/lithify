import type { Credentials, LithifyConfig } from "../config.ts";
import { runAccountedCall } from "./accounting.ts";
import type { FetchLike } from "./http.ts";
import { HttpError, UsageLimitError } from "./http.ts";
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
 * - Cost: reserved before each call and settled after (maxCostUsd holds even
 *   with parallel calls); usage.cost when present, config prices otherwise,
 *   with a list-price floor for closed models; the source is logged.
 * - A reply cut off at max_tokens is never returned.
 */
export function createNexusProvider(
  config: LithifyConfig,
  credentials: Credentials,
  options: NexusProviderOptions = {},
): ModelProvider & { readonly tracker: CostTracker } {
  const tracker = new CostTracker(
    config.maxCostUsd,
    options.onWarn ?? ((message) => console.warn(`[lithify] ${message}`)),
  );
  const secrets = [credentials.fireworksApiKey, credentials.anthropicApiKey].filter(
    (s): s is string => s !== undefined,
  );
  const ctx: RemoteContext = {
    fetchImpl: options.fetchImpl,
    sleep: options.sleep,
    timeoutMs: config.timeoutMs,
    retry: config.retry,
    secrets,
    pricing: config.pricing,
  };

  function requireKeys(role: CompleteRequest["role"]): { fireworks: string; anthropic: string | undefined } {
    if (credentials.fireworksApiKey === undefined) {
      throw new Error(
        "FIREWORKS_API_KEY is not set (env or .env); the nexus provider needs it for every call.",
      );
    }
    if (role === "teacher" && credentials.anthropicApiKey === undefined) {
      throw new Error(
        "Teacher calls need ANTHROPIC_API_KEY (env or .env) for the Fireworks Claude attempt " +
          "and the direct Anthropic fallback; none is set. (Or use --teacher handoff.)",
      );
    }
    return { fireworks: credentials.fireworksApiKey, anthropic: credentials.anthropicApiKey };
  }

  async function student(req: CompleteRequest, fireworksKey: string): Promise<RemoteCallResult> {
    // NO Anthropic credential on student calls: Nexus Auto cannot route
    // them to a closed model.
    return openAiChat({
      baseUrl: config.nexusBaseUrl,
      model: config.models.nexusStudent,
      apiKey: fireworksKey,
      system: req.system,
      messages: req.messages,
      maxTokens: req.maxTokens,
      ctx,
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });
  }

  async function teacher(req: CompleteRequest, fireworksKey: string, anthropicKey: string): Promise<RemoteCallResult> {
    try {
      return await openAiChat({
        baseUrl: config.nexusBaseUrl,
        model: config.models.nexusTeacher,
        apiKey: fireworksKey,
        system: req.system,
        messages: req.messages,
        maxTokens: req.maxTokens,
        ctx,
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
        extraHeaders: { "x-anthropic-api-key": anthropicKey },
      });
    } catch (fireworksError) {
      if (fireworksError instanceof UsageLimitError || !(fireworksError instanceof HttpError)) {
        throw fireworksError;
      }
      // Fireworks rejected the pinned Claude call: fall back to Anthropic directly.
      try {
        return await anthropicChat({
          baseUrl: config.anthropicBaseUrl,
          model: config.models.directTeacher,
          apiKey: anthropicKey,
          system: req.system,
          messages: req.messages,
          maxTokens: req.maxTokens,
          ctx,
          ...(req.signal !== undefined ? { signal: req.signal } : {}),
        });
      } catch (anthropicError) {
        if (anthropicError instanceof HttpError && isAnthropicCreditError(anthropicError.status, anthropicError.body)) {
          throw new Error(anthropicCreditMessage());
        }
        throw anthropicError;
      }
    }
  }

  return {
    name: "nexus",
    tracker,
    async complete(req: CompleteRequest): Promise<CompleteResponse> {
      const keys = requireKeys(req.role);
      return runAccountedCall({
        req,
        config,
        tracker,
        requestedModel: req.role === "student" ? config.models.nexusStudent : config.models.nexusTeacher,
        lithifyDir: options.lithifyDir,
        call: () =>
          req.role === "student" ? student(req, keys.fireworks) : teacher(req, keys.fireworks, keys.anthropic!),
      });
    },
  };
}
