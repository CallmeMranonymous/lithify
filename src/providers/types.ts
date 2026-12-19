export type ModelRole = "teacher" | "student";

export interface Msg {
  role: "user" | "assistant";
  content: string;
}

export interface CompleteRequest {
  role: ModelRole;
  system: string;
  messages: Msg[];
  maxTokens: number;
  /** Target-repo files this call is for (logged in calls.jsonl). */
  files?: readonly string[];
  /** Aborts the call (run stopping, or the per-attempt deadline). */
  signal?: AbortSignal | undefined;
}

export interface CompleteResponse {
  text: string;
  modelUsed: string;
  /**
   * Fresh (uncached) input tokens, excluding cache reads and writes —
   * providers must normalise their usage to this convention
   * (see `fromAnthropicUsage` / `fromOpenAIUsage`).
   */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number | null;
  /** Classified from the response's model field, never by role. */
  modelClass?: "open" | "closed";
  /** Where the cost came from: the API's usage.cost, config prices, or neither. */
  costSource?: "api" | "config" | "unpriced";
}

/**
 * Every model call in Lithify goes through this interface, regardless of
 * provider. `role` selects which model a provider uses (teacher = Claude,
 * student = open model via Nexus Auto) — but the *label* recorded for a call
 * always comes from the response's `model` field, never from the role.
 */
export interface ModelProvider {
  readonly name: string;
  complete(req: CompleteRequest): Promise<CompleteResponse>;
}
