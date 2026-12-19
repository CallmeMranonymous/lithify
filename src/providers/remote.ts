import type { LithifyConfig, ModelPricing } from "../config.ts";
import { computeCost, fromAnthropicUsage, fromOpenAIUsage } from "./cost.ts";
import type { AnthropicUsage, OpenAIUsage, TokenUsage } from "./cost.ts";
import { postJson } from "./http.ts";
import type { FetchLike, HttpOptions } from "./http.ts";
import { classifyModel } from "./models.ts";
import type { Msg } from "./types.ts";

export type CostSource = "api" | "config" | "unpriced";

export interface RemoteCallResult {
  text: string;
  modelUsed: string;
  usage: TokenUsage;
  costUsd: number | null;
  costSource: CostSource;
  /** True when the model stopped at max_tokens: the text is incomplete. */
  truncated: boolean;
  /** The raw finish/stop reason, for messages. */
  stopReason: string | undefined;
}

/** Context shared by every remote call in a run. */
export interface RemoteContext {
  fetchImpl?: FetchLike | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  timeoutMs: number;
  retry: { maxRetries: number; backoffMs: number };
  secrets: readonly string[];
  pricing: Record<string, ModelPricing>;
}

export const ANTHROPIC_VERSION = "2023-06-01";

/**
 * OpenAI-compatible Chat Completions call (Nexus Auto and pinned Fireworks
 * models). `extraHeaders` is how the teacher's `x-anthropic-api-key` is
 * added — student callers must pass none.
 */
export async function openAiChat(params: {
  baseUrl: string;
  model: string;
  apiKey: string;
  system: string;
  messages: readonly Msg[];
  maxTokens: number;
  ctx: RemoteContext;
  extraHeaders?: Record<string, string>;
  signal?: AbortSignal | undefined;
}): Promise<RemoteCallResult> {
  const response = await postJson(
    `${params.baseUrl.replace(/\/$/, "")}/chat/completions`,
    {
      "content-type": "application/json",
      Authorization: `Bearer ${params.apiKey}`,
      ...params.extraHeaders,
    },
    {
      model: params.model,
      max_tokens: params.maxTokens,
      messages: [
        { role: "system", content: params.system },
        ...params.messages.map((m) => ({ role: m.role, content: m.content })),
      ],
    },
    httpOptions(params.ctx, params.signal),
  );

  const json = safeJson(response.text) as {
    model?: string;
    choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
    usage?: OpenAIUsage & { cost?: unknown; cost_details?: unknown; reasoning_tokens?: unknown };
  };
  const choice = json.choices?.[0];
  const stopReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined;
  const content = choice?.message?.content;
  const text = (typeof content === "string" ? content : contentText(content)) ?? "";

  const usage = fromOpenAIUsage(json.usage ?? { prompt_tokens: 0 });
  const modelUsed = json.model ?? params.model;
  const cost = resolveCost(json.usage?.cost, usage, params.ctx.pricing[modelUsed], classifyModel(modelUsed));
  const truncated = stopReason === "length";
  if (!truncated && text === "") {
    throw new Error("Model response had no message content.");
  }
  return { text, modelUsed, usage, ...cost, truncated, stopReason };
}

/** Anthropic Messages API call (direct teacher, and the Nexus fallback). */
export async function anthropicChat(params: {
  baseUrl: string;
  model: string;
  apiKey: string;
  system: string;
  messages: readonly Msg[];
  maxTokens: number;
  ctx: RemoteContext;
  signal?: AbortSignal | undefined;
}): Promise<RemoteCallResult> {
  const response = await postJson(
    `${params.baseUrl.replace(/\/$/, "")}/v1/messages`,
    {
      "content-type": "application/json",
      "x-api-key": params.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    {
      model: params.model,
      system: params.system,
      max_tokens: params.maxTokens,
      messages: params.messages.map((m) => ({ role: m.role, content: m.content })),
    },
    httpOptions(params.ctx, params.signal),
  );

  const json = safeJson(response.text) as {
    model?: string;
    content?: Array<{ type?: string; text?: unknown }>;
    stop_reason?: unknown;
    usage?: AnthropicUsage & { cost?: unknown };
  };
  const stopReason = typeof json.stop_reason === "string" ? json.stop_reason : undefined;
  const text = (json.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("\n");

  const usage = fromAnthropicUsage(json.usage ?? { input_tokens: 0, output_tokens: 0 });
  const modelUsed = json.model ?? params.model;
  const cost = resolveCost(json.usage?.cost, usage, params.ctx.pricing[modelUsed], classifyModel(modelUsed));
  const truncated = stopReason === "max_tokens";
  if (!truncated && text === "") {
    throw new Error("Anthropic response had no text content.");
  }
  return { text, modelUsed, usage, ...cost, truncated, stopReason };
}

/**
 * Prefer the provider-reported cost (`usage.cost`, USD) when present;
 * otherwise compute from the token counts and config prices; if neither is
 * possible the call is unpriced (null), never $0.
 *
 * Closed models (Claude, GPT): if usage.cost is missing, 0, or below the cost
 * computed from config list prices, the computed cost is recorded — a closed
 * model is never logged cheaper than its list price.
 */
export function resolveCost(
  apiCost: unknown,
  usage: TokenUsage,
  pricing: ModelPricing | undefined,
  modelClass: "open" | "closed" = "open",
): { costUsd: number | null; costSource: CostSource } {
  const computed = computeCost(pricing, usage);
  const hasApiCost = typeof apiCost === "number" && Number.isFinite(apiCost);
  if (modelClass === "closed" && computed !== null) {
    if (!hasApiCost || (apiCost as number) <= 0 || (apiCost as number) < computed) {
      return { costUsd: computed, costSource: "config" };
    }
  }
  if (hasApiCost) {
    return { costUsd: Math.round((apiCost as number) * 1e8) / 1e8, costSource: "api" };
  }
  return computed === null
    ? { costUsd: null, costSource: "unpriced" }
    : { costUsd: computed, costSource: "config" };
}

/** True when an Anthropic-style error body says the credit balance is too
 *  low. Reported clearly and never retried. */
export function isAnthropicCreditError(status: number, body: string): boolean {
  if (status !== 400 && status !== 402) return false;
  return /credit balance is too low|insufficient credit|billing.{0,40}(low|credit)|current credit/i.test(body);
}

export function anthropicCreditMessage(): string {
  return (
    "Anthropic credit balance is too low for teacher calls. " +
    "Top up at https://console.anthropic.com and rerun. This error is not retried."
  );
}

function httpOptions(ctx: RemoteContext, signal?: AbortSignal | undefined): HttpOptions {
  return {
    fetchImpl: ctx.fetchImpl,
    sleep: ctx.sleep,
    timeoutMs: ctx.timeoutMs,
    retry: ctx.retry,
    secrets: ctx.secrets,
    ...(signal !== undefined ? { signal } : {}),
  };
}

function safeJson(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function contentText(content: unknown): string | undefined {
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "object" && part !== null && "text" in part && typeof (part as { text: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("");
  }
  return undefined;
}
