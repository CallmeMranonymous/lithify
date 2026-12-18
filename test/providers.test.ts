import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { computeCost, estimateTokens } from "../src/providers/cost.ts";
import { appendCall, readCalls } from "../src/providers/call-log.ts";
import { createMockProvider } from "../src/providers/mock.ts";
import { getProvider } from "../src/providers/index.ts";
import type { CompleteRequest } from "../src/providers/types.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-providers-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function teacherRequest(): CompleteRequest {
  return {
    role: "teacher",
    system: "You write TypeScript recipes.",
    messages: [{ role: "user", content: "Migrate this file." }],
    maxTokens: 2048,
  };
}

function studentRequest(): CompleteRequest {
  return {
    role: "student",
    system: "Apply the recipe.",
    messages: [{ role: "user", content: "Here is the source." }],
    maxTokens: 4096,
  };
}

describe("mock provider", () => {
  it("is deterministic: the same request gives the same response", async () => {
    const provider = createMockProvider(DEFAULT_CONFIG);
    const first = await provider.complete(teacherRequest());
    const second = await provider.complete(teacherRequest());
    expect(second.text).toBe(first.text);
    expect(second.modelUsed).toBe(first.modelUsed);
    // A different request must differ.
    const other = await provider.complete(studentRequest());
    expect(other.text).not.toBe(first.text);
  });

  it("uses the teacher/student models from config", async () => {
    const provider = createMockProvider(DEFAULT_CONFIG);
    const teacher = await provider.complete(teacherRequest());
    const student = await provider.complete(studentRequest());
    expect(teacher.modelUsed).toBe(DEFAULT_CONFIG.models.mockTeacher);
    expect(student.modelUsed).toBe(DEFAULT_CONFIG.models.mockStudent);
  });

  it("counts tokens from the actual request and response", async () => {
    const provider = createMockProvider(DEFAULT_CONFIG);
    const res = await provider.complete(teacherRequest());
    const expectedInput =
      estimateTokens(teacherRequest().system) +
      estimateTokens(teacherRequest().messages[0]!.content);
    expect(res.inputTokens).toBe(expectedInput);
    expect(res.outputTokens).toBe(estimateTokens(res.text));
  });

  it("computes cost from config prices", async () => {
    const provider = createMockProvider(DEFAULT_CONFIG);
    const res = await provider.complete(teacherRequest());
    const price = DEFAULT_CONFIG.pricing[DEFAULT_CONFIG.models.mockTeacher];
    const expected = computeCost(price, res.inputTokens, res.outputTokens);
    expect(res.costUsd).toBe(expected);
    expect(res.costUsd).not.toBeNull();
  });

  it("reports null cost for an unpriced model", async () => {
    const config = structuredClone(DEFAULT_CONFIG);
    delete config.pricing[config.models.mockStudent];
    const provider = createMockProvider(config);
    const res = await provider.complete(studentRequest());
    expect(res.costUsd).toBeNull();
  });

  it("logs calls to .lithify/calls.jsonl when a directory is given", async () => {
    const lithifyDir = path.join(tmpDir, ".lithify");
    const provider = createMockProvider(DEFAULT_CONFIG, { lithifyDir });
    await provider.complete(teacherRequest());
    await provider.complete(studentRequest());

    const calls = readCalls(lithifyDir);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      role: "teacher",
      model: DEFAULT_CONFIG.models.mockTeacher,
    });
    expect(calls[1]).toMatchObject({
      role: "student",
      model: DEFAULT_CONFIG.models.mockStudent,
    });
    for (const call of calls) {
      expect(typeof call.inputTokens).toBe("number");
      expect(typeof call.latencyMs).toBe("number");
      expect(call.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });
});

describe("getProvider", () => {
  it("builds the mock provider", () => {
    const provider = getProvider({ ...DEFAULT_CONFIG, provider: "mock" });
    expect(provider.name).toBe("mock");
  });

  it("fails early and clearly for providers from milestone 4", () => {
    expect(() => getProvider({ ...DEFAULT_CONFIG, provider: "nexus" })).toThrow(
      /milestone 4/,
    );
    expect(() => getProvider({ ...DEFAULT_CONFIG, provider: "direct" })).toThrow(
      /milestone 4/,
    );
  });
});

describe("cost math", () => {
  it("computes cost from per-million prices", () => {
    const cost = computeCost(
      { inputPerMillion: 3, outputPerMillion: 15 },
      1_000_000,
      1_000_000,
    );
    expect(cost).toBe(18);
  });

  it("scales with token counts", () => {
    // 100k input at $3/M = 0.3; 50k output at $15/M = 0.75.
    const cost = computeCost(
      { inputPerMillion: 3, outputPerMillion: 15 },
      100_000,
      50_000,
    );
    expect(cost).toBe(1.05);
  });
});

describe("appendCall / readCalls", () => {
  it("round-trips entries including an optional file field", () => {
    const lithifyDir = path.join(tmpDir, ".lithify");
    appendCall(lithifyDir, {
      timestamp: "2026-12-18T12:00:00.000Z",
      role: "student",
      model: "glm-latest",
      inputTokens: 10,
      outputTokens: 20,
      costUsd: 0.001,
      latencyMs: 42,
      file: "src/lib/format.js",
    });
    appendCall(lithifyDir, {
      timestamp: "2026-12-18T12:00:01.000Z",
      role: "teacher",
      model: "claude-sonnet-5-5",
      inputTokens: 30,
      outputTokens: 40,
      costUsd: null,
      latencyMs: 900,
    });
    const calls = readCalls(lithifyDir);
    expect(calls.map((c) => c.file)).toEqual(["src/lib/format.js", undefined]);
  });
});
