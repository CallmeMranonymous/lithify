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

/** The provider's usage limit is exhausted (e.g. Fireworks Pro included
 *  usage): stop the run cleanly, never retry. */
export class UsageLimitError extends Error {
  override name = "UsageLimitError";
}

/** The configured cost ceiling (config.maxCostUsd) has been reached. */
export class CostLimitError extends Error {
  override name = "CostLimitError";
}

/** Anthropic credit balance too low: report clearly, never retry. */
export class CreditError extends Error {
  override name = "CreditError";
}

/** The model stopped because it hit max_tokens (finish_reason "length" /
 *  stop_reason "max_tokens"). The reply is incomplete and is never written. */
export class TruncatedResponseError extends Error {
  override name = "TruncatedResponseError";
}

export interface HttpOptions {
  fetchImpl?: FetchLike | undefined;
  timeoutMs?: number;
  retry?: { maxRetries: number; backoffMs: number };
  /** Injectable for tests so retries don't actually sleep. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Values scrubbed from every error message (API keys). */
  secrets?: readonly string[];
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
  for (let attempt = 0; attempt < attempts; attempt++) {
    let response: HttpResponse;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    } catch (err) {
      // Network failure: retryable, but the message may contain a key.
      lastError = new Error(redact(errorMessage(err), secrets));
      if (attempt + 1 < attempts) {
        await sleep(backoffDelayMs(retry, attempt, undefined));
        continue;
      }
      throw lastError;
    }

    if (response.status >= 200 && response.status < 300) return response;

    const bodyText = response.text;
    if (isUsageLimitResponse(response.status, bodyText)) {
      throw new UsageLimitError(
        redact(
          `Provider usage limit reached (${response.status}); stopping cleanly instead of retrying. ${summarizeBody(bodyText)}`,
          secrets,
        ),
      );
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

/** 402, or a 429 whose body says the included-usage quota (not a plain
 *  rate limit) ran out. */
function isUsageLimitResponse(status: number, body: string): boolean {
  if (status === 402) return true;
  if (status !== 429) return false;
  return /usage limit|included usage|quota|billing|turns? (are )?paused/i.test(body);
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
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? 120_000);
    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      const headers: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value;
      });
      return { status: response.status, headers, text: await response.text() };
    } finally {
      clearTimeout(timer);
    }
  };
}
