import type { LithifyConfig, ModelPricing } from "../config.ts";
import { computeCost, estimateTokens } from "./cost.ts";
import type { TokenUsage } from "./cost.ts";
import { CostLimitError } from "./http.ts";
import { classifyModel } from "./models.ts";
import type { CompleteRequest } from "./types.ts";

export interface Reservation {
  readonly id: number;
  readonly estimateUsd: number;
}

/** Usage observed so far for one requested model (e.g. Nexus `auto`). */
export interface ObservedUsage {
  calls: number;
  /** Largest output token count seen (capped per request by maxTokens). */
  maxOutputTokens: number;
  /** Models the provider reported for this bucket. */
  models: string[];
}

/** Safety margin on observed output tokens: estimates aim a little high so a
 *  typical call's actual cost stays inside its reservation. */
export const ESTIMATE_SAFETY_MARGIN = 1.5;
/** Output-token assumption before anything has been observed: a modest fixed
 *  size (never the full maxTokens, which includes a huge reasoning allowance
 *  and made a tiny file look like it would cost ~$0.32). */
export const DEFAULT_ESTIMATE_OUTPUT_TOKENS = 4096;

/**
 * Enforces config.maxCostUsd, including with parallel calls: before each call
 * an estimated cost is *reserved* (the call is refused if spent + reserved +
 * estimate would exceed the ceiling, or if actual spend has already reached
 * it); afterwards the reservation is settled against the actual cost, or
 * released if the call failed. Actual spend is always counted in full, so the
 * cap stays strict for what was really spent.
 *
 * Estimates are based on observed usage: the first call for a requested model
 * reserves a modest default output size; every later call reserves the
 * largest output actually seen (with a safety margin), priced at the priciest
 * model observed for that requested model (so Nexus `auto` stays conservative
 * without assuming the priciest open model at full maxTokens).
 *
 * Unpriced calls (no API cost, no config price) release their reservation, add
 * nothing, and are warned about — never silently free.
 */
export class CostTracker {
  spentUsd = 0;
  reservedUsd = 0;
  unpricedCalls = 0;
  private nextId = 1;
  private readonly open = new Map<number, { estimateUsd: number; requestedModel: string }>();
  private readonly buckets = new Map<number, string>();
  private readonly observed = new Map<string, { calls: number; maxOutputTokens: number; models: Set<string> }>();
  private readonly warnedModels = new Set<string>();

  constructor(
    private readonly maxCostUsd: number,
    private readonly onWarn: (message: string) => void,
  ) {}

  reserve(estimateUsd: number, requestedModel = ""): Reservation {
    const estimate = Math.max(0, estimateUsd);
    if (this.spentUsd >= this.maxCostUsd) {
      throw new CostLimitError(
        `Stopping before the next model call: spent $${this.spentUsd.toFixed(4)} has reached ` +
          `maxCostUsd ($${this.maxCostUsd}).`,
      );
    }
    if (this.spentUsd + this.reservedUsd + estimate > this.maxCostUsd) {
      throw new CostLimitError(
        `Stopping before the next model call: spent $${this.spentUsd.toFixed(4)} + reserved ` +
          `$${this.reservedUsd.toFixed(4)} + this call's estimate $${estimate.toFixed(4)} would exceed ` +
          `maxCostUsd ($${this.maxCostUsd}).`,
      );
    }
    const reservation = { id: this.nextId++, estimateUsd: estimate };
    this.open.set(reservation.id, { estimateUsd: estimate, requestedModel });
    this.reservedUsd += estimate;
    return reservation;
  }

  /** Replace the reservation with the actual cost (null = unpriced) and
   *  record the usage observed for the requested model. */
  settle(
    reservation: Reservation,
    modelUsed: string,
    costUsd: number | null,
    usage?: TokenUsage,
  ): void {
    const entry = this.open.get(reservation.id);
    this.release(reservation);
    if (usage !== undefined && entry !== undefined && entry.requestedModel !== "") {
      const bucket = this.observed.get(entry.requestedModel) ?? {
        calls: 0,
        maxOutputTokens: 0,
        models: new Set<string>(),
      };
      bucket.calls += 1;
      bucket.maxOutputTokens = Math.max(bucket.maxOutputTokens, usage.outputTokens);
      bucket.models.add(modelUsed);
      this.observed.set(entry.requestedModel, bucket);
    }
    if (costUsd === null) {
      this.unpricedCalls += 1;
      if (!this.warnedModels.has(modelUsed)) {
        this.warnedModels.add(modelUsed);
        this.onWarn(
          `unpriced model "${modelUsed}": the response carried no cost and config has no price for it — ` +
            "this call is not counted toward maxCostUsd",
        );
      }
      return;
    }
    this.spentUsd += costUsd;
  }

  /** Drop a reservation without spending (the call failed before a reply). */
  release(reservation: Reservation): void {
    const entry = this.open.get(reservation.id);
    if (entry === undefined) return;
    this.open.delete(reservation.id);
    this.reservedUsd = Math.max(0, this.reservedUsd - entry.estimateUsd);
  }

  /** Usage observed so far for a requested model, if any. */
  observedFor(requestedModel: string): ObservedUsage | undefined {
    const bucket = this.observed.get(requestedModel);
    if (bucket === undefined || bucket.calls === 0) return undefined;
    return {
      calls: bucket.calls,
      maxOutputTokens: bucket.maxOutputTokens,
      models: [...bucket.models],
    };
  }
}

/**
 * Cost estimate for a call before it is sent.
 *
 * - Input tokens are estimated from the prompt text (a small, known quantity).
 * - Output tokens: once calls have been observed for this requested model, the
 *   largest output seen so far × ESTIMATE_SAFETY_MARGIN; before any
 *   observation, a modest default (max(4096, 1.5× input)), never the full
 *   maxTokens (which includes a large reasoning allowance). Either way the
 *   estimate is capped at req.maxTokens.
 * - Price: the requested model's own config price; for Nexus `auto` (no price
 *   of its own) the priciest model observed in this bucket, else the priciest
 *   priced model of the same class.
 */
export function estimateCallCostUsd(
  config: LithifyConfig,
  requestedModel: string,
  req: CompleteRequest,
  observed?: ObservedUsage,
): number {
  const inputTokens =
    estimateTokens(req.system) + req.messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
  const pricing = pricingFor(config, requestedModel, req.role === "teacher" ? "closed" : "open", observed);
  let outputTokens: number;
  if (observed !== undefined && observed.calls > 0) {
    outputTokens = Math.ceil(observed.maxOutputTokens * ESTIMATE_SAFETY_MARGIN);
  } else {
    outputTokens = Math.max(DEFAULT_ESTIMATE_OUTPUT_TOKENS, Math.ceil(inputTokens * 1.5));
  }
  outputTokens = Math.min(req.maxTokens, outputTokens);
  return (
    computeCost(pricing, {
      inputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens,
    }) ?? 0
  );
}

function pricingFor(
  config: LithifyConfig,
  requestedModel: string,
  modelClass: "open" | "closed",
  observed: ObservedUsage | undefined,
): ModelPricing | undefined {
  const direct = config.pricing[requestedModel];
  if (direct !== undefined) return direct;
  if (observed !== undefined) {
    let best: ModelPricing | undefined;
    for (const model of observed.models) {
      const price = config.pricing[model];
      if (price === undefined) continue;
      if (best === undefined || price.outputPerMillion > best.outputPerMillion) best = price;
    }
    if (best !== undefined) return best;
  }
  return priciest(config.pricing, modelClass);
}

function priciest(
  pricing: Record<string, ModelPricing>,
  modelClass: "open" | "closed",
): ModelPricing | undefined {
  let best: ModelPricing | undefined;
  for (const [model, price] of Object.entries(pricing)) {
    if (model.startsWith("mock-") || classifyModel(model) !== modelClass) continue;
    if (best === undefined || price.outputPerMillion > best.outputPerMillion) best = price;
  }
  return best;
}
