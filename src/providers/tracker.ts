import type { LithifyConfig, ModelPricing } from "../config.ts";
import { computeCost, estimateTokens } from "./cost.ts";
import { CostLimitError } from "./http.ts";
import { classifyModel } from "./models.ts";
import type { CompleteRequest } from "./types.ts";

export interface Reservation {
  readonly id: number;
  readonly estimateUsd: number;
}

/**
 * Enforces config.maxCostUsd, including with parallel calls: before each call
 * an estimated cost is *reserved* (the call is refused if spent + reserved +
 * estimate would exceed the ceiling); afterwards the reservation is settled
 * against the actual cost, or released if the call failed. Unpriced calls
 * (no API cost, no config price) release their reservation, add nothing, and
 * are warned about — never silently free.
 */
export class CostTracker {
  spentUsd = 0;
  reservedUsd = 0;
  unpricedCalls = 0;
  private nextId = 1;
  private readonly open = new Map<number, number>();
  private readonly warnedModels = new Set<string>();

  constructor(
    private readonly maxCostUsd: number,
    private readonly onWarn: (message: string) => void,
  ) {}

  reserve(estimateUsd: number): Reservation {
    const estimate = Math.max(0, estimateUsd);
    if (this.spentUsd + this.reservedUsd + estimate > this.maxCostUsd) {
      throw new CostLimitError(
        `Stopping before the next model call: spent $${this.spentUsd.toFixed(4)} + reserved ` +
          `$${this.reservedUsd.toFixed(4)} + this call's estimate $${estimate.toFixed(4)} would exceed ` +
          `maxCostUsd ($${this.maxCostUsd}).`,
      );
    }
    const reservation = { id: this.nextId++, estimateUsd: estimate };
    this.open.set(reservation.id, estimate);
    this.reservedUsd += estimate;
    return reservation;
  }

  /** Replace the reservation with the actual cost (null = unpriced). */
  settle(reservation: Reservation, modelUsed: string, costUsd: number | null): void {
    this.release(reservation);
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
    const estimate = this.open.get(reservation.id);
    if (estimate === undefined) return;
    this.open.delete(reservation.id);
    this.reservedUsd = Math.max(0, this.reservedUsd - estimate);
  }
}

/**
 * Conservative cost estimate for a call before it is sent: estimated input
 * tokens plus the full maxTokens of output, at the requested model's config
 * price — or, for a model with no price (e.g. Nexus `auto`, which picks the
 * model per call), the most expensive priced model of the same class.
 */
export function estimateCallCostUsd(
  config: LithifyConfig,
  requestedModel: string,
  req: CompleteRequest,
): number {
  const inputTokens =
    estimateTokens(req.system) + req.messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
  const pricing = config.pricing[requestedModel] ?? priciest(config.pricing, req.role === "teacher" ? "closed" : "open");
  return (
    computeCost(pricing, {
      inputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: req.maxTokens,
    }) ?? 0
  );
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
