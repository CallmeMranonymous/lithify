import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckService, checkFile, checkFiles, checkProject } from "../src/check/checker.ts";
import type { CheckResult } from "../src/check/checker.ts";
import { findEscapeHatches, strictnessScore } from "../src/check/escapeHatches.ts";
import type { EscapeHatchKind } from "../src/check/escapeHatches.ts";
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
    // The check config uses at least ES2022 without editing the repo's config.
    expect(checkConfig.compilerOptions.target).toBe("ES2022");
    // Existing include is inherited, not re-declared.
    expect(checkConfig.include).toBeUndefined();

    // The checker parses the extending config and keeps the repo's own options.
    const project = loadCheckProject(tmpDir);
    expect(project?.configPath).toBe(path.join(tmpDir, ".lithify", "tsconfig.check.json"));
    expect(project?.options.strict).toBe(true);
    expect(project?.options.paths?.["@/*"]).toEqual(["./src/*"]);
    expect(project?.options.target).toBe(ts.ScriptTarget.ES2022);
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
    expect(checkConfig.compilerOptions.target).toBe("ES2022");
    expect(fs.existsSync(path.join(tmpDir, "tsconfig.json"))).toBe(false);
    // The repo's own jsconfig.json was not edited.
    expect(JSON.parse(fs.readFileSync(path.join(tmpDir, "jsconfig.json"), "utf8"))).toEqual({
      compilerOptions: { target: "ES2019" },
    });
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

describe("escape-hatch regressions: assertion chains and comment trivia", () => {
  it("catches (x as unknown) as T with any nesting of parentheses", () => {
    const cases = [
      "export const a = (x as unknown) as string;",
      "export const b = ((x as unknown)) as string;",
      "export const c = (((x as unknown))) as string;",
    ];
    for (const source of cases) {
      const hatches = findEscapeHatches("a.ts", source);
      expect(hatches.map((h) => h.kind), source).toEqual(["as-unknown-as"]);
    }
  });

  it("catches <T><unknown>x (angle-bracket assertions) including parenthesised forms", () => {
    const cases = [
      "export const a = <string><unknown>x;",
      "export const b = (<unknown>x) as string;",
      "export const c = ((<unknown>x)) as string;",
    ];
    for (const source of cases) {
      const hatches = findEscapeHatches("a.ts", source);
      expect(hatches.map((h) => h.kind), source).toEqual(["as-unknown-as"]);
    }
  });

  it("still reports a real directive after a template substitution (raw scanner lost its place there)", () => {
    const source = [
      "const b = 1;",
      "const s = `a ${b} c`;",
      "// @ts-ignore",
      "export const d = 1;",
    ].join("\n");
    const hatches = findEscapeHatches("a.ts", source);
    expect(hatches.map((h) => h.kind)).toEqual(["ts-ignore"]);
    expect(hatches[0]!.line).toBe(3);
  });

  it("still reports a real directive after a backtick in JSX text", () => {
    const source = [
      "export const e = <div>`weird text`</div>;",
      "// @ts-expect-error",
      "export const f = 1;",
    ].join("\n");
    const hatches = findEscapeHatches("a.tsx", source);
    expect(hatches.map((h) => h.kind)).toEqual(["ts-expect-error"]);
    expect(hatches[0]!.line).toBe(2);
  });

  it("does not count directive text inside strings or template literals", () => {
    const source = [
      "export const s = '// @ts-ignore';",
      "export const t = `// @ts-expect-error`;",
      "export const u = '/* @ts-nocheck */';",
      "const fake = `x ${'// @ts-ignore'} y`;",
    ].join("\n");
    expect(findEscapeHatches("a.ts", source)).toEqual([]);
  });

  it("finds directives that only attach to token trivia: .method(), else, commas, ), /> and {/* */} in JSX", () => {
    const cases: Array<{ label: string; fileName: string; source: string; kind: EscapeHatchKind }> = [
      {
        label: "before .method()",
        fileName: "a.ts",
        source: 'declare const obj: { m(): void };\nobj\n  // @ts-ignore\n  .m();\n',
        kind: "ts-ignore",
      },
      {
        label: "before else",
        fileName: "a.ts",
        source: 'declare function f(): void;\nif (f() === undefined) {\n  f();\n} else {\n  f();\n}\n// @ts-expect-error\nelse {\n  f();\n}\n',
        kind: "ts-expect-error",
      },
      {
        label: "after a comma (comma token trailing trivia)",
        fileName: "a.ts",
        source: 'declare function g(a: number, b: number): void;\ng(1, // @ts-ignore\n  2);\n',
        kind: "ts-ignore",
      },
      {
        label: "before )",
        fileName: "a.ts",
        source: 'declare function g(a: number): void;\ng(1\n  // @ts-ignore\n);\n',
        kind: "ts-ignore",
      },
      {
        label: "before /> in JSX",
        fileName: "a.tsx",
        source: 'export const el = <div data-x="1"\n  // @ts-ignore\n/>;\n',
        kind: "ts-ignore",
      },
      {
        label: "as {/* @ts-ignore */} inside JSX",
        fileName: "a.tsx",
        source: 'export const ui = (\n  <div>\n    {/* @ts-ignore */}\n  </div>\n);\n',
        kind: "ts-ignore",
      },
    ];
    for (const { label, fileName, source, kind } of cases) {
      const kinds = findEscapeHatches(fileName, source).map((h) => h.kind);
      expect(kinds, label).toEqual([kind]);
    }
  });

  it("counts a bodyless declare module as an escape hatch", () => {
    // Shorthand ambient module: every import from it is implicitly any.
    expect(findEscapeHatches("a.ts", 'declare module "legacy-lib";\n').map((h) => h.kind)).toEqual([
      "declare-module",
    ]);
    // A real (bodied) ambient module declaration is fine.
    expect(
      findEscapeHatches("a.ts", 'declare module "legacy-lib" {\n  export const version: string;\n}\n'),
    ).toEqual([]);
  });

  it("collects comments only once (leading and trailing trivia deduped)", () => {
    const source = [
      "// header comment",
      "export const a = 1; // trailing",
      "// @ts-nocheck",
    ].join("\n");
    const kinds = findEscapeHatches("a.ts", source).map((h) => h.kind);
    expect(kinds).toEqual(["ts-nocheck"]);
  });
});

describe("checker regressions", () => {
  function makeRepo(files: Record<string, string>): void {
    write(tmpDir, "package.json", JSON.stringify({ name: "x", type: "module" }));
    for (const [rel, content] of Object.entries(files)) write(tmpDir, rel, content);
    setupTsconfig(tmpDir);
  }

  it("never passes a changed file that is missing on disk", () => {
    makeRepo({ "src/real.ts": "export const a = 1;\n" });
    const result = checkFile(tmpDir, "src/ghost.ts");
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ file: "src/ghost.ts", code: 9001 });
    expect(result.diagnostics[0]!.message).toContain("not found on disk");
  });

  it("fails a changed file that exists but is absent from the program", () => {
    makeRepo({ "src/app.js": "export const a = 1;\n" });
    // A file that exists but the config's include does not cover it at all
    // and that is itself the only changed file: it is always added to the
    // root names, so this file IS checked. To hit the "absent from program"
    // branch, check a file the host cannot even read as a script.
    const weird = path.join(tmpDir, "src", "weird.ts");
    fs.writeFileSync(weird, "export const w = 1;\n");
    // Simulate a file excluded everywhere: check via a path casing trick is
    // unreliable; instead check a directory-like entry.
    const dirPath = path.join(tmpDir, "src", "not-a-file.ts");
    fs.mkdirSync(dirPath, { recursive: true }); // exists, but is a directory
    const result = checkFile(tmpDir, "src/not-a-file.ts");
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.message.includes("not part of the TypeScript program"))).toBe(
      true,
    );
  });

  it("always adds changed files to the program's root names, even when the repo config's include only matches *.js", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x", type: "module" }));
    write(tmpDir, "tsconfig.json", JSON.stringify({ compilerOptions: {}, include: ["src/**/*.js"] }));
    write(tmpDir, "src/old.js", "export const old = 1;\n");
    write(tmpDir, "src/migrated.ts", 'export const bad: number = "no";\n');
    setupTsconfig(tmpDir);
    // The repo config's include only matches *.js, but the .ts file must
    // still be checked: clean file passes, broken file fails.
    write(tmpDir, "src/clean.ts", "export const good: number = 1;\n");
    const clean = checkFile(tmpDir, "src/clean.ts");
    expect(clean.ok).toBe(true);
    expect(clean.checkedFiles).toContain("src/clean.ts");
    const bad = checkFile(tmpDir, "src/migrated.ts");
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics).toHaveLength(1);
    expect(bad.diagnostics[0]).toMatchObject({ file: "src/migrated.ts", code: 2322 });
  });

  it("enforces the full strictness family in code, even when the repo config disables members", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x", type: "module" }));
    write(
      tmpDir,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noImplicitAny: false,
          strictNullChecks: false,
          strictFunctionTypes: false,
          strictBindCallApply: false,
          strictPropertyInitialization: false,
          noImplicitThis: false,
          useUnknownInCatchVariables: false,
          alwaysStrict: false,
        },
      }),
    );
    setupTsconfig(tmpDir);
    // strictNullChecks disabled in the repo config: still enforced.
    write(
      tmpDir,
      "src/nulls.ts",
      "export const n: number | null = null;\nexport const m: number = n;\n",
    );
    const nulls = checkFile(tmpDir, "src/nulls.ts");
    expect(nulls.ok).toBe(false);
    expect(nulls.diagnostics.some((d) => d.code === 2322 || d.code === 18047)).toBe(true);
    // noImplicitAny disabled in the repo config: still enforced.
    write(tmpDir, "src/implicit.ts", "export function f(x) {\n  return x;\n}\n");
    const implicit = checkFile(tmpDir, "src/implicit.ts");
    expect(implicit.ok).toBe(false);
    expect(implicit.diagnostics.some((d) => d.code === 7006)).toBe(true);
  });

  it("checkProject catches errors two imports away that direct-importer checks miss", () => {
    makeRepo({
      // a is the changed file; the error only surfaces in c, two hops away.
      "src/a.ts": 'export function f(): string {\n  return "hi";\n}\n',
      "src/b.ts": 'import { f } from "./a.js";\nexport const g = f;\n',
      "src/c.ts": 'import { g } from "./b.js";\nexport const n: number = g();\n',
    });
    // Direct-importer check of a: b imports a, b is clean, the error in c
    // is invisible. This is exactly why a run must not claim success from it.
    const direct = checkFile(tmpDir, "src/a.ts");
    expect(direct.ok).toBe(true);
    // Whole-project check over the migrated files sees it.
    const project = checkProject(tmpDir, ["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(project.ok).toBe(false);
    expect(project.diagnostics).toHaveLength(1);
    expect(project.diagnostics[0]).toMatchObject({ file: "src/c.ts", code: 2322 });
    expect(project.checkedFiles).toContain("src/a.ts");
    expect(project.checkedFiles).toContain("src/c.ts");
    // And it passes once the two-hops-away error is fixed.
    write(tmpDir, "src/c.ts", 'import { g } from "./b.js";\nexport const s: string = g();\n');
    const fixed = checkProject(tmpDir, ["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(fixed.ok).toBe(true);
  });

  it("does not duplicate diagnostics when one changed file imports another", () => {
    makeRepo({
      "src/a.ts": 'export const value: string = "hi";\n',
      "src/b.ts": 'import { value } from "./a.js";\nexport const n: number = value;\n',
    });
    const result = checkFiles(tmpDir, ["src/a.ts", "src/b.ts"]);
    expect(result.checkedFiles).toEqual(["src/a.ts", "src/b.ts"]); // no duplicates
    expect(result.diagnostics).toHaveLength(1); // the error in b, once
    expect(result.diagnostics[0]).toMatchObject({ file: "src/b.ts", code: 2322 });
  });

  it("reads each source file at most once per run (counted, not timed)", () => {
    makeRepo({
      "src/a.ts": 'export const a: string = "a";\n',
      "src/b.ts": "export const b: number = 1;\n",
      "src/c.ts": 'import { a } from "./a.js";\nexport const ca: number = a.length;\n',
      "src/d.ts": 'import { b } from "./b.js";\nexport const db: number = b + 1;\n',
    });
    const reads = new Map<string, number>();
    const service = new CheckService(tmpDir, {
      readFile: (file) => {
        const rel = path.relative(tmpDir, file).split(path.sep).join("/");
        if (rel.startsWith("src/")) reads.set(rel, (reads.get(rel) ?? 0) + 1);
        return fs.readFileSync(file, "utf8");
      },
    });
    try {
      // Checks a and b plus their importers c and d — four files get checked,
      // hashed and snapshotted, but each must be READ only once.
      service.checkFiles(["src/a.ts", "src/b.ts"]);
      expect([...reads.entries()].sort()).toEqual([
        ["src/a.ts", 1],
        ["src/b.ts", 1],
        ["src/c.ts", 1],
        ["src/d.ts", 1],
      ]);

      // A second run with no changes reads nothing again (mtime+size cache).
      const afterFirst = new Map(reads);
      service.checkFiles(["src/a.ts", "src/b.ts"]);
      for (const [rel, count] of reads) {
        expect(count - (afterFirst.get(rel) ?? 0), rel).toBe(0);
      }
    } finally {
      service.dispose();
    }
  });

  it("forces checkJs off: errors in unmigrated JavaScript never fail a migrated file", () => {
    makeRepo({
      // Unmigrated JS with a JSDoc type that is simply wrong. Under checkJs
      // this is a semantic error in bad.js; it must not fail the migrated file.
      "src/bad.js": '/** @type {number} */\nexport const x = "not a number";\n',
      "src/uses.ts": 'import { x } from "./bad.js";\nexport const n: number = x;\n',
    });
    const result = checkFile(tmpDir, "src/uses.ts");
    expect(result.ok).toBe(true);
    expect(result.diagnostics.filter((d) => d.file === "src/bad.js")).toEqual([]);
  });
});

describe("CheckService: long-lived language service", () => {
  function makeRepo(files: Record<string, string>): void {
    write(tmpDir, "package.json", JSON.stringify({ name: "x", type: "module" }));
    for (const [rel, content] of Object.entries(files)) write(tmpDir, rel, content);
    setupTsconfig(tmpDir);
  }

  it("gives the same results as one-shot checks and picks up edits, additions and deletions", () => {
    makeRepo({
      "src/a.ts": 'export const value: string = "hi";\n',
      "src/b.ts": 'import { value } from "./a.js";\nexport const n: number = value;\n',
    });
    const service = new CheckService(tmpDir);
    try {
      const first = service.checkFiles(["src/a.ts"]);
      expect(first).toEqual(checkFiles(tmpDir, ["src/a.ts"]));

      // Edit: fix b; the service must see the new content (no stale AST).
      write(tmpDir, "src/b.ts", 'import { value } from "./a.js";\nexport const s: string = value;\n');
      const second = service.checkFiles(["src/a.ts"]);
      expect(second.ok).toBe(true);
      expect(second).toEqual(checkFiles(tmpDir, ["src/a.ts"]));

      // Addition: a brand-new .ts file is picked up (the rename case).
      write(tmpDir, "src/c.ts", 'import { s } from "./b.js";\nexport const bad: number = s;\n');
      const third = service.checkProject(["src/a.ts", "src/b.ts", "src/c.ts"]);
      expect(third.ok).toBe(false);
      expect(third.diagnostics[0]).toMatchObject({ file: "src/c.ts", code: 2322 });

      // Deletion: c removed, project passes again.
      fs.rmSync(path.join(tmpDir, "src", "c.ts"));
      const fourth = service.checkProject(["src/a.ts", "src/b.ts"]);
      expect(fourth.ok).toBe(true);
    } finally {
      service.dispose();
    }
  });

  it("reuses unchanged files across repeated checks (measured, with the cold number reported)", () => {
    // A repo with a bit of weight: the fixture's lib cluster as strict TS.
    const files: Record<string, string> = {};
    for (let i = 0; i < 8; i++) {
      files[`src/lib/mod${i}.ts`] = [
        `import { helper${(i + 7) % 8} } from "./mod${(i + 7) % 8}.js";`,
        `export function helper${i}(x: number): number {`,
        `  return x + ${i} + helper${(i + 7) % 8}(x);`,
        `}`,
      ].join("\n");
    }
    files["src/app.ts"] = 'import { helper0 } from "./lib/mod0.js";\nexport const run = (n: number) => helper0(n);\n';
    makeRepo(files);
    const changed = ["src/app.ts"];

    // Cold: a one-shot check builds the whole program.
    const coldStart = performance.now();
    const cold = checkFiles(tmpDir, changed);
    const coldMs = performance.now() - coldStart;
    expect(cold.ok).toBe(true);

    // Warm: repeated checks through one long-lived service.
    const service = new CheckService(tmpDir);
    try {
      const warmStart = performance.now();
      const first = service.checkFiles(changed);
      const firstMs = performance.now() - warmStart;

      const repeatStart = performance.now();
      const repeats = 3;
      let last: CheckResult = first;
      for (let i = 0; i < repeats; i++) last = service.checkFiles(changed);
      const repeatAvgMs = (performance.now() - repeatStart) / repeats;

      expect(last.ok).toBe(true);
      expect(last.diagnostics).toEqual([]);
      console.log(
        `[check-speed] cold one-shot: ${coldMs.toFixed(0)}ms; ` +
          `warm service first check: ${firstMs.toFixed(0)}ms; ` +
          `warm repeated checks: ${repeatAvgMs.toFixed(0)}ms each (avg of ${repeats})`,
      );
      // Reuse must actually pay off: repeated checks through the long-lived
      // service beat a fresh program build (the service's *first* check is
      // itself a cold build, so it is reported alongside, not compared).
      expect(repeatAvgMs).toBeLessThan(coldMs);
      expect(repeatAvgMs).toBeLessThan(firstMs);
    } finally {
      service.dispose();
    }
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
