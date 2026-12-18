import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkFile, checkFiles } from "../src/check/checker.ts";
import { findEscapeHatches, strictnessScore } from "../src/check/escapeHatches.ts";
import { containsJsx, planRename } from "../src/check/renames.ts";
import { loadCheckProject, setupTsconfig } from "../src/check/tsconfig.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-check-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

describe("setupTsconfig: module settings per repo kind", () => {
  it("chooses NodeNext for a Node-style ESM package", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x", type: "module" }));
    const result = setupTsconfig(tmpDir);
    expect(result.repoKind).toBe("node");
    expect(result.moduleSetting).toBe("NodeNext");
    expect(result.createdRootTsconfig).toBe(true);
    const tsconfig = JSON.parse(fs.readFileSync(path.join(tmpDir, "tsconfig.json"), "utf8"));
    expect(tsconfig.compilerOptions.module).toBe("NodeNext");
    expect(tsconfig.compilerOptions.moduleResolution).toBe("NodeNext");
    expect(tsconfig.compilerOptions.strict).toBe(true);
    expect(tsconfig.compilerOptions.allowJs).toBe(true);
    expect(tsconfig.compilerOptions.noEmit).toBe(true);
    const project = loadCheckProject(tmpDir);
    expect(project?.options.module).toBe(ts.ModuleKind.NodeNext);
    expect(project?.options.moduleResolution).toBe(ts.ModuleResolutionKind.NodeNext);
  });

  it("chooses Bundler for a Vite/webpack-style repo", () => {
    write(tmpDir, "package.json", JSON.stringify({ dependencies: { vite: "^5.0.0" } }));
    const result = setupTsconfig(tmpDir);
    expect(result.repoKind).toBe("bundler");
    expect(result.moduleSetting).toBe("Bundler");
    const project = loadCheckProject(tmpDir);
    expect(project?.options.moduleResolution).toBe(ts.ModuleResolutionKind.Bundler);
    expect(project?.options.module).toBe(ts.ModuleKind.ESNext);
  });

  it("sets jsx when the repo has JSX files", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x" }));
    write(tmpDir, "src/App.jsx", "export function App() { return <div />; }");
    setupTsconfig(tmpDir);
    const project = loadCheckProject(tmpDir);
    expect(project?.options.jsx).toBe(ts.JsxEmit.ReactJSX);
  });

  it("leaves jsx unset when the repo has no JSX files", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x" }));
    write(tmpDir, "src/index.js", "export const x = 1;");
    setupTsconfig(tmpDir);
    const project = loadCheckProject(tmpDir);
    expect(project?.options.jsx).toBeUndefined();
  });
});

describe("setupTsconfig: extends an existing tsconfig instead of overwriting it", () => {
  it("keeps tsconfig.json untouched and writes .lithify/tsconfig.check.json extending it", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x", type: "module" }));
    const original = JSON.stringify({
      compilerOptions: {
        target: "ES2020",
        paths: { "@/*": ["./src/*"] },
        baseUrl: ".",
      },
      include: ["src"],
    }, null, 2);
    write(tmpDir, "tsconfig.json", original);

    const result = setupTsconfig(tmpDir);
    expect(result.createdRootTsconfig).toBe(false);
    expect(result.extendsExisting).toBe("tsconfig.json");
    expect(result.configPath).toBe(path.join(tmpDir, ".lithify", "tsconfig.check.json"));

    // Original is byte-for-byte unchanged.
    expect(fs.readFileSync(path.join(tmpDir, "tsconfig.json"), "utf8")).toBe(original);

    const checkConfig = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".lithify", "tsconfig.check.json"), "utf8"),
    );
    expect(checkConfig.extends).toBe("../tsconfig.json");
    expect(checkConfig.compilerOptions.strict).toBe(true);
    expect(checkConfig.compilerOptions.allowJs).toBe(true);
    expect(checkConfig.compilerOptions.noEmit).toBe(true);
    // Existing include is inherited, not re-declared.
    expect(checkConfig.include).toBeUndefined();

    // The checker parses the extending config and keeps the repo's own options.
    const project = loadCheckProject(tmpDir);
    expect(project?.configPath).toBe(path.join(tmpDir, ".lithify", "tsconfig.check.json"));
    expect(project?.options.strict).toBe(true);
    expect(project?.options.paths?.["@/*"]).toEqual(["./src/*"]);
    expect(project?.options.target).toBe(ts.ScriptTarget.ES2020);
  });

  it("extends a jsconfig.json when that is what the repo has", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x" }));
    write(tmpDir, "jsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2019" } }));
    const result = setupTsconfig(tmpDir);
    expect(result.extendsExisting).toBe("jsconfig.json");
    const checkConfig = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".lithify", "tsconfig.check.json"), "utf8"),
    );
    expect(checkConfig.extends).toBe("../jsconfig.json");
    expect(fs.existsSync(path.join(tmpDir, "tsconfig.json"))).toBe(false);
  });

  it("adds root-level include globs when the existing config declares none", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x" }));
    write(tmpDir, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2020" } }));
    setupTsconfig(tmpDir);
    const checkConfig = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".lithify", "tsconfig.check.json"), "utf8"),
    );
    expect(checkConfig.include).toContain("../**/*.ts");
    expect(checkConfig.exclude).toContain("../node_modules");
  });
});

describe("planRename", () => {
  const plain = "export function add(a, b) { return a + b; }\n";
  const jsx = "export function App() { return <div className=\"x\">hi</div>; }\n";

  it(".js → .ts", () => {
    expect(planRename("src/lib/math.js", plain)).toEqual({
      ok: true,
      from: "src/lib/math.js",
      to: "src/lib/math.ts",
      extension: ".ts",
    });
  });

  it(".js containing JSX → .tsx", () => {
    const result = planRename("src/App.js", jsx);
    expect(result).toMatchObject({ ok: true, to: "src/App.tsx", extension: ".tsx" });
  });

  it(".jsx → .tsx (regardless of content)", () => {
    expect(planRename("src/components/Button.jsx", plain)).toMatchObject({
      ok: true,
      to: "src/components/Button.tsx",
      extension: ".tsx",
    });
  });

  it(".mjs → .mts and .cjs → .cts", () => {
    expect(planRename("src/helper.mjs", plain)).toMatchObject({ ok: true, to: "src/helper.mts", extension: ".mts" });
    expect(planRename("src/legacy.cjs", "module.exports = {};")).toMatchObject({
      ok: true,
      to: "src/legacy.cts",
      extension: ".cts",
    });
  });

  it("JSX in a .mjs or .cjs file is needs-human, not a rename", () => {
    const mjs = planRename("src/App.mjs", jsx);
    expect(mjs).toMatchObject({ ok: false, reason: "jsx-in-module-file" });
    const cjs = planRename("src/App.cjs", jsx);
    expect(cjs).toMatchObject({ ok: false, reason: "jsx-in-module-file" });
  });

  it("containsJsx only detects real JSX", () => {
    expect(containsJsx("a.tsx", jsx)).toBe(true);
    expect(containsJsx("a.js", plain)).toBe(false);
    expect(containsJsx("a.js", 'const s = "<div>"; // not jsx')).toBe(false);
  });
});

describe("escape-hatch detection", () => {
  it("detects `any` as a type", () => {
    const hatches = findEscapeHatches("a.ts", "export function f(x: any) { return x; }\n");
    expect(hatches.map((h) => h.kind)).toEqual(["any"]);
    expect(hatches[0]).toMatchObject({ line: 1, column: 22 });
  });

  it("detects `as any` once, as as-any (not again as any)", () => {
    const hatches = findEscapeHatches("a.ts", "export const y = (x as unknown) as any;\n");
    expect(hatches.map((h) => h.kind)).toEqual(["as-any"]);
  });

  it("detects `as unknown as` once", () => {
    const hatches = findEscapeHatches("a.ts", "export const z = x as unknown as string;\n");
    expect(hatches.map((h) => h.kind)).toEqual(["as-unknown-as"]);
  });

  it("detects @ts-ignore, @ts-expect-error and @ts-nocheck in comments", () => {
    const source = [
      "// @ts-ignore",
      "export const a: number = 'x';",
      "// @ts-expect-error",
      "export const b: number = 'y';",
      "/* @ts-nocheck */",
      "export const c = 1;",
    ].join("\n");
    const kinds = findEscapeHatches("a.ts", source).map((h) => h.kind);
    expect(kinds).toEqual(["ts-ignore", "ts-expect-error", "ts-nocheck"]);
  });

  it('does NOT count the word "any" in comments or strings', () => {
    const source = [
      "// any value is fine here",
      "/* this is not any type, it's a comment */",
      "/** @type {any} */",
      'export const s = "any";',
      "export const t = `any`;",
      "export const many = 1;",
      "export const company = 'anywhere';",
    ].join("\n");
    expect(findEscapeHatches("a.ts", source)).toEqual([]);
  });

  it("counts multiple hatches in one file", () => {
    const source = [
      "export function f(x: any): any {",
      "  return x as any;",
      "}",
      "// @ts-ignore",
      "export const g = 1;",
    ].join("\n");
    expect(findEscapeHatches("a.ts", source).map((h) => h.kind)).toEqual([
      "any",
      "any",
      "as-any",
      "ts-ignore",
    ]);
  });

  it("strictnessScore is 100 with zero hatches and drops with each hatch", () => {
    expect(strictnessScore(0)).toBe(100);
    expect(strictnessScore(1)).toBe(75);
    expect(strictnessScore(2)).toBe(50);
    expect(strictnessScore(10)).toBe(0);
  });
});

describe("checker", () => {
  function makeRepo(files: Record<string, string>): void {
    write(tmpDir, "package.json", JSON.stringify({ name: "check-fixture", type: "module" }));
    for (const [rel, content] of Object.entries(files)) write(tmpDir, rel, content);
    setupTsconfig(tmpDir);
  }

  it("passes a clean strict TypeScript file", () => {
    makeRepo({
      "src/clean.ts": "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    });
    const result = checkFile(tmpDir, "src/clean.ts");
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.escapeHatchCount).toBe(0);
    expect(result.strictnessScore).toBe(100);
    expect(result.checkedFiles).toEqual(["src/clean.ts"]);
  });

  it("catches a type error in the changed file", () => {
    makeRepo({
      "src/bad.ts": 'export const n: number = "not a number";\n',
    });
    const result = checkFile(tmpDir, "src/bad.ts");
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ file: "src/bad.ts", line: 1, code: 2322 });
  });

  it("runs in strict mode (implicit any is an error)", () => {
    makeRepo({
      "src/implicit.ts": "export function f(x) {\n  return x;\n}\n",
    });
    const result = checkFile(tmpDir, "src/implicit.ts");
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 7006 && d.file === "src/implicit.ts")).toBe(true);
  });

  it("catches an error that appears ONLY in a file importing the changed file", () => {
    makeRepo({
      "src/a.ts": 'export const value: string = "hi";\n',
      "src/b.ts": 'import { value } from "./a.js";\nexport const n: number = value;\n',
      "src/unrelated.ts": "export const u = 1;\n",
    });
    const result = checkFiles(tmpDir, ["src/a.ts"]);
    expect(result.ok).toBe(false);
    // The changed file itself is clean; the error is in its importer.
    expect(result.diagnostics.every((d) => d.file !== "src/a.ts")).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ file: "src/b.ts", code: 2322 });
    expect(result.checkedFiles).toEqual(["src/a.ts", "src/b.ts"]);
    expect(result.checkedFiles).not.toContain("src/unrelated.ts");
  });

  it("fails a file with any escape hatch even with zero compiler errors", () => {
    makeRepo({
      "src/hatch.ts": "export function f(x: any) {\n  return x;\n}\n",
    });
    const result = checkFile(tmpDir, "src/hatch.ts");
    expect(result.diagnostics).toEqual([]);
    expect(result.escapeHatchCount).toBe(1);
    expect(result.escapeHatches[0]!.kind).toBe("any");
    expect(result.ok).toBe(false);
    expect(result.strictnessScore).toBe(75);
  });

  it('passes when "any" appears only in a comment or string', () => {
    makeRepo({
      "src/note.ts": '// any\n/** @type {any} */\nexport const s = "any";\n',
    });
    const result = checkFile(tmpDir, "src/note.ts");
    expect(result.ok).toBe(true);
    expect(result.escapeHatchCount).toBe(0);
  });

  it("reports both compiler errors and escape hatches", () => {
    makeRepo({
      "src/both.ts": [
        "// @ts-ignore",
        'export const a: number = "suppressed by ts-ignore";',
        'export const b: number = "a real type error";',
        "export const c = 1 as any;",
      ].join("\n"),
    });
    const result = checkFile(tmpDir, "src/both.ts");
    expect(result.ok).toBe(false);
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(result.escapeHatches.map((h) => h.kind).sort()).toEqual(["as-any", "ts-ignore"]);
    expect(result.strictnessScore).toBe(50);
  });

  it("works with an existing repo tsconfig that is extended, not overwritten", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x", type: "module" }));
    write(
      tmpDir,
      "tsconfig.json",
      JSON.stringify({ compilerOptions: { strict: false }, include: ["src"] }),
    );
    write(tmpDir, "src/bad.ts", 'export const n: number = "x";\n');
    setupTsconfig(tmpDir);
    const result = checkFile(tmpDir, "src/bad.ts");
    // The check config layers strict: true over the repo's strict: false.
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]?.code).toBe(2322);
  });
});
