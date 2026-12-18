import { CostLimitError } from "./http.ts";

/**
 * Tracks accumulated cost against config.maxCostUsd and warns about calls
 * whose model is unpriced (no API-reported cost, no config price). Unpriced
 * calls are never silently free.
 */
export class CostTracker {
  spentUsd = 0;
  unpricedCalls = 0;
  private readonly warnedModels = new Set<string>();

  constructor(
    private readonly maxCostUsd: number,
    private readonly onWarn: (message: string) => void,
  ) {}

  /** Call before every model call: throws when the ceiling is already
   *  reached, so a run stops before going over. */
  ensureUnderLimit(): void {
    if (this.spentUsd >= this.maxCostUsd) {
      throw new CostLimitError(
        `Stopping before the next model call: accumulated cost $${this.spentUsd.toFixed(4)} ` +
          `has reached the configured maxCostUsd ($${this.maxCostUsd}).`,
      );
    }
  }

  record(modelUsed: string, costUsd: number | null): void {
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
}
