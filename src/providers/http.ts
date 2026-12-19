/** Minimal HTTP layer for model providers: POST JSON with retry, backoff,
 *  Retry-After support and secret redaction. Never logs or throws keys. */

export interface HttpResponse {
  status: number;
  /** Header names lower-cased. */
  headers: Record<string, string>;
  text: string;
}

export type FetchLike = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<HttpResponse>;

export class HttpError extends Error {
  override name = "HttpError";
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
  }
}

/** The provider's usage limit is exhausted (e.g. Nexus included usage,
 *  error code "usage_limit_reached"): stop the run cleanly, never retry.
 *  The message is one short line with the reset time in local time. */
export class UsageLimitError extends Error {
  override name = "UsageLimitError";
  constructor(message: string, readonly resetAt?: Date) {
    super(message);
  }
}

/** The Nexus error code for an exhausted usage window. */
export const USAGE_LIMIT_CODE = "usage_limit_reached";

/** Reset time in the machine's local time zone, e.g. "Dec 18, 2026, 9:00 PM". */
export function formatLocalTime(date: Date): string {
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Recognise a usage-limit response: error code "usage_limit_reached"
 * anywhere it is usually put (`error.code`, `code`, `error.type`, `type`),
 * HTTP 402, or a 429 whose body clearly describes an included-usage limit.
 * Returns the reset time when the body or headers carry one.
 */
export function parseUsageLimit(
  status: number,
  body: string,
  headers: Record<string, string>,
  now: Date = new Date(),
): { resetAt: Date | undefined } | undefined {
  const json = safeParse(body);
  const err = isRecord(json?.["error"]) ? (json!["error"] as Record<string, unknown>) : undefined;
  const codes = [err?.["code"], json?.["code"], err?.["type"], json?.["type"]].filter((c) => typeof c === "string");
  const byCode = codes.includes(USAGE_LIMIT_CODE);
  const byStatus = status === 402;
  const byText = status === 429 && /usage[_ ]limit|included usage|turns? (are )?paused/i.test(body);
  if (!byCode && !byStatus && !byText) return undefined;
  return { resetAt: findResetTime([err, json], headers, now) };
}

const RESET_KEYS = ["reset_at", "resets_at", "resetAt", "resetsAt", "reset_time", "resetTime", "reset", "window_reset_at"];
const RESET_DURATION_KEYS = [
  "retry_after",
  "retryAfter",
  "resets_in_seconds",
  "resetsInSeconds",
  "reset_in_seconds",
  "resetInSeconds",
  "retry_after_seconds",
];

function findResetTime(
  sources: ReadonlyArray<Record<string, unknown> | undefined>,
  headers: Record<string, string>,
  now: Date,
): Date | undefined {
  for (const source of sources) {
    if (source === undefined) continue;
    const found = resetInRecord(source, now, 0);
    if (found !== undefined) return found;
  }
  for (const header of ["x-ratelimit-reset", "ratelimit-reset", "x-usage-reset"]) {
    const date = toDate(headers[header], now);
    if (date !== undefined) return date;
  }
  const retryAfter = headers["retry-after"];
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && retryAfter.trim() !== "") return new Date(now.getTime() + seconds * 1000);
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return new Date(date);
  }
  return undefined;
}

/** Look for a reset time in this object or up to 3 levels of nested objects. */
function resetInRecord(record: Record<string, unknown>, now: Date, depth: number): Date | undefined {
  for (const key of RESET_KEYS) {
    const date = toDate(record[key], now);
    if (date !== undefined) return date;
  }
  for (const key of RESET_DURATION_KEYS) {
    const seconds = record[key];
    if (typeof seconds === "number" && Number.isFinite(seconds)) {
      return new Date(now.getTime() + seconds * 1000);
    }
  }
  if (depth >= 3) return undefined;
  for (const value of Object.values(record)) {
    if (isRecord(value)) {
      const date = resetInRecord(value, now, depth + 1);
      if (date !== undefined) return date;
    }
  }
  return undefined;
}

/** ISO strings, epoch seconds or epoch milliseconds. */
function toDate(value: unknown, now: Date): Date | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Epoch seconds (< 1e11) or epoch milliseconds.
    return new Date(value < 1e11 ? value * 1000 : value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    if (/^\d+(\.\d+)?$/.test(value.trim())) return toDate(Number(value), now);
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : new Date(parsed);
  }
  return undefined;
}

export function usageLimitMessage(resetAt: Date | undefined): string {
  return resetAt !== undefined
    ? `Nexus usage limit reached; resets at ${formatLocalTime(resetAt)}.`
    : "Nexus usage limit reached; reset time not given.";
}

function safeParse(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The configured cost ceiling (config.maxCostUsd) has been reached. */
export class CostLimitError extends Error {
  override name = "CostLimitError";
}

/**
 * A call that failed without a usable reply because of the transport:
 * timeout, network failure, or cancellation (the run stopped, or the attempt
 * deadline fired). The pipeline leaves such files pending instead of failed.
 */
export class TransientCallError extends Error {
  override name = "TransientCallError";
  constructor(
    message: string,
    readonly kind: "timeout" | "network" | "cancelled",
  ) {
    super(message);
  }
}

/** Anthropic credit balance too low: report clearly, never retry. */
export class CreditError extends Error {
  override name = "CreditError";
}

/** Real usage/accounting of a reply cut off at max_tokens. */
export interface TruncatedCallInfo {
  modelUsed: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number | null;
  costSource?: "api" | "config" | "unpriced";
  modelClass?: "open" | "closed";
  latencyMs?: number;
}

/** The model stopped because it hit max_tokens (finish_reason "length" /
 *  stop_reason "max_tokens"). The reply is incomplete and is never written,
 *  but its real usage/model/cost is carried so it can be logged. */
export class TruncatedResponseError extends Error {
  override name = "TruncatedResponseError";
  constructor(message: string, readonly info?: TruncatedCallInfo) {
    super(message);
  }
}

export interface HttpOptions {
  fetchImpl?: FetchLike | undefined;
  timeoutMs?: number;
  retry?: { maxRetries: number; backoffMs: number };
  /** Injectable for tests so retries don't actually sleep. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Values scrubbed from every error message (API keys). */
  secrets?: readonly string[];
  /** Aborts the request (run stopping or per-attempt deadline). */
  signal?: AbortSignal | undefined;
}

const RETRY_AFTER_CAP_MS = 30_000;

export async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  options: HttpOptions = {},
): Promise<HttpResponse> {
  const retry = options.retry ?? { maxRetries: 0, backoffMs: 1_000 };
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fetchImpl = options.fetchImpl ?? defaultFetch(options.timeoutMs);
  const secrets = (options.secrets ?? []).filter((s) => s !== "");

  let lastError: Error | undefined;
  const attempts = 1 + Math.max(0, retry.maxRetries);
  const signal = options.signal;
  const aborted = (): boolean => signal?.aborted === true;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (aborted()) {
      throw new TransientCallError("Model call was cancelled.", "cancelled");
    }
    let response: HttpResponse;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (err) {
      if (aborted()) {
        throw new TransientCallError("Model call was cancelled.", "cancelled");
      }
      const timedOut = err instanceof TransientCallError && err.kind === "timeout";
      // Network failure or a per-request timeout: retryable, but the message
      // may contain a key. Cancellation is never retried.
      if (err instanceof TransientCallError && err.kind === "cancelled") {
        throw new TransientCallError(redact(err.message, secrets), "cancelled");
      }
      lastError = new TransientCallError(
        redact(errorMessage(err), secrets),
        timedOut ? "timeout" : "network",
      );
      if (attempt + 1 < attempts) {
        await sleep(backoffDelayMs(retry, attempt, undefined));
        if (aborted()) {
          throw new TransientCallError("Model call was cancelled.", "cancelled");
        }
        continue;
      }
      throw lastError;
    }

    if (response.status >= 200 && response.status < 300) return response;

    const bodyText = response.text;
    const usageLimit = parseUsageLimit(response.status, bodyText, response.headers);
    if (usageLimit !== undefined) {
      // One short line, never the raw JSON body.
      throw new UsageLimitError(usageLimitMessage(usageLimit.resetAt), usageLimit.resetAt);
    }
    if (response.status === 429 || response.status >= 500) {
      lastError = new HttpError(
        redact(`HTTP ${response.status} from ${hostOf(url)}: ${summarizeBody(bodyText)}`, secrets),
        response.status,
        redact(bodyText, secrets),
      );
      if (attempt + 1 < attempts) {
        await sleep(backoffDelayMs(retry, attempt, retryAfterMs(response.headers)));
        continue;
      }
      throw lastError;
    }
    // Other 4xx: never retried.
    throw new HttpError(
      redact(`HTTP ${response.status} from ${hostOf(url)}: ${summarizeBody(bodyText)}`, secrets),
      response.status,
      redact(bodyText, secrets),
    );
  }
  throw lastError ?? new Error("HTTP request failed");
}

function backoffDelayMs(
  retry: { backoffMs: number },
  attempt: number,
  retryAfter: number | undefined,
): number {
  const capped = Math.min(retry.backoffMs * 2 ** attempt, RETRY_AFTER_CAP_MS);
  if (retryAfter === undefined) return capped;
  return Math.min(Math.max(retryAfter, 0), RETRY_AFTER_CAP_MS);
}

function retryAfterMs(headers: Record<string, string>): number | undefined {
  const value = headers["retry-after"];
  if (value === undefined) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && value.trim() !== "") return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : date - Date.now();
}

function summarizeBody(body: string): string {
  const trimmed = body.trim();
  return trimmed === "" ? "(empty body)" : trimmed.slice(0, 300);
}

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret !== "") out = out.split(secret).join("[redacted]");
  }
  return out;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function defaultFetch(timeoutMs?: number): FetchLike {
  return async (url, init) => {
    const controller = new AbortController();
    let timedOut = false;
    const limit = timeoutMs ?? 120_000;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, limit);
    const external = init.signal;
    const onExternalAbort = (): void => controller.abort();
    if (external !== undefined) {
      if (external.aborted) controller.abort();
      else external.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const response = await fetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: controller.signal,
      });
      const headers: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value;
      });
      return { status: response.status, headers, text: await response.text() };
    } catch (err) {
      if (external?.aborted === true) {
        throw new TransientCallError("Model call was cancelled.", "cancelled");
      }
      if (timedOut) {
        throw new TransientCallError(`Model call timed out after ${limit}ms.`, "timeout");
      }
      throw err;
    } finally {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    }
  };
}
