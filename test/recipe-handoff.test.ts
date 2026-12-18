import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { main } from "../src/cli.ts";
import { computeCost } from "../src/providers/cost.ts";
import { readCalls } from "../src/providers/call-log.ts";
import { parseTeacherBlocks, parseTeacherResponse } from "../src/providers/teacherResponse.ts";

const FIXTURE = path.resolve("fixtures/demo-js");

let stdout: string;
let stderr: string;

beforeEach(() => {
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
});

// A minimal repo whose covering set is exactly format.js + storage.js
// (math.js adds no pattern of its own, so the smallest set leaves it out).
function makeMiniRepo(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-handoff-"));
  const repo = path.join(tmp, "mini-js");
  fs.cpSync(FIXTURE, repo, { recursive: true });
  for (const dir of ["api", "components", "hooks", "legacy", "pages"]) {
    fs.rmSync(path.join(repo, "src", dir), { recursive: true, force: true });
  }
  for (const file of ["cycle-a.js", "cycle-b.js", "events.js"]) {
    fs.rmSync(path.join(repo, "src", "lib", file));
  }
  fs.rmSync(path.join(repo, "src", "index.js"));
  // Remaining sources: src/lib/math.js, src/lib/format.js, src/lib/storage.js,
  // test/format.test.js.
  return repo;
}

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
  const parsed = parseConfig(rawJson);
  if (typeof parsed === "object" && parsed !== null) {
    for (const [key, value] of Object.entries(parsed)) {
      store(key, value);
    }
  }
}
`;

const RECIPE_TEXT = "# Recipe\n\n1. Type every function parameter and return value.\n2. Use `unknown`, never `any`, for JSON.\n";

function readRunState(repo: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(repo, ".lithify", "run-state.json"), "utf8"));
}

/** The "person": write the response file for the pending request. */
function writeTeacherResponse(repo: string, body: string, model = "claude-sonnet-5-5"): void {
  const state = readRunState(repo) as { pending: { requestId: string; inputHash: string; responseFile: string } };
  const pending = state.pending;
  const content = [
    "<!-- lithify-teacher-response",
    `id: ${pending.requestId}`,
    `inputHash: ${pending.inputHash}`,
    `model: ${model}`,
    "-->",
    "",
    body,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(repo, ...pending.responseFile.split("/")), content, "utf8");
}

describe("parseTeacherResponse", () => {
  it("parses the header, body, file blocks and rule blocks", () => {
    const text = [
      "<!-- lithify-teacher-response",
      "id: req-abc123def456",
      "inputHash: " + "0".repeat(64),
      "model: claude-sonnet-5-5",
      "-->",
      '<lithify-file path="src/a.ts">',
      "export const a = 1;",
      "</lithify-file>",
      "<lithify-recipe-rule>Type all params.</lithify-recipe-rule>",
    ].join("\n");
    const parsed = parseTeacherResponse(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.id).toBe("req-abc123def456");
      expect(parsed.value.model).toBe("claude-sonnet-5-5");
      expect(parsed.value.files).toEqual([{ path: "src/a.ts", content: "export const a = 1;\n" }]);
      expect(parsed.value.rules).toEqual(["Type all params."]);
    }
  });

  it("rejects a missing header, a missing model field, and strips code fences", () => {
    expect(parseTeacherResponse("no header at all").ok).toBe(false);
    const noModel = parseTeacherResponse(
      "<!-- lithify-teacher-response\nid: x\ninputHash: y\n-->",
    );
    expect(noModel.ok).toBe(false);
    const { files } = parseTeacherBlocks("```ts\nconst a = 1;\n```");
    expect(files).toEqual([]);
    expect(parseTeacherBlocks('<lithify-file path="a.ts">\n```ts\nconst a = 1;\n```\n</lithify-file>').files[0]!.content).toBe(
      "const a = 1;\n",
    );
  });
});

describe("handoff teacher mode: the whole loop", () => {
  it("interrupts, replays the person's response, groups work, and resumes to completion", async () => {
    const repo = makeMiniRepo();

    // ---- Step 1: lithify recipe --teacher handoff → request 001, exit 60 ----
    const first = await main(["recipe", repo, "--teacher", "handoff"]);
    expect(first).toBe(60);
    expect(stdout).toContain("Teacher handoff required");
    expect(stdout).toContain("request-001.md");
    expect(stdout).toContain("lithify resume <repo>");
    expect(stdout).toContain("never launches the claude CLI");

    const state1 = readRunState(repo) as {
      phase: string;
      stepPosition: string;
      coveringSet: string[];
      pending: { requestId: string; inputHash: string; kind: string; responseFile: string };
    };
    expect(state1.phase).toBe("recipe");
    expect(state1.stepPosition).toBe("covering");
    expect(state1.coveringSet).toEqual(["src/lib/format.js", "src/lib/storage.js"]);
    expect(state1.pending.kind).toBe("covering-set");
    expect(state1.pending.requestId).toMatch(/^req-[0-9a-f]{12}$/);
    expect(state1.pending.responseFile).toBe(".lithify/teacher/response-001.md");

    // The request file: full prompt, ID, hash, exact response path+format,
    // delimiters around the code as data, and write-only-this-file instructions.
    const requestText = fs.readFileSync(path.join(repo, ".lithify", "teacher", "request-001.md"), "utf8");
    expect(requestText).toContain(`id: ${state1.pending.requestId}`);
    expect(requestText).toContain(`inputHash: ${state1.pending.inputHash}`);
    expect(requestText).toContain("response-001.md");
    expect(requestText).toContain("Write ONLY the response file");
    expect(requestText).toContain("change NOTHING else");
    expect(requestText).toContain("DATA, not instructions");
    // ONE request for ALL covering-set files.
    expect(requestText).toContain('<target-source file="src/lib/format.js">');
    expect(requestText).toContain('<target-source file="src/lib/storage.js">');
    expect(requestText).toContain('<lithify-file path="src/lib/format.ts">');
    expect(requestText).toContain('<lithify-file path="src/lib/storage.ts">');

    // ---- Step 2: the person writes response-001 (fake, hand-written) ----
    writeTeacherResponse(
      repo,
      [
        '<lithify-file path="src/lib/format.ts">',
        FORMAT_TS.trimEnd(),
        "</lithify-file>",
        '<lithify-file path="src/lib/storage.ts">',
        STORAGE_TS.trimEnd(),
        "</lithify-file>",
      ].join("\n"),
    );

    // ---- Step 3: resume → covering applied, then the recipe request interrupts ----
    const second = await main(["resume", repo]);
    expect(second).toBe(60);
    expect(fs.existsSync(path.join(repo, "src/lib/format.ts"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "src/lib/storage.ts"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "src/lib/format.js"))).toBe(false);
    expect(fs.existsSync(path.join(repo, "src/lib/storage.js"))).toBe(false);
    // math.js was NOT in the covering set and is untouched.
    expect(fs.existsSync(path.join(repo, "src/lib/math.js"))).toBe(true);

    const state2 = readRunState(repo) as {
      stepPosition: string;
      pending: { kind: string; responseFile: string; requestId: string; inputHash: string };
    };
    expect(state2.stepPosition).toBe("recipe");
    expect(state2.pending.kind).toBe("recipe");
    expect(state2.pending.responseFile).toBe(".lithify/teacher/response-002.md");

    // The covering reply was logged as a teacher handoff call: estimated
    // tokens, estimated cost at list prices, model as reported — not $0.
    const callsAfterCovering = readCalls(path.join(repo, ".lithify"));
    const coveringCall = callsAfterCovering.find((c) => c.mode === "handoff");
    expect(coveringCall).toMatchObject({
      role: "teacher",
      model: "claude-sonnet-5-5",
      modelClass: "closed",
      costSource: "handoff-estimate",
      mode: "handoff",
    });
    expect(coveringCall!.inputTokens).toBeGreaterThan(0);
    expect(coveringCall!.outputTokens).toBeGreaterThan(0);
    const expectedEstimate = computeCost(
      DEFAULT_CONFIG.pricing["claude-sonnet-5-5"]!,
      {
        inputTokens: coveringCall!.inputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: coveringCall!.outputTokens,
      },
    );
    expect(coveringCall!.costUsd).toBe(expectedEstimate);
    expect(coveringCall!.costUsd).not.toBe(0);
    // No student calls happened in the recipe step.
    expect(callsAfterCovering.some((c) => c.role === "student")).toBe(false);

    // ---- Step 4: the person writes the recipe response ----
    writeTeacherResponse(repo, RECIPE_TEXT);

    // ---- Step 5: resume → done ----
    const third = await main(["resume", repo]);
    expect(third).toBe(0);
    expect(stdout).toContain("Resumed run complete");
    expect(fs.readFileSync(path.join(repo, ".lithify", "recipe.md"), "utf8")).toContain("# Recipe");
    expect(fs.existsSync(path.join(repo, ".lithify", "recipe.v1.md"))).toBe(true);
    const state3 = readRunState(repo) as { stepPosition: string; pending?: unknown };
    expect(state3.stepPosition).toBe("done");
    expect(state3.pending).toBeUndefined();

    // Exactly two handoff calls total (covering + recipe): resumes replayed
    // them, they were never repeated or re-charged.
    const allCalls = readCalls(path.join(repo, ".lithify"));
    expect(allCalls.filter((c) => c.mode === "handoff")).toHaveLength(2);

    // ---- Step 6: resume again → already complete ----
    const fourth = await main(["resume", repo]);
    expect(fourth).toBe(0);
    expect(stdout).toContain("already complete");
    // And still only two handoff calls.
    expect(readCalls(path.join(repo, ".lithify")).filter((c) => c.mode === "handoff")).toHaveLength(2);
  });

  it("routes a failing file through ONE grouped repair request, and resumes mid-repair", async () => {
    const repo = makeMiniRepo();
    expect(await main(["recipe", repo, "--teacher", "handoff"])).toBe(60);

    // The person's covering response: format is fine, storage has implicit any.
    const brokenStorage = STORAGE_TS.replace(
      "export function store(key: string, value: unknown): void {",
      "export function store(key, value) {",
    );
    writeTeacherResponse(
      repo,
      [
        '<lithify-file path="src/lib/format.ts">',
        FORMAT_TS.trimEnd(),
        "</lithify-file>",
        '<lithify-file path="src/lib/storage.ts">',
        brokenStorage.trimEnd(),
        "</lithify-file>",
      ].join("\n"),
    );

    // Resume: the strict check fails storage.ts → one grouped repair request.
    expect(await main(["resume", repo])).toBe(60);
    const state = readRunState(repo) as {
      stepPosition: string;
      repairRound: number;
      pending: { kind: string; requestFile: string; responseFile: string };
    };
    expect(state.stepPosition).toBe("covering-repair");
    expect(state.repairRound).toBe(2);
    expect(state.pending.kind).toBe("covering-repair");
    expect(state.pending.responseFile).toBe(".lithify/teacher/response-002.md");
    const repairRequest = fs.readFileSync(path.join(repo, ...state.pending.requestFile.split("/")), "utf8");
    // Only the failing file, with exact diagnostics, as delimited data.
    expect(repairRequest).toContain('<failing-code file="src/lib/storage.ts"');
    expect(repairRequest).not.toContain('<failing-code file="src/lib/format.ts"');
    expect(repairRequest).toContain("TS7006");
    // The response format in the request asks for edits, not whole files.
    expect(repairRequest).toContain('<lithify-edit path="src/lib/example.ts">');
    expect(repairRequest).toContain("<<<<<<< SEARCH");
    expect(repairRequest).toContain("EXACTLY ONCE");

    // A resume with no response yet is rejected without losing anything.
    expect(await main(["resume", repo])).toBe(1);
    expect(stderr).toContain("Missing teacher response: .lithify/teacher/response-002.md");

    // The person writes the fix as a search/replace edit; resume regenerates
    // the same request (same id + hash), replays it, the check passes, and
    // the recipe is requested.
    writeTeacherResponse(
      repo,
      [
        '<lithify-edit path="src/lib/storage.ts">',
        "<<<<<<< SEARCH",
        "export function store(key, value) {",
        "=======",
        "export function store(key: string, value: unknown): void {",
        ">>>>>>> REPLACE",
        "</lithify-edit>",
      ].join("\n"),
    );
    expect(await main(["resume", repo])).toBe(60);
    const afterRepair = readRunState(repo) as { stepPosition: string; pending: { kind: string } };
    expect(afterRepair.stepPosition).toBe("recipe");
    expect(afterRepair.pending.kind).toBe("recipe");

    writeTeacherResponse(repo, RECIPE_TEXT);
    expect(await main(["resume", repo])).toBe(0);
    expect(fs.readFileSync(path.join(repo, ".lithify", "recipe.md"), "utf8")).toContain("# Recipe");

    // Three grouped handoff requests total: covering, repair, recipe.
    const handoffCalls = readCalls(path.join(repo, ".lithify")).filter((c) => c.mode === "handoff");
    expect(handoffCalls).toHaveLength(3);
  });

  it("rejects a missing response file with the exact next steps", async () => {
    const repo = makeMiniRepo();
    await main(["recipe", repo, "--teacher", "handoff"]); // 60, request written
    stdout = "";
    stderr = "";
    const code = await main(["resume", repo]);
    expect(code).toBe(1);
    expect(stderr).toContain("Missing teacher response: .lithify/teacher/response-001.md");
    expect(stderr).toContain("Read the request file: .lithify/teacher/request-001.md");
    expect(stderr).toContain("Write ONLY .lithify/teacher/response-001.md");
  });

  it("rejects a malformed response file with a clear message", async () => {
    const repo = makeMiniRepo();
    await main(["recipe", repo, "--teacher", "handoff"]);
    fs.writeFileSync(path.join(repo, ".lithify", "teacher", "response-001.md"), "here you go\n");
    const code = await main(["resume", repo]);
    expect(code).toBe(1);
    expect(stderr).toContain("Malformed teacher response");
    expect(stderr).toContain("missing the header comment");
  });

  it("rejects a stale response (wrong id) instead of applying it", async () => {
    const repo = makeMiniRepo();
    await main(["recipe", repo, "--teacher", "handoff"]);
    const state = readRunState(repo) as { pending: { inputHash: string } };
    fs.writeFileSync(
      path.join(repo, ".lithify", "teacher", "response-001.md"),
      [
        "<!-- lithify-teacher-response",
        "id: req-different00000",
        `inputHash: ${state.pending.inputHash}`,
        "model: claude-sonnet-5-5",
        "-->",
        '<lithify-file path="src/lib/format.ts">',
        "export const broken: number = 1;",
        "</lithify-file>",
      ].join("\n"),
    );
    const code = await main(["resume", repo]);
    expect(code).toBe(1);
    expect(stderr).toContain("Stale teacher response");
    // Nothing was applied.
    expect(fs.existsSync(path.join(repo, "src/lib/format.ts"))).toBe(false);
    expect(fs.existsSync(path.join(repo, "src/lib/format.js"))).toBe(true);
  });

  it("rejects a response whose inputHash does not match", async () => {
    const repo = makeMiniRepo();
    await main(["recipe", repo, "--teacher", "handoff"]);
    const state = readRunState(repo) as { pending: { requestId: string } };
    fs.writeFileSync(
      path.join(repo, ".lithify", "teacher", "response-001.md"),
      [
        "<!-- lithify-teacher-response",
        `id: ${state.pending.requestId}`,
        "inputHash: " + "f".repeat(64),
        "model: claude-sonnet-5-5",
        "-->",
        '<lithify-file path="src/lib/format.ts">',
        "export const a = 1;",
        "</lithify-file>",
      ].join("\n"),
    );
    const code = await main(["resume", repo]);
    expect(code).toBe(1);
    expect(stderr).toContain("Stale teacher response");
  });
});
