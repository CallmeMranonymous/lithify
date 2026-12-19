import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { LithifyConfig } from "../src/config.ts";
import { CostLimitError, HttpError, UsageLimitError } from "../src/providers/http.ts";
import type { FetchLike, HttpResponse } from "../src/providers/http.ts";
import { classifyModel } from "../src/providers/models.ts";
import { estimateCallCostUsd } from "../src/providers/tracker.ts";
import { createDirectProvider } from "../src/providers/direct.ts";
import { createNexusProvider } from "../src/providers/nexus.ts";
import { readCalls } from "../src/providers/call-log.ts";
import type { CompleteRequest } from "../src/providers/types.ts";

const FW_KEY = "fw_test_SECRET_key_123456";
const AN_KEY = "sk-ant-SECRET-key-abcdef";
const CREDS = { fireworksApiKey: FW_KEY, anthropicApiKey: AN_KEY };

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function makeFetch(
  handler: (req: CapturedRequest, index: number) => HttpResponse | Promise<HttpResponse>,
): { fetchImpl: FetchLike; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const captured: CapturedRequest = {
      url,
      headers: init.headers,
      body: JSON.parse(init.body) as Record<string, unknown>,
    };
    requests.push(captured);
    return handler(captured, requests.length - 1);
  };
  return { fetchImpl, requests };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  return { status, headers, text: typeof body === "string" ? body : JSON.stringify(body) };
}

function openAiOk(model: string, content: string, usage: Record<string, unknown> = {}): HttpResponse {
  return jsonResponse(200, {
    model,
    choices: [{ message: { role: "assistant", content } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 }, ...usage },
  });
}

function anthropicOk(model: string, text: string, usage: Record<string, unknown> = {}): HttpResponse {
  return jsonResponse(200, {
    model,
    content: [{ type: "text", text }],
    usage: { input_tokens: 100, output_tokens: 20, ...usage },
  });
}

function studentReq(): CompleteRequest {
  return { role: "student", system: "sys", messages: [{ role: "user", content: "hello" }], maxTokens: 256 };
}

function teacherReq(): CompleteRequest {
  return { role: "teacher", system: "sys", messages: [{ role: "user", content: "hello" }], maxTokens: 256 };
}

function configWith(overrides: Partial<LithifyConfig> = {}): LithifyConfig {
  return { ...structuredClone(DEFAULT_CONFIG), ...overrides };
}

let tmpDir: string;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-remote-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("nexus provider: student calls", () => {
  it("sends model auto and NEVER sends x-anthropic-api-key", async () => {
    const { fetchImpl, requests } = makeFetch(() =>
      openAiOk("deepseek-v4p1-flash-1214-ultrafast", "done"),
    );
    const provider = createNexusProvider(configWith(), CREDS, { fetchImpl });
    const res = await provider.complete(studentReq());

    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.url).toBe("https://api.fireworks.ai/inference/v1/chat/completions");
    expect(req.body["model"]).toBe("auto");
    expect(req.headers["Authorization"]).toBe(`Bearer ${FW_KEY}`);
    const headerNames = Object.keys(req.headers).map((h) => h.toLowerCase());
    expect(headerNames).not.toContain("x-anthropic-api-key");
    expect(JSON.stringify(req.headers).toLowerCase()).not.toContain("anthropic");
    expect(res.modelUsed).toBe("deepseek-v4p1-flash-1214-ultrafast");
  });

  it("labels the model from the response; a Claude or GPT response is counted as closed", async () => {
    const openFetch = makeFetch(() => openAiOk("deepseek-v4p1-flash-1214-ultrafast", "ok")).fetchImpl;
    const open = await createNexusProvider(configWith(), CREDS, { fetchImpl: openFetch }).complete(studentReq());
    expect(open.modelClass).toBe("open");

    const claudeFetch = makeFetch(() => openAiOk("claude-sonnet-5-5", "ok")).fetchImpl;
    const closed = await createNexusProvider(configWith(), CREDS, { fetchImpl: claudeFetch }).complete(studentReq());
    expect(closed.modelUsed).toBe("claude-sonnet-5-5");
    expect(closed.modelClass).toBe("closed");

    const gptFetch = makeFetch(() => openAiOk("gpt-4o-2024-08-06", "ok")).fetchImpl;
    const gpt = await createNexusProvider(configWith(), CREDS, { fetchImpl: gptFetch }).complete(studentReq());
    expect(gpt.modelClass).toBe("closed");

    expect(classifyModel("glm-5p3")).toBe("open");
    expect(classifyModel("kimi-k3p1-pro")).toBe("open");
    expect(classifyModel("claude-opus-5-5")).toBe("closed");
  });

  it("uses usage.cost when the response carries it and logs the source", async () => {
    const { fetchImpl } = makeFetch(() =>
      openAiOk("deepseek-v4p1-flash-1214-ultrafast", "ok", {
        cost: 0.00042,
        cost_details: { uncached_input: 0.0003, cache_read: 0, cache_write: 0, output: 0.00012 },
      }),
    );
    const lithifyDir = path.join(tmpDir, ".lithify");
    const provider = createNexusProvider(configWith(), CREDS, { fetchImpl, lithifyDir });
    const res = await provider.complete(studentReq());
    expect(res.costUsd).toBe(0.00042);
    expect(res.costSource).toBe("api");
    const calls = readCalls(lithifyDir);
    expect(calls[0]).toMatchObject({ costUsd: 0.00042, costSource: "api", modelClass: "open" });
  });

  it("computes cost from config prices when the response has no cost field", async () => {
    const { fetchImpl } = makeFetch(() =>
      openAiOk("deepseek-v4p1-flash-1214-ultrafast", "ok", {
        prompt_tokens: 1_000_000,
        completion_tokens: 1_000_000,
        prompt_tokens_details: { cached_tokens: 0 },
      }),
    );
    const provider = createNexusProvider(configWith(), CREDS, { fetchImpl });
    const res = await provider.complete(studentReq());
    // 0.375 input + 1.50 output per 1M.
    expect(res.costUsd).toBeCloseTo(1.875, 6);
    expect(res.costSource).toBe("config");
  });

  it("treats a model with no API cost and no config price as unpriced and warns once", async () => {
    const warnings: string[] = [];
    const { fetchImpl } = makeFetch(() => openAiOk("mystery-model-x", "ok"));
    const provider = createNexusProvider(configWith(), CREDS, {
      fetchImpl,
      onWarn: (m) => warnings.push(m),
    });
    const first = await provider.complete(studentReq());
    const second = await provider.complete(studentReq());
    expect(first.costUsd).toBeNull();
    expect(first.costSource).toBe("unpriced");
    expect(second.costUsd).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("unpriced model");
    expect(warnings[0]).toContain("mystery-model-x");
  });
});

describe("nexus provider: teacher calls", () => {
  it("tries Fireworks (pinned Claude + x-anthropic-api-key) first and succeeds there", async () => {
    const { fetchImpl, requests } = makeFetch(() => openAiOk("claude-sonnet-5-5", "recipe"));
    const provider = createNexusProvider(configWith(), CREDS, { fetchImpl });
    const res = await provider.complete(teacherReq());
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://api.fireworks.ai/inference/v1/chat/completions");
    expect(requests[0]!.body["model"]).toBe(DEFAULT_CONFIG.models.nexusTeacher);
    expect(requests[0]!.headers["x-anthropic-api-key"]).toBe(AN_KEY);
    expect(requests[0]!.headers["Authorization"]).toBe(`Bearer ${FW_KEY}`);
    expect(res.modelUsed).toBe("claude-sonnet-5-5");
    expect(res.modelClass).toBe("closed");
    expect(res.text).toBe("recipe");
  });

  it("falls back to Anthropic directly when the Fireworks attempt returns 400", async () => {
    const { fetchImpl, requests } = makeFetch((req) => {
      if (req.url.includes("fireworks.ai")) {
        return jsonResponse(400, { error: { type: "invalid_request_error", message: "no_credential" } });
      }
      return anthropicOk("claude-sonnet-5-5", "from anthropic", { cache_read_input_tokens: 40 });
    });
    const provider = createNexusProvider(configWith(), CREDS, { fetchImpl });
    const res = await provider.complete(teacherReq());

    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toContain("fireworks.ai");
    expect(requests[1]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(requests[1]!.headers["x-api-key"]).toBe(AN_KEY);
    expect(requests[1]!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(requests[1]!.body["model"]).toBe(DEFAULT_CONFIG.models.directTeacher);
    expect(requests[1]!.body["system"]).toBe("sys");
    expect(res.text).toBe("from anthropic");
    expect(res.cacheReadTokens).toBe(40);
    expect(res.costSource).toBe("config");
    // 100 fresh input @2 + 40 cache read @0.1 + 20 output @10, per 1M
    // = 0.0002 + 0.000004 + 0.0002.
    expect(res.costUsd).toBeCloseTo(0.000404, 6);
  });

  it("reports low Anthropic credit clearly and does NOT retry it", async () => {
    const { fetchImpl, requests } = makeFetch((req) => {
      if (req.url.includes("fireworks.ai")) {
        return jsonResponse(400, { error: { type: "invalid_request_error", message: "bad request" } });
      }
      return jsonResponse(400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.",
        },
      });
    });
    const sleeps: number[] = [];
    const provider = createNexusProvider(configWith(), CREDS, {
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(provider.complete(teacherReq())).rejects.toThrow(/credit balance is too low/i);
    // Exactly one Fireworks attempt + one Anthropic attempt: no retries, no sleeps.
    expect(requests).toHaveLength(2);
    expect(sleeps).toEqual([]);
  });

  it("direct teacher path reports low credit the same way", async () => {
    const { fetchImpl, requests } = makeFetch(() =>
      jsonResponse(400, {
        type: "error",
        error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." },
      }),
    );
    const provider = createDirectProvider(configWith(), CREDS, { fetchImpl });
    await expect(provider.complete(teacherReq())).rejects.toThrow(/credit balance is too low/i);
    expect(requests).toHaveLength(1);
  });
});

describe("retry policy", () => {
  it("retries 429 with Retry-After and succeeds", async () => {
    const { fetchImpl, requests } = makeFetch((_req, index) =>
      index === 0
        ? jsonResponse(429, { error: "rate limited" }, { "retry-after": "2" })
        : openAiOk("deepseek-v4p1-flash-1214-ultrafast", "ok"),
    );
    const sleeps: number[] = [];
    const warnings: string[] = [];
    const provider = createNexusProvider(configWith(), CREDS, {
      fetchImpl,
      onWarn: (m) => warnings.push(m),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const res = await provider.complete(studentReq());
    expect(requests).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
    expect(res.text).toBe("ok");
  });

  it("retries 5xx with capped exponential backoff", async () => {
    const { fetchImpl, requests } = makeFetch((_req, index) =>
      index < 2 ? jsonResponse(503, "unavailable") : openAiOk("deepseek-v4p1-flash-1214", "ok"),
    );
    const sleeps: number[] = [];
    const provider = createNexusProvider(
      configWith({ retry: { maxRetries: 3, backoffMs: 1000 } }),
      CREDS,
      {
        fetchImpl,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    await provider.complete(studentReq());
    expect(requests).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  it("caps Retry-After and gives up after maxRetries", async () => {
    const { fetchImpl, requests } = makeFetch(() =>
      jsonResponse(429, "slow down", { "retry-after": "3600" }),
    );
    const sleeps: number[] = [];
    const provider = createNexusProvider(
      configWith({ retry: { maxRetries: 2, backoffMs: 10 } }),
      CREDS,
      {
        fetchImpl,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    await expect(provider.complete(studentReq())).rejects.toBeInstanceOf(HttpError);
    expect(requests).toHaveLength(3); // 1 + 2 retries
    expect(sleeps).toEqual([30_000, 30_000]); // capped at 30s
  });

  it("does NOT retry other 4xx errors", async () => {
    const { fetchImpl, requests } = makeFetch(() => jsonResponse(400, { error: "bad request" }));
    const sleeps: number[] = [];
    const provider = createNexusProvider(configWith(), CREDS, {
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(provider.complete(studentReq())).rejects.toBeInstanceOf(HttpError);
    expect(requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("stops cleanly at the usage limit: no retries, no sleeps, UsageLimitError", async () => {
    for (const response of [
      jsonResponse(402, { error: "payment required" }),
      jsonResponse(429, { error: "included usage limit reached; turns are paused until the window resets" }),
    ]) {
      const { fetchImpl, requests } = makeFetch(() => response);
      const sleeps: number[] = [];
      const provider = createNexusProvider(configWith(), CREDS, {
        fetchImpl,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      await expect(provider.complete(studentReq())).rejects.toBeInstanceOf(UsageLimitError);
      expect(requests).toHaveLength(1);
      expect(sleeps).toEqual([]);
    }
  });
});

describe("cost ceiling and secret redaction", () => {
  it("stops before a call whose reserved estimate would exceed maxCostUsd", async () => {
    // Price "auto" so the pre-call estimate is known exactly.
    const config = configWith();
    config.pricing["auto"] = { inputPerMillion: 1, outputPerMillion: 1 };
    const estimate = estimateCallCostUsd(config, "auto", studentReq());
    // Room for exactly two calls' worth of actual cost (each settles at its estimate).
    config.maxCostUsd = estimate * 2.5;
    const { fetchImpl, requests } = makeFetch(() =>
      openAiOk("deepseek-v4p1-flash-1214-ultrafast", "ok", { cost: estimate }),
    );
    const provider = createNexusProvider(config, CREDS, { fetchImpl });
    await provider.complete(studentReq()); // spent 1x; observed output is tiny (20 tokens)
    await provider.complete(studentReq()); // spent 2x
    // After observing real usage the next reservation is much smaller, so the
    // cap (2.5x) still has room for one more small call; the 4th pushes spend
    // over the cap and is refused before it is sent.
    await provider.complete(studentReq()); // spent 3x > 2.5x cap
    await expect(provider.complete(studentReq())).rejects.toBeInstanceOf(CostLimitError);
    expect(requests).toHaveLength(3);
    expect(provider.tracker.spentUsd).toBeCloseTo(estimate * 3, 10);
  });

  it("refuses a call once actual spend has reached maxCostUsd, even if its estimate is tiny", async () => {
    const config = configWith();
    config.pricing["auto"] = { inputPerMillion: 1, outputPerMillion: 1 };
    const estimate = estimateCallCostUsd(config, "auto", studentReq());
    config.maxCostUsd = estimate * 1.5;
    const { fetchImpl, requests } = makeFetch(() =>
      // Actual cost is higher than the reservation estimate.
      openAiOk("deepseek-v4p1-flash-1214-ultrafast", "ok", { cost: estimate * 2 }),
    );
    const provider = createNexusProvider(config, CREDS, { fetchImpl });
    await provider.complete(studentReq()); // settles at 2x > 1.5x cap
    expect(provider.tracker.spentUsd).toBeCloseTo(estimate * 2, 10);
    await expect(provider.complete(studentReq())).rejects.toBeInstanceOf(CostLimitError);
    expect(requests).toHaveLength(1);
  });

  it("redacts keys from error messages: HTTP error bodies, network errors, and calls.jsonl", async () => {
    // 1. A 4xx body that echoes the key.
    const echo = makeFetch(() => jsonResponse(401, `invalid key ${FW_KEY} and ${AN_KEY}`)).fetchImpl;
    const provider = createNexusProvider(configWith(), CREDS, { fetchImpl: echo });
    const err = await provider.complete(studentReq()).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.message).not.toContain(FW_KEY);
    expect(err.message).not.toContain(AN_KEY);
    expect(err.message).toContain("[redacted]");

    // 2. A network error whose message embeds the key.
    const throwing: FetchLike = async () => {
      throw new Error(`connect failed with Authorization: Bearer ${FW_KEY}`);
    };
    const provider2 = createNexusProvider(configWith(), CREDS, { fetchImpl: throwing, sleep: async () => {} });
    const err2 = await provider2.complete(studentReq()).catch((e: unknown) => e as Error);
    expect(err2.message).not.toContain(FW_KEY);
    expect(err2.message).toContain("[redacted]");

    // 3. calls.jsonl never contains a key.
    const lithifyDir = path.join(tmpDir, ".lithify");
    const ok = makeFetch(() => openAiOk("deepseek-v4p1-flash-1214-ultrafast", "ok")).fetchImpl;
    await createNexusProvider(configWith(), CREDS, { fetchImpl: ok, lithifyDir }).complete(studentReq());
    const logText = fs.readFileSync(path.join(lithifyDir, "calls.jsonl"), "utf8");
    expect(logText).not.toContain(FW_KEY);
    expect(logText).not.toContain(AN_KEY);
  });
});

describe("direct provider", () => {
  it("student calls the pinned open model on the Fireworks Platform endpoint", async () => {
    const { fetchImpl, requests } = makeFetch(() => openAiOk("glm-latest", "ok"));
    const provider = createDirectProvider(configWith(), CREDS, { fetchImpl });
    const res = await provider.complete(studentReq());
    expect(requests[0]!.url).toBe("https://api.fireworks.ai/inference/v1/chat/completions");
    expect(requests[0]!.body["model"]).toBe(DEFAULT_CONFIG.models.directStudent);
    expect(res.modelUsed).toBe("glm-latest");
  });

  it("teacher calls Anthropic directly with the teacher model", async () => {
    const { fetchImpl, requests } = makeFetch(() => anthropicOk("claude-sonnet-5-5", "direct recipe"));
    const provider = createDirectProvider(configWith(), CREDS, { fetchImpl });
    const res = await provider.complete(teacherReq());
    expect(requests[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(requests[0]!.body["model"]).toBe(DEFAULT_CONFIG.models.directTeacher);
    expect(requests[0]!.headers["x-api-key"]).toBe(AN_KEY);
    expect(res.text).toBe("direct recipe");
  });
});
