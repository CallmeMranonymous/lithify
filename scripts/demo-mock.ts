/**
 * Offline quick-start demo: runs the full Lithify pipeline on a tiny JS repo
 * in a temporary directory using the deterministic `mock` provider (no keys,
 * no network). The mock model is scripted with the migrated files so the
 * checker, repair/learning loop, tests and report all run for real.
 *
 * Run with: npm run demo:mock
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { LithifyConfig } from "../src/config.ts";
import { runPipeline } from "../src/pipeline/run.ts";
import { createMockProvider } from "../src/providers/mock.ts";
import { createApiTeacherChannel } from "../src/providers/teacher.ts";
import type { CompleteRequest } from "../src/providers/types.ts";
import { writeReport } from "../src/report/report.ts";

const FILES: Record<string, { js: string; ts: string }> = {
  "src/lib/math.js": {
    js: `export function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function sum(numbers) {
  let total = 0;
  for (const n of numbers) total += n;
  return total;
}
`,
    ts: `export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function sum(numbers: number[]): number {
  let total = 0;
  for (const n of numbers) total += n;
  return total;
}
`,
  },
  "src/lib/format.js": {
    js: `import { clamp } from "./math.js";

export function formatAmount(amount, max) {
  return String(clamp(amount, 0, max));
}

export function parseConfig(raw) {
  return JSON.parse(raw);
}
`,
    ts: `import { clamp } from "./math.js";

export function formatAmount(amount: number, max: number): string {
  return String(clamp(amount, 0, max));
}

export function parseConfig(raw: string): unknown {
  return JSON.parse(raw);
}
`,
  },
  "src/index.js": {
    js: `import { clamp, sum } from "./lib/math.js";
import { formatAmount, parseConfig } from "./lib/format.js";

export function summarize(numbers, max) {
  return formatAmount(clamp(sum(numbers), 0, max), max);
}

export { parseConfig };
`,
    ts: `import { clamp, sum } from "./lib/math.js";
import { formatAmount, parseConfig } from "./lib/format.js";

export function summarize(numbers: number[], max: number): string {
  return formatAmount(clamp(sum(numbers), 0, max), max);
}

export { parseConfig };
`,
  },
};

const RECIPE = `# Recipe — demo-js

1. Annotate every function parameter and return type; use \`number\`, \`string\`, \`number[]\`.
2. Keep every import and export exactly as written; keep \`.js\` extensions in relative imports.
3. \`JSON.parse\` returns \`unknown\`.
`;

const TARGETS = Object.keys(FILES).map((p) => p.replace(/\.js$/, ".ts"));

function respond(req: CompleteRequest): string | undefined {
  const text = req.system + "\n" + req.messages.map((m) => m.content).join("\n");
  if (req.role === "teacher") {
    if (req.system.includes("Write a migration RECIPE")) return RECIPE;
    if (req.system.includes("repairing failed")) return "no edits";
    const blocks: string[] = [];
    for (const target of TARGETS) {
      const from = target.replace(/\.ts$/, ".js");
      if (text.includes(target) && text.includes(from)) {
        blocks.push(`<lithify-file path="${target}">\n${FILES[from]!.ts.trimEnd()}\n</lithify-file>`);
      }
    }
    return blocks.length > 0 ? blocks.join("\n") : undefined;
  }
  // Student: return the migrated file for the requested target.
  for (const target of TARGETS) {
    const from = target.replace(/\.ts$/, ".js");
    if (text.includes(`Migrate this file to ${target}`)) return FILES[from]!.ts;
  }
  return undefined;
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-mock-demo-"));
  const repo = path.join(root, "demo-js");
  const write = (rel: string, content: string): void => {
    const abs = path.join(repo, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  };
  write("package.json", JSON.stringify({ name: "demo-js", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  write(".gitignore", "node_modules/\n.lithify/\n");
  for (const [rel, file] of Object.entries(FILES)) write(rel, file.js);
  write(
    "test/math.test.js",
    `import test from "node:test";
import assert from "node:assert/strict";
import { clamp, sum } from "../src/lib/math.js";
import { parseConfig } from "../src/lib/format.js";

test("clamp keeps values in range", () => {
  assert.equal(clamp(5, 0, 3), 3);
  assert.equal(clamp(1, 0, 3), 1);
});

test("sum adds numbers", () => {
  assert.equal(sum([1, 2, 3]), 6);
});

test("parseConfig parses JSON", () => {
  assert.deepEqual(parseConfig('{"a":1}'), { a: 1 });
});
`,
  );
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=demo", "-c", "user.email=demo@example.invalid", "commit", "-q", "-m", "initial"]);
  // Make the repo's tsx loader available to the copied repo's tests after migration.
  const nodeModules = fileURLToPath(new URL("../node_modules", import.meta.url));
  if (fs.existsSync(nodeModules)) {
    fs.symlinkSync(nodeModules, path.join(repo, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  }

  const config: LithifyConfig = { ...structuredClone(DEFAULT_CONFIG), provider: "mock", concurrency: 2, testCommand: null };
  const teacher = createApiTeacherChannel(createMockProvider(config, { respond }));
  const student = createMockProvider(config, {
    respond,
    lithifyDir: path.join(repo, ".lithify"),
  });

  console.log(`Offline mock demo in ${repo}\n`);
  const result = await runPipeline(repo, {
    config,
    teacher,
    student,
    installDeps: false,
    runTests: true,
    onProgress: (message) => console.log(`  ${message}`),
  });
  console.log("");
  console.log(
    `Result: ${result.passed.length} first-try, ${result.passedOnRetry.length} on retry, ` +
      `${result.repaired.length} repaired, ${result.needsHuman.length} needs-human.`,
  );
  const report = writeReport({ repoRoot: repo, config });
  console.log(`Report: ${report.reportMarkdownPath}`);
  console.log(`Branch: ${result.state.branch} (in ${repo})`);
  console.log("\nNo API keys were used: every model call went to the deterministic mock provider.");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
