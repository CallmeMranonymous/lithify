import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverSourceFiles } from "../src/scan/discover.ts";
import { analyzeSource } from "../src/scan/patterns.ts";
import { formatScanSummary, persistScan, scanRepo } from "../src/scan/scan.ts";
import type { PatternKey } from "../src/scan/types.ts";

const FIXTURE = path.resolve("fixtures/demo-js");

let tmpDir: string;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-scan-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function write(root: string, rel: string, content = ""): void {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function patternsOf(rel: string): PatternKey[] {
  const source = fs.readFileSync(path.join(FIXTURE, ...rel.split("/")), "utf8");
  return analyzeSource(rel, source).patterns;
}

describe("discoverSourceFiles", () => {
  it("finds .js/.jsx/.mjs/.cjs and skips everything else", () => {
    write(tmpDir, "a.js");
    write(tmpDir, "nested/b.jsx");
    write(tmpDir, "nested/c.mjs");
    write(tmpDir, "d.cjs");
    write(tmpDir, "readme.md");
    write(tmpDir, "styles.css");
    write(tmpDir, "types.ts");
    expect(discoverSourceFiles(tmpDir)).toEqual([
      "a.js",
      "d.cjs",
      "nested/b.jsx",
      "nested/c.mjs",
    ]);
  });

  it("skips node_modules, build output and vendored code", () => {
    write(tmpDir, "src/keep.js");
    write(tmpDir, "node_modules/pkg/index.js");
    write(tmpDir, "dist/bundle.js");
    write(tmpDir, "build/out.js");
    write(tmpDir, "vendor/lib.js");
    write(tmpDir, "third_party/x.js");
    write(tmpDir, ".lithify/state.js");
    expect(discoverSourceFiles(tmpDir)).toEqual(["src/keep.js"]);
  });

  it("skips minified bundles (*.min.js)", () => {
    write(tmpDir, "src/app.js");
    write(tmpDir, "src/vendor.min.js");
    write(tmpDir, "src/lib.min.mjs");
    write(tmpDir, "src/min.js");
    expect(discoverSourceFiles(tmpDir)).toEqual(["src/app.js", "src/min.js"]);
  });

  it("respects .gitignore rules at the root", () => {
    write(tmpDir, ".gitignore", "ignored/\n*.generated.js\n!keep.generated.js\nsecret.js\n");
    write(tmpDir, "src/app.js");
    write(tmpDir, "ignored/thing.js");
    write(tmpDir, "src/foo.generated.js");
    write(tmpDir, "src/keep.generated.js");
    write(tmpDir, "secret.js");
    expect(discoverSourceFiles(tmpDir)).toEqual(["src/app.js", "src/keep.generated.js"]);
  });

  it("respects nested .gitignore files with directory-relative rules", () => {
    write(tmpDir, "packages/app/.gitignore", "local/\n");
    write(tmpDir, "packages/app/index.js");
    write(tmpDir, "packages/app/local/scratch.js");
    write(tmpDir, "packages/lib/local/kept.js");
    expect(discoverSourceFiles(tmpDir)).toEqual([
      "packages/app/index.js",
      "packages/lib/local/kept.js",
    ]);
  });

  it("discovers exactly the 18 fixture source files", () => {
    const files = discoverSourceFiles(FIXTURE);
    expect(files).toHaveLength(18);
    expect(files).toContain("src/lib/cycle-a.js");
    expect(files).toContain("src/components/Button.jsx");
    expect(files).toContain("src/legacy/logger.cjs");
    expect(files).toContain("test/format.test.js");
  });
});

describe("analyzeSource patterns", () => {
  it("plain module: named exports only", () => {
    expect(patternsOf("src/lib/math.js")).toEqual(["named-export"]);
  });

  it("JSON parsing and named exports", () => {
    expect(patternsOf("src/lib/format.js")).toEqual(["json-parse", "named-export"]);
  });

  it("class and event emitter", () => {
    const patterns = patternsOf("src/lib/events.js");
    expect(patterns).toContain("class");
    expect(patterns).toContain("event-emitter");
    expect(patterns).toContain("named-export");
  });

  it("fetch and response.json()", () => {
    const patterns = patternsOf("src/api/client.js");
    expect(patterns).toContain("fetch");
    expect(patterns).toContain("json-parse");
    expect(patterns).not.toContain("cjs-require");
  });

  it("default + named exports and dynamic object keys", () => {
    const patterns = patternsOf("src/api/config.js");
    expect(patterns).toContain("default-export");
    expect(patterns).toContain("named-export");
    expect(patterns).toContain("dynamic-object-key");
  });

  it("React component with PropTypes", () => {
    const patterns = patternsOf("src/components/Button.jsx");
    expect(patterns).toContain("react-component");
    expect(patterns).toContain("prop-types");
    expect(patterns).not.toContain("react-hook");
  });

  it("React hook", () => {
    const patterns = patternsOf("src/hooks/useCounter.js");
    expect(patterns).toContain("react-hook");
    expect(patterns).not.toContain("react-component");
  });

  it("CommonJS module with require() and module.exports", () => {
    const patterns = patternsOf("src/legacy/logger.cjs");
    expect(patterns).toContain("cjs-require");
    expect(patterns).toContain("class");
    expect(patterns).toContain("default-export");
  });

  it("dynamic object keys from element-access assignment", () => {
    expect(patternsOf("src/lib/storage.js")).toContain("dynamic-object-key");
  });

  it("a plain function with no imports or patterns is empty", () => {
    expect(analyzeSource("x.js", "const a = 1;\nfunction f() { return a; }\n").patterns).toEqual([]);
  });
});

describe("analyzeSource specifiers", () => {
  it("collects import, export-from and require specifiers", () => {
    const { specifiers } = analyzeSource(
      "x.js",
      [
        'import a from "./a.js";',
        'import React from "react";',
        'export { b } from "./b.js";',
        'const c = require("./c.cjs");',
      ].join("\n"),
    );
    expect(specifiers.sort()).toEqual(["./a.js", "./b.js", "./c.cjs", "react"]);
  });
});

describe("scanRepo on fixtures/demo-js", () => {
  const result = scanRepo(FIXTURE);

  it("scans 18 files and builds edges", () => {
    expect(result.stats.fileCount).toBe(18);
    expect(result.stats.edgeCount).toBeGreaterThan(15);
  });

  it("records the cycle and puts both cycle files in one batch", () => {
    expect(result.stats.cycles).toEqual([["src/lib/cycle-a.js", "src/lib/cycle-b.js"]]);
    const batch = result.batches.find((b) => b.files.includes("src/lib/cycle-a.js"));
    expect(batch?.files).toContain("src/lib/cycle-b.js");
  });

  it("every other local import points to a file in an earlier batch", () => {
    const batchOf = new Map<string, number>();
    result.batches.forEach((b, i) => b.files.forEach((f) => batchOf.set(f, i)));
    for (const file of result.files) {
      if (!batchOf.has(file.path)) continue; // test files are not batched by default
      for (const dep of file.imports) {
        const sameBatch = batchOf.get(dep) === batchOf.get(file.path);
        const bothInCycle = result.stats.cycles.some(
          (c) => c.includes(file.path) && c.includes(dep),
        );
        if (sameBatch) {
          expect(bothInCycle).toBe(true);
        } else {
          expect(batchOf.get(dep)!).toBeLessThan(batchOf.get(file.path)!);
        }
      }
    }
  });

  it("classifies the test file, keeps it in the graph but out of batches by default", () => {
    const testFile = result.files.find((f) => f.path === "test/format.test.js")!;
    expect(testFile.isTest).toBe(true);
    expect(result.stats.testCount).toBe(1);
    // Still in the graph: it imports the lib files and they list it as importer.
    expect(testFile.imports.sort()).toEqual(["src/lib/format.js", "src/lib/math.js"]);
    const format = result.files.find((f) => f.path === "src/lib/format.js")!;
    expect(format.importedBy).toContain("test/format.test.js");
    // Out of batches.
    const batched = result.batches.flatMap((b) => b.files);
    expect(batched).not.toContain("test/format.test.js");
    expect(batched).toHaveLength(17);
    expect(result.files.find((f) => f.path === "src/lib/math.js")!.isTest).toBe(false);
  });

  it("includes tests in batches when migrateTests is true", () => {
    const withTests = scanRepo(FIXTURE, { migrateTests: true });
    const batched = withTests.batches.flatMap((b) => b.files);
    expect(batched).toContain("test/format.test.js");
    expect(batched).toHaveLength(18);
  });

  it("records lines, clusters, imports and importedBy", () => {
    const format = result.files.find((f) => f.path === "src/lib/format.js")!;
    expect(format.lines).toBeGreaterThan(10);
    expect(format.cluster).toBe("lib");
    expect(format.importedBy).toContain("src/pages/About.jsx");
    expect(format.importedBy).toContain("src/lib/storage.js");

    const client = result.files.find((f) => f.path === "src/api/client.js")!;
    expect(client.cluster).toBe("api");
    expect(client.imports).toEqual(["src/api/config.js", "src/lib/events.js"]);

    // src/index.js sits directly in src/, so its cluster is "src" itself.
    const clusters = new Set(result.files.map((f) => f.cluster));
    expect(clusters).toEqual(
      new Set(["api", "components", "hooks", "legacy", "lib", "pages", "src", "test"]),
    );
  });

  it("is deterministic across runs", () => {
    const again = scanRepo(FIXTURE);
    expect(again.files).toEqual(result.files);
    expect(again.batches).toEqual(result.batches);
  });

  it("persistScan writes .lithify/scan.json", () => {
    const copy = path.join(tmpDir, "repo");
    fs.cpSync(FIXTURE, copy, { recursive: true });
    const scanned = scanRepo(copy);
    const file = persistScan(scanned);
    expect(file).toBe(path.join(copy, ".lithify", "scan.json"));
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as typeof scanned;
    expect(parsed.stats.cycles).toEqual([["src/lib/cycle-a.js", "src/lib/cycle-b.js"]]);
    expect(parsed.batches.length).toBeGreaterThan(1);
    // Unresolved and asset imports are persisted too.
    expect(parsed.unresolved).toEqual([]);
    expect(parsed.assetImports).toEqual([]);
  });
});

describe("unresolved imports and assets in scan output", () => {
  function buildRepo(): void {
    write(tmpDir, "src/app.jsx", [
      'import "./style.css";',
      'import logo from "./logo.svg";',
      'import data from "./data.json";',
      'import { missing } from "./ghost.js";',
      "export function App() { return <img src={logo} />; }",
    ].join("\n"));
    write(tmpDir, "src/style.css", "body {}");
    write(tmpDir, "src/logo.svg", "<svg/>");
    write(tmpDir, "src/data.json", "{}");
  }

  it("records unresolved imports and asset imports separately", () => {
    buildRepo();
    const result = scanRepo(tmpDir);
    expect(result.unresolved).toEqual([{ from: "src/app.jsx", specifier: "./ghost.js" }]);
    expect(result.assetImports).toEqual([
      { from: "src/app.jsx", specifier: "./style.css", extension: ".css" },
      { from: "src/app.jsx", specifier: "./logo.svg", extension: ".svg" },
      { from: "src/app.jsx", specifier: "./data.json", extension: ".json" },
    ]);
  });

  it("persists them in scan.json and prints them in the summary", () => {
    buildRepo();
    const result = scanRepo(tmpDir);
    const file = persistScan(result);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as typeof result;
    expect(parsed.unresolved).toEqual([{ from: "src/app.jsx", specifier: "./ghost.js" }]);
    expect(parsed.assetImports).toHaveLength(3);

    const summary = formatScanSummary(result);
    expect(summary).toContain("Unresolved imports (1):");
    expect(summary).toContain("src/app.jsx -> ./ghost.js");
    expect(summary).toContain("Asset imports (3, not errors):");
    expect(summary).toContain("src/app.jsx -> ./style.css");
  });
});

describe("syntax errors", () => {
  it("reports files with syntax errors in scan.json and the summary", () => {
    write(tmpDir, "src/ok.js", "export const ok = 1;\n");
    write(tmpDir, "src/broken.js", "export function broken( {\n  return 1;\n}\n");
    const result = scanRepo(tmpDir);

    const broken = result.files.find((f) => f.path === "src/broken.js")!;
    const ok = result.files.find((f) => f.path === "src/ok.js")!;
    expect(broken.syntaxErrors.length).toBeGreaterThan(0);
    expect(broken.syntaxErrors[0]).toMatch(/^1:\d+ TS\d+:/);
    expect(ok.syntaxErrors).toEqual([]);
    expect(result.stats.syntaxErrorFiles).toEqual(["src/broken.js"]);

    const file = persistScan(result);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as typeof result;
    expect(parsed.stats.syntaxErrorFiles).toEqual(["src/broken.js"]);
    expect(parsed.files.find((f) => f.path === "src/broken.js")!.syntaxErrors.length).toBeGreaterThan(0);

    const summary = formatScanSummary(result);
    expect(summary).toContain("Syntax errors (1 file(s)):");
    expect(summary).toContain("src/broken.js: 1:");
  });
});
