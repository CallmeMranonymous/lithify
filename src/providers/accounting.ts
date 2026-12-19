import type { LithifyConfig } from "../config.ts";
import { appendCall, fileFields } from "./call-log.ts";
import { TruncatedResponseError } from "./http.ts";
import { classifyModel } from "./models.ts";
import type { RemoteCallResult } from "./remote.ts";
import { estimateCallCostUsd } from "./tracker.ts";
import type { CostTracker } from "./tracker.ts";
import type { CompleteRequest, CompleteResponse } from "./types.ts";

/**
 * Wrap one remote model call with cost accounting and logging:
 * reserve an estimated cost (refused if it would exceed maxCostUsd, even with
 * parallel calls in flight), make the call, settle the actual cost (or release
 * on failure), log it with real latency and target files, and refuse a reply
 * the model cut off at max_tokens — it is counted and logged, never returned.
 */
export async function runAccountedCall(params: {
  req: CompleteRequest;
  config: LithifyConfig;
  tracker: CostTracker;
  /** The model the request asks for (for the pre-call estimate). */
  requestedModel: string;
  lithifyDir?: string | undefined;
  call: () => Promise<RemoteCallResult>;
}): Promise<CompleteResponse> {
  const { req, tracker } = params;
  const observed = tracker.observedFor(params.requestedModel);
  const reservation = tracker.reserve(
    estimateCallCostUsd(params.config, params.requestedModel, req, observed),
    params.requestedModel,
  );
  const startedAt = Date.now();

  let result: RemoteCallResult;
  try {
    result = await params.call();
  } catch (err) {
    tracker.release(reservation);
    throw err;
  }
  const latencyMs = Math.max(0, Date.now() - startedAt);
  tracker.settle(reservation, result.modelUsed, result.costUsd, result.usage);

  const modelClass = classifyModel(result.modelUsed);
  if (params.lithifyDir !== undefined) {
    appendCall(params.lithifyDir, {
      timestamp: new Date().toISOString(),
      role: req.role,
      model: result.modelUsed,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      costUsd: result.costUsd,
      costSource: result.costSource,
      modelClass,
      mode: "api",
      latencyMs,
      ...fileFields(req.files),
    });
  }

  if (result.truncated) {
    throw new TruncatedResponseError(
      `Model output was cut off (${result.stopReason ?? "max tokens"}) at maxTokens=${req.maxTokens}; ` +
        "the incomplete reply was not written.",
      {
        modelUsed: result.modelUsed,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cacheReadTokens: result.usage.cacheReadTokens,
        cacheWriteTokens: result.usage.cacheWriteTokens,
        costUsd: result.costUsd,
        costSource: result.costSource,
        modelClass,
        latencyMs,
      },
    );
  }

  return {
    text: result.text,
    modelUsed: result.modelUsed,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    cacheReadTokens: result.usage.cacheReadTokens,
    cacheWriteTokens: result.usage.cacheWriteTokens,
    costUsd: result.costUsd,
    modelClass,
    costSource: result.costSource,
  };
}
