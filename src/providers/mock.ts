import { createHash } from "node:crypto";
import type { LithifyConfig } from "../config.ts";
import { computeCost, estimateTokens } from "./cost.ts";
import { appendCall, fileFields } from "./call-log.ts";
import { TransientCallError } from "./http.ts";
import { classifyModel } from "./models.ts";
import type { CompleteRequest, CompleteResponse, ModelProvider } from "./types.ts";

export interface MockProviderOptions {
  /** Directory for `.lithify/calls.jsonl`. When set, calls are logged. */
  lithifyDir?: string;
  /**
   * Scripted responses for tests: return the response text for a request, or
   * undefined to fall back to the default deterministic mock text. The
   * request (system + messages) is inspectable, so tests can key on the
   * prompt's file markers and roles.
   */
  respond?: (req: CompleteRequest) => string | undefined;
}

/**
 * Deterministic fake provider for tests and offline UI work.
 *
 * The response text is derived from a SHA-256 hash of the full request, so the
 * same request always produces the same reply. Token counts come from the
 * actual strings and cost is computed from config prices, so cost accounting
 * can be tested without any network access.
 */
export function createMockProvider(
  config: LithifyConfig,
  options: MockProviderOptions = {},
): ModelProvider {
  return {
    name: "mock",
    async complete(req: CompleteRequest): Promise<CompleteResponse> {
      if (req.signal?.aborted === true) {
        throw new TransientCallError("Model call was cancelled.", "cancelled");
      }
      const startedAt = Date.now();
      const modelUsed =
        req.role === "teacher" ? config.models.mockTeacher : config.models.mockStudent;

      const requestHash = hashRequest(req);
      const scripted = options.respond?.(req);
      const text =
        scripted ??
        [
          `// lithify ${req.role} response`,
          `// request ${requestHash}`,
          `// model ${modelUsed}`,
          `mock output for a request of ${req.messages.length} message(s)`,
        ].join("\n");

      const inputTokens =
        estimateTokens(req.system) +
        req.messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
      const outputTokens = estimateTokens(text);

      const response: CompleteResponse = {
        text,
        modelUsed,
        inputTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: computeCost(config.pricing[modelUsed], {
          inputTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens,
        }),
        modelClass: classifyModel(modelUsed),
      };
      response.costSource = response.costUsd === null ? "unpriced" : "config";

      if (options.lithifyDir !== undefined) {
        appendCall(options.lithifyDir, {
          timestamp: new Date().toISOString(),
          role: req.role,
          model: response.modelUsed,
          inputTokens: response.inputTokens,
          outputTokens: response.outputTokens,
          costUsd: response.costUsd,
          mode: "api",
          latencyMs: Math.max(0, Date.now() - startedAt),
          ...fileFields(req.files),
        });
      }

      return response;
    },
  };
}

function hashRequest(req: CompleteRequest): string {
  const payload = JSON.stringify({
    role: req.role,
    system: req.system,
    messages: req.messages,
    maxTokens: req.maxTokens,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}
