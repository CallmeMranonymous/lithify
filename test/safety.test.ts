import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyEdits, parseEdits } from "../src/apply/edits.ts";
import { checkIntegrity } from "../src/apply/integrity.ts";
import { compareRuntime } from "../src/check/runtimeEquivalence.ts";
import { main } from "../src/cli.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { LithifyConfig } from "../src/config.ts";
import { readCalls } from "../src/providers/call-log.ts";
import { createDirectProvider } from "../src/providers/direct.ts";
import { CostLimitError, TruncatedResponseError } from "../src/providers/http.ts";
import type { FetchLike, HttpResponse } from "../src/providers/http.ts";
import { createMockProvider } from "../src/providers/mock.ts";
import { createNexusProvider } from "../src/providers/nexus.ts";
import { resolveCost } from "../src/providers/remote.ts";
import { createApiTeacherChannel, scaledMaxTokens } from "../src/providers/teacher.ts";
import { estimateCallCostUsd } from "../src/providers/tracker.ts";
import type { CompleteRequest } from "../src/providers/types.ts";
import { repairUserPrompt } from "../src/prompts/repair.ts";
import { RecipeStepFailure, runRecipeStep } from "../src/recipe/recipe.ts";

const FIXTURE = path.resolve("fixtures/demo-js");
const FW_KEY = "fw_test_SECRET_key_123456";
const AN_KEY = "sk-ant-SECRET-key-abcdef";
const CREDS = { fireworksApiKey: FW_KEY, anthropicApiKey: AN_KEY };

let tmpDir: string;
let stdout: string;
let stderr: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-safety-"));
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---- Fixtures -------------------------------------------------------------

function copyFixture(): string {
  const repo = path.join(tmpDir, "demo-js");
  fs.cpSync(FIXTURE, repo, { recursive: true });
  return repo;
}

/** Fixture trimmed so the covering set is exactly format.js + storage.js. */
function miniRepo(): string {
  const repo = copyFixture();
  for (const dir of ["api", "components", "hooks", "legacy", "pages"]) {
    fs.rmSync(path.join(repo, "src", dir), { recursive: true, force: true });
  }
  for (const file of ["cycle-a.js", "cycle-b.js", "events.js"]) fs.rmSync(path.join(repo, "src", "lib", file));
  fs.rmSync(path.join(repo, "src", "index.js"));
  return repo;
}

const read = (repo: string, rel: string): string => fs.readFileSync(path.join(repo, ...rel.split("/")), "utf8");
const exists = (repo: string, rel: string): boolean => fs.existsSync(path.join(repo, ...rel.split("/")));

const MATH_BUGGY = `export function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function sum(numbers) {
  let total = 0;
  for (const n of numbers) total += n;
  return total;
}

export function average(numbers) {
  if (numbers.length === 0) return 0;
  return sum(numbers) / numbers.length;
}
`;

const MATH_TS = MATH_BUGGY.replace("clamp(value, min, max) {", "clamp(value: number, min: number, max: number): number {")
  .replace("sum(numbers) {", "sum(numbers: number[]): number {")
  .replace("average(numbers) {", "average(numbers: number[]): number {");

const MATH_REPAIR_EDITS = [
  '<lithify-edit path="src/lib/math.ts">',
  "<<<<<<< SEARCH",
  "export function clamp(value, min, max) {",
  "=======",
  "export function clamp(value: number, min: number, max: number): number {",
  ">>>>>>> REPLACE",
  "<<<<<<< SEARCH",
  "export function sum(numbers) {",
  "=======",
  "export function sum(numbers: number[]): number {",
  ">>>>>>> REPLACE",
  "<<<<<<< SEARCH",
  "export function average(numbers) {",
  "=======",
  "export function average(numbers: number[]): number {",
  ">>>>>>> REPLACE",
  "</lithify-edit>",
].join("\n");

const FORMAT_TS = `const CURRENCY_SYMBOLS: Record<string, string> = {
  usd: "$",
  eur: "€",
};

export function formatCurrency(amount: number, currency: string): string {
  const symbol = CURRENCY_SYMBOLS[currency] ?? currency.toUpperCase();
  return \`\${symbol}\${amount.toFixed(2)}\`;
}

export function formatDate(date: string | Date): string {
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toISOString().slice(0, 10);
}

export function parseConfig(raw: string): unknown {
  return JSON.parse(raw);
}
`;

const STORAGE_TS = `import { parseConfig } from "./format.js";

const cache: Record<string, unknown> = {};

export function store(key: string, value: unknown): void {
  cache[key] = value;
}

export function load(key: string): unknown {
  return cache[key];
}

export function loadNamespace(namespace: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cache)) {
    if (key.startsWith(\`\${namespace}:\`)) {
      const shortKey = key.slice(namespace.length + 1);
      out[shortKey] = value;
    }
  }
  return out;
}

export function hydrate(rawJson: string): void {
  const parsed = parseConfig(rawJson) as Record<string, unknown>;
  for (const [key, value] of Object.entries(parsed)) {
    store(key, value);
  }
}
`;

const RECIPE_TEXT = "# Recipe\n\n1. Type every parameter.\n";

const fileBlock = (p: string, content: string): string =>
  `<lithify-file path="${p}">\n${content.trimEnd()}\n</lithify-file>`;

function hundredExports(typed: boolean, count = 100): string {
  const lines: string[] = [];
  for (let i = 1; i <= count; i++) {
    const n = String(i).padStart(3, "0");
    lines.push(typed ? `export function fn${n}(a: number): number {` : `export function fn${n}(a) {`);
    lines.push(`  return a + ${i};`);
    lines.push("}");
  }
  return lines.join("\n") + "\n";
}

function config(overrides: Partial<LithifyConfig> = {}): LithifyConfig {
  return { ...structuredClone(DEFAULT_CONFIG), ...overrides };
}

/** API teacher over the mock provider with a scripted responder. */
function scriptedTeacher(
  respond: (req: CompleteRequest) => string | undefined,
  captured: CompleteRequest[] = [],
  lithifyDir?: string,
) {
  return createApiTeacherChannel(
    createMockProvider(DEFAULT_CONFIG, {
      ...(lithifyDir !== undefined ? { lithifyDir } : {}),
      respond: (req) => {
        captured.push(req);
        return respond(req);
      },
    }),
  );
}

const isCovering = (req: CompleteRequest) => req.messages[0]!.content.includes("Migrate ALL of the following");
const isRepair = (req: CompleteRequest) => req.system.includes("repairing failed TypeScript migrations");
const isRecipe = (req: CompleteRequest) => req.messages[0]!.content.includes("Write recipe.md");

// HTTP fakes for provider tests.
function makeFetch(handler: (index: number) => HttpResponse | Promise<HttpResponse>) {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
    return handler(requests.length - 1);
  };
  return { fetchImpl, requests };
}
const json = (status: number, body: unknown): HttpResponse => ({ status, headers: {}, text: JSON.stringify(body) });
const openAi = (model: string, content: string, extra: Record<string, unknown> = {}, usage: Record<string, unknown> = {}) =>
  json(200, {
    model,
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop", ...extra }],
    usage: { prompt_tokens: 1000, completion_tokens: 200, ...usage },
  });
const studentReq = (files?: string[]): CompleteRequest => ({
  role: "student",
  system: "sys",
  messages: [{ role: "user", content: "hello" }],
  maxTokens: 256,
  ...(files !== undefined ? { files } : {}),
});

function readRunState(repo: string): Record<string, unknown> {
  return JSON.parse(read(repo, ".lithify/run-state.json")) as Record<string, unknown>;
}

function writeHandoffResponse(repo: string, body: string): void {
  const { pending } = readRunState(repo) as { pending: { requestId: string; inputHash: string; responseFile: string } };
  fs.writeFileSync(
    path.join(repo, ...pending.responseFile.split("/")),
    [
      "<!-- lithify-teacher-response",
      `id: ${pending.requestId}`,
      `inputHash: ${pending.inputHash}`,
      "model: claude-sonnet-5-5",
      "-->",
      body,
      "",
    ].join("\n"),
  );
}

// ==== 1. Integrity: dropped exports/declarations fail ========================

describe("1. integrity: a reply that drops exports or declarations is never accepted", () => {
  it("checkIntegrity names every missing export and declaration (97 of 100 dropped)", () => {
    const result = checkIntegrity("big.js", hundredExports(false), "big.ts", hundredExports(true, 3));
    expect(result.ok).toBe(false);
    expect(result.missingExports).toHaveLength(97);
    expect(result.missingDeclarations).toHaveLength(97);
    expect(result.missingExports[0]).toBe("fn004");
    expect(result.missingExports).toContain("fn100");
  });

  it("allows removing PropTypes code, and CommonJS exports re-expressed as ESM", () => {
    const button = read(FIXTURE, "src/components/Button.jsx");
    const buttonTs = `import React from "react";

type Props = { label: string; onClick?: () => void; disabled?: boolean; variant?: "primary" | "secondary" };

export function Button({ label, onClick, disabled = false, variant = "primary" }: Props) {
  const className = \`btn btn-\${variant}\`;
  return (
    <button type="button" className={className} onClick={onClick} disabled={disabled}>
      {label}
    </button>
  );
}
`;
    expect(checkIntegrity("Button.jsx", button, "Button.tsx", buttonTs).ok).toBe(true);

    // A whole PropTypes shape declaration may go too.
    const withShape = `import PropTypes from "prop-types";\nexport const userShape = PropTypes.shape({ name: PropTypes.string });\nexport function f() { return 1; }\n`;
    expect(checkIntegrity("a.js", withShape, "a.ts", "export function f(): number { return 1; }\n").ok).toBe(true);

    // CommonJS module.exports = { … } → ESM named exports.
    const logger = read(FIXTURE, "src/legacy/logger.cjs");
    const loggerTs = `import { format } from "node:util";
class Logger { constructor(public namespace: string) {} }
function createLogger(namespace: string): Logger { return new Logger(namespace); }
export { Logger, createLogger };
void format;
`;
    expect(checkIntegrity("logger.cjs", logger, "logger.cts", loggerTs).ok).toBe(true);
  });

  it("a renamed declaration is reported as missing", () => {
    const result = checkIntegrity("a.js", "export function sum(a, b) { return a + b; }\n", "a.ts", "export function add(a: number, b: number): number { return a + b; }\n");
    expect(result).toEqual({ ok: false, missingExports: ["sum"], missingDeclarations: ["sum"] });
  });

  it("recipe step: the file fails, the repair request names what is missing, and repairs exhausted roll back", async () => {
    const repo = copyFixture();
    fs.writeFileSync(path.join(repo, "src/lib/big.js"), hundredExports(false));
    const captured: CompleteRequest[] = [];
    const teacher = scriptedTeacher((req) => {
      if (isCovering(req)) return fileBlock("src/lib/big.ts", hundredExports(true, 3)); // 97 dropped
      if (isRepair(req)) return "no edits"; // never fixes it
      return RECIPE_TEXT;
    }, captured);

    const err = await runRecipeStep(repo, {
      teacher,
      coveringSet: ["src/lib/big.js"],
      config: config({ maxRepairAttempts: 1 }),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecipeStepFailure);
    expect((err as Error).message).toContain("Missing compared with the original");

    const repair = captured.find(isRepair)!;
    const prompt = repair.messages[0]!.content;
    expect(prompt).toContain("Missing compared with the original file");
    expect(prompt).toContain("fn004, fn005");
    expect(prompt).toContain('<original-declaration name="fn050">');
    expect(prompt).toContain("export function fn050(a) {");

    // Never accepted: the original is back, the generated file is gone.
    expect(read(repo, "src/lib/big.js")).toBe(hundredExports(false));
    expect(exists(repo, "src/lib/big.ts")).toBe(false);
  });
});

// ==== 2. Search/replace edits =================================================

describe("2. repairs are search/replace edits that match exactly once, shown without line numbers", () => {
  it("applyEdits: exactly-once matches apply; 0 or 2+ matches write nothing (all-or-nothing)", () => {
    const current = new Map([
      ["a.ts", "const x = 1;\nconst y = 1;\n"],
      ["b.ts", "export const b = 2;\n"],
    ]);
    const ok = applyEdits(current, [{ path: "a.ts", search: "const x = 1;", replace: "const x: number = 1;" }]);
    expect(ok.ok && ok.contents.get("a.ts")).toBe("const x: number = 1;\nconst y = 1;\n");

    const twice = applyEdits(current, [{ path: "a.ts", search: "= 1;", replace: "= 2;" }]);
    expect(twice).toEqual({
      ok: false,
      errors: [{ path: "a.ts", index: 1, message: "edit 1 SEARCH text matched 2 times in a.ts (must match exactly once)" }],
    });

    // One good edit in b.ts plus one failing edit in a.ts: nothing for anyone.
    const mixed = applyEdits(current, [
      { path: "b.ts", search: "export const b = 2;", replace: "export const b: number = 2;" },
      { path: "a.ts", search: "not there", replace: "x" },
    ]);
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) expect(mixed.errors[0]!.message).toContain("matched 0 times");

    // CRLF files accept LF edits.
    const crlf = applyEdits(new Map([["c.ts", "line1\r\nline2\r\n"]]), [{ path: "c.ts", search: "line1\nline2", replace: "a\nb" }]);
    expect(crlf.ok && crlf.contents.get("c.ts")).toBe("a\r\nb\r\n");
  });

  it("parseEdits reads <lithify-edit> blocks with several SEARCH/REPLACE pairs", () => {
    const edits = parseEdits(MATH_REPAIR_EDITS);
    expect(edits).toHaveLength(3);
    expect(edits[0]).toEqual({
      path: "src/lib/math.ts",
      search: "export function clamp(value, min, max) {",
      replace: "export function clamp(value: number, min: number, max: number): number {",
    });
  });

  it("repair prompts show large files in verbatim regions (no line-number prefixes) and ask for edits", () => {
    const source = hundredExports(false); // 300 lines
    const prompt = repairUserPrompt([
      {
        path: "src/lib/big.ts",
        source,
        diagnostics: [{ file: "src/lib/big.ts", line: 150, column: 1, code: 7006, message: "implicit any" }],
        escapeHatches: [],
      },
    ]);
    expect(prompt).toContain('<failing-code file="src/lib/big.ts" lines="142-158">');
    // Lines appear exactly as in the file — copyable as SEARCH text.
    const lines = source.split("\n");
    expect(prompt).toContain(lines.slice(141, 158).join("\n"));
    expect(prompt).not.toMatch(/^\s*\d+ \| /m);
    expect(prompt).toContain("Reply ONLY with search/replace edits");
    expect(prompt).toContain("<<<<<<< SEARCH");
    expect(prompt).not.toMatch(/full corrected content/i);
  });

  it("recipe step: a non-matching edit writes nothing; the next round sees the error and fixes it", async () => {
    const repo = copyFixture();
    const captured: CompleteRequest[] = [];
    let repairs = 0;
    const teacher = scriptedTeacher((req) => {
      if (isCovering(req)) return fileBlock("src/lib/math.ts", MATH_BUGGY);
      if (isRepair(req)) {
        repairs += 1;
        if (repairs === 1) {
          return '<lithify-edit path="src/lib/math.ts">\n<<<<<<< SEARCH\nfunction nowhere() {\n=======\nx\n>>>>>>> REPLACE\n</lithify-edit>';
        }
        // Works only if round 2 wrote nothing (the untyped signatures remain).
        return MATH_REPAIR_EDITS;
      }
      return RECIPE_TEXT;
    }, captured);

    const result = await runRecipeStep(repo, { teacher, coveringSet: ["src/lib/math.js"] });
    expect(result.files[0]).toMatchObject({ to: "src/lib/math.ts", passed: true, attempts: 3 });
    expect(read(repo, "src/lib/math.ts")).toBe(MATH_TS);
    const secondRepair = captured.filter(isRepair)[1]!;
    expect(secondRepair.messages[0]!.content).toContain("edit 1 SEARCH text matched 0 times");
    expect(secondRepair.messages[0]!.content).toContain("no edits were written");
  });
});

// ==== 3. Drift: outside changes stop everything =============================

describe("3. drift: a source changed after the request was written is never overwritten", () => {
  it("handoff: an edited original stops resume, and nothing at all is changed", async () => {
    const repo = miniRepo();
    expect(await main(["recipe", repo, "--teacher", "handoff"])).toBe(60);

    // The person (or anyone) edits an original JS file while the request is out.
    const edited = read(repo, "src/lib/format.js") + "\n// local edit\n";
    fs.writeFileSync(path.join(repo, "src/lib/format.js"), edited);
    writeHandoffResponse(repo, [fileBlock("src/lib/format.ts", FORMAT_TS), fileBlock("src/lib/storage.ts", STORAGE_TS)].join("\n"));

    expect(await main(["resume", repo])).toBe(1);
    expect(stderr).toContain("src/lib/format.js changed since its original was saved");
    expect(stderr).toContain("Nothing was changed");
    // Nothing written or deleted — not even for the unaffected file.
    expect(read(repo, "src/lib/format.js")).toBe(edited);
    expect(exists(repo, "src/lib/format.ts")).toBe(false);
    expect(exists(repo, "src/lib/storage.js")).toBe(true);
    expect(exists(repo, "src/lib/storage.ts")).toBe(false);
    // The run is still resumable (state kept, not rolled back).
    expect(exists(repo, ".lithify/run-state.json")).toBe(true);
  });

  it("handoff: a migrated file edited after Lithify wrote it stops the repair round", async () => {
    const repo = miniRepo();
    expect(await main(["recipe", repo, "--teacher", "handoff"])).toBe(60);
    const broken = STORAGE_TS.replace("export function store(key: string, value: unknown): void {", "export function store(key, value) {");
    writeHandoffResponse(repo, [fileBlock("src/lib/format.ts", FORMAT_TS), fileBlock("src/lib/storage.ts", broken)].join("\n"));
    expect(await main(["resume", repo])).toBe(60); // repair requested

    const handEdited = broken + "\n// hand edit\n";
    fs.writeFileSync(path.join(repo, "src/lib/storage.ts"), handEdited);
    writeHandoffResponse(
      repo,
      '<lithify-edit path="src/lib/storage.ts">\n<<<<<<< SEARCH\nexport function store(key, value) {\n=======\nexport function store(key: string, value: unknown): void {\n>>>>>>> REPLACE\n</lithify-edit>',
    );
    expect(await main(["resume", repo])).toBe(1);
    expect(stderr).toContain("src/lib/storage.ts was edited after Lithify wrote it");
    expect(read(repo, "src/lib/storage.ts")).toBe(handEdited);
  });

  it("a pre-existing target file is never clobbered", async () => {
    const repo = copyFixture();
    fs.writeFileSync(path.join(repo, "src/lib/math.ts"), "// someone's own file\n");
    const teacher = scriptedTeacher((req) => (isCovering(req) ? fileBlock("src/lib/math.ts", MATH_TS) : RECIPE_TEXT));
    await expect(runRecipeStep(repo, { teacher, coveringSet: ["src/lib/math.js"] })).rejects.toThrow(
      /src\/lib\/math\.ts already exists and was not written by Lithify/,
    );
    expect(read(repo, "src/lib/math.ts")).toBe("// someone's own file\n");
    expect(exists(repo, "src/lib/math.js")).toBe(true);
  });
});

// ==== 4. Behaviour check =====================================================

describe("4. behaviour check: types stripped and compared with the original", () => {
  it("records 'runtime identical' when only types were added", () => {
    expect(compareRuntime("format.js", read(FIXTURE, "src/lib/format.js"), "format.ts", FORMAT_TS)).toEqual({
      from: "format.js",
      to: "format.ts",
      status: "runtime identical",
      allowedChanges: [],
      diff: [],
    });
    // Parentheses left behind by a removed `as` do not count as a change.
    expect(compareRuntime("a.js", "export const a = b.c;\n", "a.ts", "export const a = (b.c as string);\n").status).toBe(
      "runtime identical",
    );
  });

  it("records 'runtime changed' with a per-line diff when logic changed", () => {
    const check = compareRuntime("math.js", MATH_BUGGY, "math.ts", MATH_TS.replace("return value;", "return value + 1;"));
    expect(check.status).toBe("runtime changed");
    expect(check.diff).toEqual(["- return value;", "+ return value + 1;"].map((l) => l.replace("- ", "-     ").replace("+ ", "+     ")));
  });

  it("recipe step records it per file in the result and .lithify/runtime-check.json", async () => {
    const repo = copyFixture();
    const teacher = scriptedTeacher((req) => {
      if (isCovering(req)) {
        return [fileBlock("src/lib/format.ts", FORMAT_TS), fileBlock("src/lib/storage.ts", STORAGE_TS)].join("\n");
      }
      return RECIPE_TEXT;
    });
    const result = await runRecipeStep(repo, { teacher, coveringSet: ["src/lib/format.js", "src/lib/storage.js"] });
    const byFile = Object.fromEntries(result.files.map((f) => [f.from, f.runtime?.status]));
    expect(byFile).toEqual({
      "src/lib/format.js": "runtime identical",
      "src/lib/storage.js": "runtime identical",
    });
    const recorded = JSON.parse(read(repo, ".lithify/runtime-check.json")) as Record<string, { status: string; diff: string[] }>;
    expect(recorded["src/lib/storage.js"]!.status).toBe("runtime identical");
    expect(result.files.every((f) => f.passed)).toBe(true);
    // "runtime changed" no longer passes — see test/milestone5.test.ts (A).
  });
});

// ==== 5. Escape hatches in repair requests ===================================

describe("5. repair requests list escape hatches (kind, line, text)", () => {
  it("a file whose only failure is an escape hatch gets them listed", async () => {
    const repo = copyFixture();
    const withHatch = MATH_TS.replace("  return value;\n}", "  return value as any;\n}");
    const captured: CompleteRequest[] = [];
    const teacher = scriptedTeacher((req) => {
      if (isCovering(req)) return fileBlock("src/lib/math.ts", withHatch);
      if (isRepair(req)) {
        return '<lithify-edit path="src/lib/math.ts">\n<<<<<<< SEARCH\n  return value as any;\n=======\n  return value;\n>>>>>>> REPLACE\n</lithify-edit>';
      }
      return RECIPE_TEXT;
    }, captured);
    const result = await runRecipeStep(repo, { teacher, coveringSet: ["src/lib/math.js"] });
    expect(result.files[0]!.attempts).toBe(2);

    const prompt = captured.find(isRepair)!.messages[0]!.content;
    expect(prompt).not.toContain("Diagnostics:"); // no compiler errors at all
    expect(prompt).toContain("Escape hatches (each one fails the file; remove them):");
    expect(prompt).toContain("- line 4 as-any: `value as any`");
  });
});

// ==== 6. Rollback and clean restart ==========================================

describe("6. failures restore originals, remove generated files, and allow a clean restart", () => {
  it("a step that throws after files were written restores everything", async () => {
    const repo = copyFixture();
    const teacher = scriptedTeacher((req) => {
      if (isCovering(req)) return fileBlock("src/lib/math.ts", MATH_TS);
      if (isRecipe(req)) throw new Error("teacher went away");
      return undefined;
    });
    const err = await runRecipeStep(repo, { teacher, coveringSet: ["src/lib/math.js"] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecipeStepFailure);
    expect((err as RecipeStepFailure).rollback).toEqual({ restored: ["src/lib/math.js"], removed: ["src/lib/math.ts"], skipped: [] });
    expect(read(repo, "src/lib/math.js")).toBe(read(FIXTURE, "src/lib/math.js"));
    expect(exists(repo, "src/lib/math.ts")).toBe(false);
  });

  it("handoff: waiting is not a failure; exhausted repairs roll back; a clean restart works", async () => {
    const repo = miniRepo();
    fs.writeFileSync(path.join(repo, "lithify.config.json"), JSON.stringify({ maxRepairAttempts: 0 }));
    expect(await main(["recipe", repo, "--teacher", "handoff"])).toBe(60);

    // Waiting: nothing restored or removed while the request is out.
    expect(exists(repo, "src/lib/format.js")).toBe(true);

    // Both covering files broken: once repairs run out none passed, so the
    // whole step fails and rolls back.
    const broken = STORAGE_TS.replace("export function store(key: string, value: unknown): void {", "export function store(key, value) {");
    const brokenFormat = FORMAT_TS.replace("export function parseConfig(raw: string): unknown {", "export function parseConfig(raw) {");
    writeHandoffResponse(repo, [fileBlock("src/lib/format.ts", brokenFormat), fileBlock("src/lib/storage.ts", broken)].join("\n"));
    expect(await main(["resume", repo])).toBe(1);
    expect(stderr).toContain("Rolled back: restored 2 original file(s), removed 2 generated file(s)");
    expect(stderr).toContain("You can rerun the step from a clean state");

    expect(exists(repo, "src/lib/format.js")).toBe(true);
    expect(exists(repo, "src/lib/storage.js")).toBe(true);
    expect(exists(repo, "src/lib/format.ts")).toBe(false);
    expect(exists(repo, "src/lib/storage.ts")).toBe(false);
    expect(exists(repo, ".lithify/run-state.json")).toBe(false);
    expect(exists(repo, ".lithify/teacher")).toBe(false); // archived
    expect(fs.readdirSync(path.join(repo, ".lithify")).some((e) => e.startsWith("teacher.failed-"))).toBe(true);

    // Clean restart: a fresh request-001, not a replay of the failed response.
    stdout = "";
    expect(await main(["recipe", repo, "--teacher", "handoff"])).toBe(60);
    expect(exists(repo, ".lithify/teacher/request-001.md")).toBe(true);
    expect(exists(repo, ".lithify/teacher/response-001.md")).toBe(false);
  });
});

// ==== 7. Truncated replies and scaled maxTokens ==============================

describe("7. replies cut off at max tokens are never written; maxTokens scales with input", () => {
  it("nexus: finish_reason 'length' is refused (and still counted)", async () => {
    const { fetchImpl } = makeFetch(() => openAi("deepseek-v4p1-flash-1214-ultrafast", "export function half(", { finish_reason: "length" }));
    const provider = createNexusProvider(config(), CREDS, { fetchImpl });
    await expect(provider.complete(studentReq())).rejects.toBeInstanceOf(TruncatedResponseError);
    expect(provider.tracker.spentUsd).toBeGreaterThan(0);
    expect(provider.tracker.reservedUsd).toBe(0);
  });

  it("direct: Anthropic stop_reason 'max_tokens' is refused", async () => {
    const { fetchImpl } = makeFetch(() =>
      json(200, {
        model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "partial" }],
        stop_reason: "max_tokens",
        usage: { input_tokens: 10, output_tokens: 256 },
      }),
    );
    const provider = createDirectProvider(config(), CREDS, { fetchImpl });
    await expect(
      provider.complete({ role: "teacher", system: "s", messages: [{ role: "user", content: "u" }], maxTokens: 256 }),
    ).rejects.toBeInstanceOf(TruncatedResponseError);
  });

  it("recipe step: a truncated teacher reply writes nothing and rolls back", async () => {
    const repo = copyFixture();
    const { fetchImpl } = makeFetch(() => openAi("claude-sonnet-5-5", fileBlock("src/lib/math.ts", MATH_TS), { finish_reason: "length" }));
    const teacher = createApiTeacherChannel(createNexusProvider(config(), CREDS, { fetchImpl }));
    await expect(runRecipeStep(repo, { teacher, coveringSet: ["src/lib/math.js"] })).rejects.toThrow(/cut off/);
    expect(exists(repo, "src/lib/math.ts")).toBe(false);
    expect(read(repo, "src/lib/math.js")).toBe(read(FIXTURE, "src/lib/math.js"));
  });

  it("scaledMaxTokens grows with the input and leaves room for reasoning", () => {
    const small = scaledMaxTokens("x".repeat(400)); // ~100 tokens
    const large = scaledMaxTokens("x".repeat(80_000)); // ~20k tokens
    expect(small).toBe(Math.ceil(100 * 1.5) + 8192);
    expect(large).toBe(Math.ceil(20_000 * 1.5) + 8192);
    expect(scaledMaxTokens("x".repeat(1_000_000))).toBe(64_000);
  });

  it("recipe step: teacher requests use the scaled maxTokens", async () => {
    const repo = copyFixture();
    const captured: CompleteRequest[] = [];
    const teacher = scriptedTeacher((req) => (isCovering(req) ? fileBlock("src/lib/math.ts", MATH_TS) : RECIPE_TEXT), captured);
    await runRecipeStep(repo, { teacher, coveringSet: ["src/lib/math.js"] });
    for (const req of captured) {
      expect(req.maxTokens).toBe(scaledMaxTokens(req.system + req.messages[0]!.content));
    }
  });
});

// ==== 8. maxCostUsd with parallel calls ======================================

describe("8. maxCostUsd holds with parallel calls (reserve, then settle)", () => {
  function pricedConfig(): { cfg: LithifyConfig; estimate: number } {
    const cfg = config();
    cfg.pricing["auto"] = { inputPerMillion: 1, outputPerMillion: 1 };
    const estimate = estimateCallCostUsd(cfg, "auto", studentReq());
    cfg.maxCostUsd = estimate * 2.5;
    return { cfg, estimate };
  }

  it("of 5 parallel calls only the 2 that fit are sent", async () => {
    const { cfg, estimate } = pricedConfig();
    const { fetchImpl, requests } = makeFetch(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return openAi("deepseek-v4p1-flash-1214-ultrafast", "ok", {}, { cost: estimate });
    });
    const provider = createNexusProvider(cfg, CREDS, { fetchImpl });
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => provider.complete(studentReq())));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(3);
    for (const r of rejected) expect(r.reason).toBeInstanceOf(CostLimitError);
    expect(requests).toHaveLength(2);
    expect(provider.tracker.spentUsd).toBeCloseTo(estimate * 2, 10);
    expect(provider.tracker.reservedUsd).toBe(0);
  });

  it("unpriced and failed calls release their reservation", async () => {
    const { cfg } = pricedConfig();
    const warnings: string[] = [];
    let call = 0;
    const { fetchImpl } = makeFetch(() => {
      call += 1;
      return call === 1 ? openAi("mystery-model", "ok") : json(400, { error: "bad" });
    });
    const provider = createNexusProvider(cfg, CREDS, { fetchImpl, onWarn: (m) => warnings.push(m) });
    const unpriced = await provider.complete(studentReq());
    expect(unpriced.costUsd).toBeNull();
    expect(provider.tracker.reservedUsd).toBe(0);
    expect(provider.tracker.spentUsd).toBe(0);
    expect(warnings[0]).toContain("unpriced model");
    await expect(provider.complete(studentReq())).rejects.toThrow();
    expect(provider.tracker.reservedUsd).toBe(0);
  });
});

// ==== 9. Closed-model cost floor ============================================

describe("9. closed models: missing, zero or low usage.cost is replaced by the config cost", () => {
  const usage = { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  const sonnet = DEFAULT_CONFIG.pricing["claude-sonnet-5-5"]!; // $2 / 1M input

  it("resolveCost applies the floor for closed models only", () => {
    expect(resolveCost(undefined, usage, sonnet, "closed")).toEqual({ costUsd: 2, costSource: "config" });
    expect(resolveCost(0, usage, sonnet, "closed")).toEqual({ costUsd: 2, costSource: "config" });
    expect(resolveCost(0.5, usage, sonnet, "closed")).toEqual({ costUsd: 2, costSource: "config" });
    expect(resolveCost(3, usage, sonnet, "closed")).toEqual({ costUsd: 3, costSource: "api" });
    // Open models keep the API's figure.
    expect(resolveCost(0.5, usage, sonnet, "open")).toEqual({ costUsd: 0.5, costSource: "api" });
  });

  it("a Claude reply through Fireworks reporting cost 0 is recorded at the config cost", async () => {
    const { fetchImpl } = makeFetch(() =>
      openAi("claude-sonnet-5-5", "ok", {}, { prompt_tokens: 1_000_000, completion_tokens: 0, cost: 0 }),
    );
    const provider = createNexusProvider(config(), CREDS, { fetchImpl });
    const res = await provider.complete({ role: "teacher", system: "s", messages: [{ role: "user", content: "u" }], maxTokens: 64 });
    expect(res.costUsd).toBe(2);
    expect(res.costSource).toBe("config");
  });
});

// ==== 10. Files and latency in calls.jsonl ===================================

describe("10. calls.jsonl records the target files and real latency", () => {
  it("nexus: one file → file + files; grouped → every file", async () => {
    const lithifyDir = path.join(tmpDir, ".lithify");
    const { fetchImpl } = makeFetch(() => openAi("deepseek-v4p1-flash-1214-ultrafast", "ok"));
    const provider = createNexusProvider(config(), CREDS, { fetchImpl, lithifyDir });
    await provider.complete(studentReq(["src/lib/math.ts"]));
    await provider.complete(studentReq(["src/lib/a.ts", "src/lib/b.ts"]));
    const calls = readCalls(lithifyDir);
    expect(calls[0]).toMatchObject({ file: "src/lib/math.ts", files: ["src/lib/math.ts"] });
    expect(calls[1]!.files).toEqual(["src/lib/a.ts", "src/lib/b.ts"]);
    expect(calls[1]!.file).toBeUndefined();
  });

  it("recipe step: the grouped covering call lists all covering targets", async () => {
    const repo = copyFixture();
    const lithifyDir = path.join(repo, ".lithify");
    const teacher = scriptedTeacher(
      (req) =>
        isCovering(req)
          ? [fileBlock("src/lib/format.ts", FORMAT_TS), fileBlock("src/lib/math.ts", MATH_TS)].join("\n")
          : RECIPE_TEXT,
      [],
      lithifyDir,
    );
    await runRecipeStep(repo, { teacher, coveringSet: ["src/lib/format.js", "src/lib/math.js"] });
    const calls = readCalls(lithifyDir);
    expect(calls[0]!.files).toEqual(["src/lib/format.ts", "src/lib/math.ts"]);
    expect(calls[1]!.files).toEqual([".lithify/recipe.md"]);
  });

  it("handoff: logged teacher calls list their files", async () => {
    const repo = miniRepo();
    expect(await main(["recipe", repo, "--teacher", "handoff"])).toBe(60);
    writeHandoffResponse(repo, [fileBlock("src/lib/format.ts", FORMAT_TS), fileBlock("src/lib/storage.ts", STORAGE_TS)].join("\n"));
    expect(await main(["resume", repo])).toBe(60);
    const handoff = readCalls(path.join(repo, ".lithify")).find((c) => c.mode === "handoff")!;
    expect(handoff.files).toEqual(["src/lib/format.ts", "src/lib/storage.ts"]);
  });

  it("direct provider records real latency", async () => {
    const lithifyDir = path.join(tmpDir, ".lithify");
    const { fetchImpl } = makeFetch(async () => {
      await new Promise((r) => setTimeout(r, 40));
      return openAi("glm-latest", "ok");
    });
    const provider = createDirectProvider(config(), CREDS, { fetchImpl, lithifyDir });
    await provider.complete(studentReq(["src/x.ts"]));
    expect(readCalls(lithifyDir)[0]!.latencyMs).toBeGreaterThanOrEqual(35);
  });
});

// ==== 11. .lithify/ stays out of git status ===================================

describe("11. the recipe command keeps .lithify/ out of git status", () => {
  it("adds .lithify/ to .git/info/exclude", async () => {
    const repo = copyFixture();
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const teacher = scriptedTeacher((req) => (isCovering(req) ? fileBlock("src/lib/math.ts", MATH_TS) : RECIPE_TEXT));
    await runRecipeStep(repo, { teacher, coveringSet: ["src/lib/math.js"] });
    expect(exists(repo, ".lithify/recipe.md")).toBe(true);

    const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, encoding: "utf8" });
    expect(status).not.toContain(".lithify");
    expect(status).toContain("src/lib/math.ts");
    expect(read(repo, ".git/info/exclude")).toContain(".lithify/");
  });
});
