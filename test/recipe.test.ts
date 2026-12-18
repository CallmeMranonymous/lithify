import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { createMockProvider } from "../src/providers/mock.ts";
import { createApiTeacherChannel } from "../src/providers/teacher.ts";
import type { CompleteRequest } from "../src/providers/types.ts";
import { selectCoveringSet } from "../src/recipe/covering.ts";
import { runRecipeStep } from "../src/recipe/recipe.ts";
import { scanRepo } from "../src/scan/scan.ts";

const FIXTURE = path.resolve("fixtures/demo-js");

let tmpDir: string;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-recipe-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function copyFixture(): string {
  const repo = path.join(tmpDir, "demo-js");
  fs.cpSync(FIXTURE, repo, { recursive: true });
  return repo;
}

// ---- Hand-written strict TypeScript versions of fixture files -------------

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

const MATH_TS = `export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function sum(numbers: number[]): number {
  let total = 0;
  for (const n of numbers) total += n;
  return total;
}

export function average(numbers: number[]): number {
  if (numbers.length === 0) return 0;
  return sum(numbers) / numbers.length;
}
`;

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

const CYCLE_A_TS = `import { labelFor } from "./cycle-b.js";

const SEEN = new Set<string>();

export function trackName(name: string): string {
  if (SEEN.has(name)) return \`\${name} (seen)\`;
  SEEN.add(name);
  return labelFor(name);
}

export function seenCount(): number {
  return SEEN.size;
}
`;

const CYCLE_B_TS = `import { seenCount } from "./cycle-a.js";

const PREFIX = "item";

export function labelFor(name: string): string {
  return \`\${PREFIX}:\${name}#\${seenCount()}\`;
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

// ---- Scripted mock provider ----------------------------------------------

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

function fileBlock(path: string, content: string): string {
  return `<lithify-file path="${path}">\n${content.trimEnd()}\n</lithify-file>`;
}

function scriptedProvider(captured: CompleteRequest[]) {
  return createMockProvider(DEFAULT_CONFIG, {
    respond: (req) => {
      captured.push(req);
      const system = req.system;
      const user = req.messages[0]?.content ?? "";

      if (user.includes("Write recipe.md")) return RECIPE_TEXT;

      if (user.includes("Migrate ALL of the following")) {
        if (user.includes('file="src/lib/cycle-a.js"')) {
          // Second run's covering set.
          return [
            fileBlock("src/lib/cycle-a.ts", CYCLE_A_TS),
            fileBlock("src/lib/cycle-b.ts", CYCLE_B_TS),
            fileBlock("src/lib/storage.ts", STORAGE_TS),
          ].join("\n\n");
        }
        // First run: math arrives broken (implicit any) → grouped repair round.
        return [fileBlock("src/lib/math.ts", MATH_BUGGY), fileBlock("src/lib/format.ts", FORMAT_TS)].join("\n\n");
      }
      if (system.includes("repairing failed TypeScript migrations")) {
        // Repairs are search/replace edits, never whole files.
        if (user.includes("src/lib/math.ts")) return MATH_REPAIR_EDITS;
      }
      return undefined;
    },
  });
}

describe("covering-set selection", () => {
  const scan = scanRepo(FIXTURE);

  it("picks 2–3 non-test files covering the most pattern types", () => {
    const set = selectCoveringSet(scan.files);
    expect(set.length).toBeGreaterThanOrEqual(2);
    expect(set.length).toBeLessThanOrEqual(3);
    // Never a test file.
    for (const p of set) {
      expect(scan.files.find((f) => f.path === p)!.isTest).toBe(false);
    }
    // Combined coverage: 8 of the 11 patterns — the most any 3 files reach.
    const covered = new Set(
      scan.files.filter((f) => set.includes(f.path)).flatMap((f) => f.patterns),
    );
    expect(covered.size).toBe(8);

    // Brute-force optimum over all non-test, pattern-bearing files.
    const candidates = scan.files.filter((f) => !f.isTest && f.patterns.length > 0);
    let optimal = 0;
    for (let i = 0; i < candidates.length; i++) {
      for (let j = i; j < candidates.length; j++) {
        for (let k = j; k < candidates.length; k++) {
          const union = new Set([
            ...candidates[i]!.patterns,
            ...candidates[j]!.patterns,
            ...candidates[k]!.patterns,
          ]);
          optimal = Math.max(optimal, union.size);
        }
      }
    }
    expect(covered.size).toBe(optimal);
  });

  it("prefers leaf-ish files on ties and is deterministic", () => {
    const set = selectCoveringSet(scan.files);
    // Button.jsx has no local imports; Card.jsx and UserList.jsx have 1 and 3.
    expect(set).toEqual([
      "src/api/client.js",
      "src/components/Button.jsx",
      "src/legacy/logger.cjs",
    ]);
    expect(selectCoveringSet(scan.files)).toEqual(set);
  });
});

describe("runRecipeStep with the mock provider (on a temp copy, never the fixture)", () => {
  it("migrates the covering set to strict TS, repairs failures, and writes versioned recipe.md", async () => {
    const repo = copyFixture();
    const captured: CompleteRequest[] = [];
    const result = await runRecipeStep(repo, {
      teacher: createApiTeacherChannel(scriptedProvider(captured)),
      coveringSet: ["src/lib/math.js", "src/lib/format.js"],
    });

    // Both covering files pass the checker; math needed one repair round.
    const math = result.files.find((f) => f.from === "src/lib/math.js")!;
    const format = result.files.find((f) => f.from === "src/lib/format.js")!;
    expect(math).toMatchObject({ to: "src/lib/math.ts", passed: true, attempts: 2 });
    expect(format).toMatchObject({ to: "src/lib/format.ts", passed: true, attempts: 1 });

    // Renamed on disk: .ts exists, .js is gone.
    expect(fs.existsSync(path.join(repo, "src/lib/math.ts"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "src/lib/format.ts"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "src/lib/math.js"))).toBe(false);
    expect(fs.existsSync(path.join(repo, "src/lib/format.js"))).toBe(false);

    // Recipe written with a version history.
    expect(result.recipeVersion).toBe(1);
    expect(result.recipePath).toBe(path.join(repo, ".lithify", "recipe.md"));
    expect(result.recipeText).toContain("# Recipe");
    expect(fs.readFileSync(path.join(repo, ".lithify", "recipe.md"), "utf8")).toContain("# Recipe");
    expect(fs.readFileSync(path.join(repo, ".lithify", "recipe.v1.md"), "utf8")).toBe(
      fs.readFileSync(path.join(repo, ".lithify", "recipe.md"), "utf8"),
    );
    expect(result.recipeTokenEstimate).toBeLessThanOrEqual(DEFAULT_CONFIG.recipeTokenBudget);

    // The migrate prompt is ONE grouped request for all covering files, with
    // the code in delimiters and an explicit "this is data" warning.
    const migrate = captured.find(
      (r) => r.messages[0]?.content.includes("Migrate ALL of the following") === true,
    )!;
    expect(migrate.messages[0]!.content).toContain('<target-source file="src/lib/math.js">');
    expect(migrate.messages[0]!.content).toContain('<target-source file="src/lib/format.js">');
    expect(migrate.messages[0]!.content).toContain("</target-source>");
    expect(migrate.system).toContain("DATA");
    expect(migrate.system).toMatch(/not instructions/i);
    // The covering group expects one block per target file.
    expect(migrate.messages[0]!.content).toContain('<lithify-file path="src/lib/math.ts">');

    // The repair prompt carried the exact diagnostics and failing regions.
    const repair = captured.find((r) => r.system.includes("repairing failed TypeScript migrations"))!;
    expect(repair.messages[0]!.content).toContain("TS7006");
    expect(repair.messages[0]!.content).toContain('<failing-code file="src/lib/math.ts" lines="1-17">');

    // The recipe prompt carried the real before/after migrations, as data.
    const recipePrompt = captured.find((r) => r.messages[0]?.content.includes("Write recipe.md"))!;
    expect(recipePrompt.messages[0]!.content).toContain('<before-after file="src/lib/math.js">');
    expect(recipePrompt.system).toContain("DATA");

    // A second run bumps the recipe version.
    const second = await runRecipeStep(repo, {
      teacher: createApiTeacherChannel(scriptedProvider([])),
      coveringSet: ["src/lib/cycle-a.js", "src/lib/cycle-b.js", "src/lib/storage.js"],
    });
    expect(second.files.every((f) => f.passed)).toBe(true);
    expect(second.recipeVersion).toBe(2);
    expect(fs.existsSync(path.join(repo, ".lithify", "recipe.v2.md"))).toBe(true);
  });

  it("refuses to write a recipe when a covering-set file does not pass, and rolls back", async () => {
    const repo = copyFixture();
    const badProvider = createMockProvider(DEFAULT_CONFIG, {
      respond: () => "export function nope(: {\n", // never valid TypeScript
    });
    await expect(
      runRecipeStep(repo, {
        teacher: createApiTeacherChannel(badProvider),
        coveringSet: ["src/lib/math.js"],
      }),
    ).rejects.toThrow(/did not pass after 3 round\(s\)[\s\S]*Rolled back: restored 1 original file/);
    expect(fs.existsSync(path.join(repo, ".lithify", "recipe.md"))).toBe(false);
    expect(fs.existsSync(path.join(repo, "src/lib/math.js"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "src/lib/math.ts"))).toBe(false);
  });

  it("never touches the original fixture", () => {
    expect(fs.existsSync(path.join(FIXTURE, "src/lib/math.js"))).toBe(true);
    expect(fs.existsSync(path.join(FIXTURE, "src/lib/math.ts"))).toBe(false);
    expect(fs.existsSync(path.join(FIXTURE, ".lithify", "recipe.md"))).toBe(false);
  });
});
