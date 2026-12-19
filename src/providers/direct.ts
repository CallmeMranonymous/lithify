import type { Credentials, LithifyConfig } from "../config.ts";
import { runAccountedCall } from "./accounting.ts";
import type { FetchLike } from "./http.ts";
import { HttpError } from "./http.ts";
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
 *
 * Same accounting as nexus: reserved/settled cost, real latency, target files
 * logged, truncated replies refused.
 */
export function createDirectProvider(
  config: LithifyConfig,
  credentials: Credentials,
  options: DirectProviderOptions = {},
): ModelProvider & { readonly tracker: CostTracker } {
  const tracker = new CostTracker(
    config.maxCostUsd,
    options.onWarn ?? ((message) => console.warn(`[lithify] ${message}`)),
  );
  const ctx = (secrets: readonly string[]): RemoteContext => ({
    fetchImpl: options.fetchImpl,
    sleep: options.sleep,
    timeoutMs: config.timeoutMs,
    retry: config.retry,
    secrets,
    pricing: config.pricing,
  });

  return {
    name: "direct",
    tracker,
    async complete(req: CompleteRequest): Promise<CompleteResponse> {
      if (req.role === "student") {
        const key = credentials.fireworksApiKey;
        if (key === undefined) {
          throw new Error("FIREWORKS_API_KEY is not set (env or .env); direct student calls need a Fireworks Platform key.");
        }
        return runAccountedCall({
          req,
          config,
          tracker,
          requestedModel: config.models.directStudent,
          lithifyDir: options.lithifyDir,
          call: () =>
            openAiChat({
              baseUrl: config.fireworksPlatformBaseUrl,
              model: config.models.directStudent,
              apiKey: key,
              system: req.system,
              messages: req.messages,
              maxTokens: req.maxTokens,
              ctx: ctx([key]),
              ...(req.signal !== undefined ? { signal: req.signal } : {}),
            }),
        });
      }

      const key = credentials.anthropicApiKey;
      if (key === undefined) {
        throw new Error("ANTHROPIC_API_KEY is not set (env or .env); direct teacher calls need it. (Or use --teacher handoff.)");
      }
      return runAccountedCall({
        req,
        config,
        tracker,
        requestedModel: config.models.directTeacher,
        lithifyDir: options.lithifyDir,
        call: async () => {
          try {
            return await anthropicChat({
              baseUrl: config.anthropicBaseUrl,
              model: config.models.directTeacher,
              apiKey: key,
              system: req.system,
              messages: req.messages,
              maxTokens: req.maxTokens,
              ctx: ctx([key]),
              ...(req.signal !== undefined ? { signal: req.signal } : {}),
            });
          } catch (err) {
            if (err instanceof HttpError && isAnthropicCreditError(err.status, err.body)) {
              throw new Error(anthropicCreditMessage());
            }
            throw err;
          }
        },
      });
    },
  };
}
