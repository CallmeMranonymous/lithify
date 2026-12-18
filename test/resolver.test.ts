import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildImportGraph } from "../src/scan/importGraph.ts";
import { createResolver, resolvePackageImport } from "../src/scan/resolver.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-resolver-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function write(rel: string, content = ""): void {
  const abs = path.join(tmpDir, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function resolveIn(repoRoot: string, from: string, specifier: string, known: string[]) {
  return createResolver(repoRoot, new Set(known)).resolve(from, specifier);
}

describe("ts.resolveModuleName-based resolution", () => {
  it('"./user.service" resolves to user.service.js, never user.js', () => {
    write("package.json", JSON.stringify({ type: "module" }));
    write("src/user.js", "export const x = 1;");
    write("src/user.service.js", "export const x = 2;");
    const known = ["src/user.js", "src/user.service.js"];
    expect(resolveIn(tmpDir, "src/app.js", "./user.service", known)).toEqual({
      kind: "local",
      path: "src/user.service.js",
    });
  });

  it('"./style.css" is an asset and never resolves to style.js', () => {
    write("src/style.css", "body {}");
    write("src/style.js", "export default {};");
    const known = ["src/style.js"];
    expect(resolveIn(tmpDir, "src/app.js", "./style.css", known)).toEqual({
      kind: "asset",
      extension: ".css",
    });
  });

  it('"./lib/" resolves to lib/index.js', () => {
    write("src/lib/index.js", "export const lib = true;");
    expect(resolveIn(tmpDir, "src/app.js", "./lib/", ["src/lib/index.js"])).toEqual({
      kind: "local",
      path: "src/lib/index.js",
    });
  });

  it('"./" resolves to the current directory index file', () => {
    write("src/pages/index.jsx", "export default function Page() {}");
    expect(resolveIn(tmpDir, "src/pages/Home.jsx", "./", ["src/pages/index.jsx"])).toEqual({
      kind: "local",
      path: "src/pages/index.jsx",
    });
  });

  it('".." resolves to the parent directory index file', () => {
    write("src/index.js", "export const root = true;");
    expect(resolveIn(tmpDir, "src/pages/Home.jsx", "..", ["src/index.js"])).toEqual({
      kind: "local",
      path: "src/index.js",
    });
  });

  it("extensionless .mjs and .cjs files resolve via the fallback", () => {
    write("src/helper.mjs", "export const h = 1;");
    write("src/legacy.cjs", "module.exports = {};");
    const known = ["src/helper.mjs", "src/legacy.cjs"];
    expect(resolveIn(tmpDir, "src/app.js", "./helper", known)).toEqual({
      kind: "local",
      path: "src/helper.mjs",
    });
    expect(resolveIn(tmpDir, "src/app.js", "./legacy", known)).toEqual({
      kind: "local",
      path: "src/legacy.cjs",
    });
  });

  it("resolves tsconfig paths aliases (@/lib/util) to local edges", () => {
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@/*": ["src/*"] },
        },
      }),
    );
    write("src/lib/util.js", "export const u = 1;");
    const resolver = createResolver(tmpDir, new Set(["src/lib/util.js", "src/app.js"]));
    expect(resolver.resolve("src/app.js", "@/lib/util")).toEqual({
      kind: "local",
      path: "src/lib/util.js",
    });
    // And through the graph builder.
    const graph = buildImportGraph(tmpDir, [
      { path: "src/app.js", specifiers: ["@/lib/util"] },
      { path: "src/lib/util.js", specifiers: [] },
    ]);
    expect([...(graph.edges.get("src/app.js") ?? [])]).toEqual(["src/lib/util.js"]);
    expect(graph.unresolved).toEqual([]);
  });

  it('resolves package.json "imports" specifiers (#lib/util.js) to local edges', () => {
    write(
      "package.json",
      JSON.stringify({
        type: "module",
        imports: { "#lib/*": "./src/lib/*", "#config": "./src/config.js" },
      }),
    );
    write("src/lib/util.js", "export const u = 1;");
    write("src/config.js", "export const c = 1;");
    const known = ["src/lib/util.js", "src/config.js", "src/app.js"];

    const graph = buildImportGraph(tmpDir, [
      { path: "src/app.js", specifiers: ["#lib/util.js", "#config"] },
      { path: "src/lib/util.js", specifiers: [] },
      { path: "src/config.js", specifiers: [] },
    ]);
    expect([...(graph.edges.get("src/app.js") ?? [])].sort()).toEqual([
      "src/config.js",
      "src/lib/util.js",
    ]);
    expect(graph.unresolved).toEqual([]);

    // Direct resolver check as well.
    expect(resolveIn(tmpDir, "src/app.js", "#lib/util.js", known)).toEqual({
      kind: "local",
      path: "src/lib/util.js",
    });
  });

  it("keeps package imports as package (never unresolved)", () => {
    const resolver = createResolver(tmpDir, new Set(["src/app.js"]));
    expect(resolver.resolve("src/app.js", "react")).toEqual({ kind: "package" });
    expect(resolver.resolve("src/app.js", "node:fs")).toEqual({ kind: "package" });
    expect(resolver.resolve("src/app.js", "lodash/fp")).toEqual({ kind: "package" });
  });

  it("classifies images and JSON imports as assets, not errors", () => {
    const resolver = createResolver(tmpDir, new Set(["src/app.js"]));
    expect(resolver.resolve("src/app.js", "./logo.svg")).toEqual({
      kind: "asset",
      extension: ".svg",
    });
    expect(resolver.resolve("src/app.js", "./data.json")).toEqual({
      kind: "asset",
      extension: ".json",
    });
    // Vite query suffixes are stripped before classification.
    expect(resolver.resolve("src/app.js", "./style.css?raw")).toEqual({
      kind: "asset",
      extension: ".css",
    });
  });

  it("reports a genuinely missing relative import as unresolved", () => {
    const resolver = createResolver(tmpDir, new Set(["src/app.js"]));
    expect(resolver.resolve("src/app.js", "./missing")).toEqual({ kind: "unresolved" });
  });

  it("handles a bundler-style repo (Vite) via Bundler resolution", () => {
    write("package.json", JSON.stringify({ dependencies: { vite: "^5.0.0" } }));
    write("src/util.js", "export const u = 1;");
    const resolver = createResolver(tmpDir, new Set(["src/util.js", "src/app.js"]));
    // Extensionless relative import works without a tsconfig in Bundler mode.
    expect(resolver.resolve("src/app.js", "./util")).toEqual({
      kind: "local",
      path: "src/util.js",
    });
  });
});

describe("resolvePackageImport", () => {
  const known = new Set(["src/lib/util.js"]);

  it("matches exact entries and single-star patterns", () => {
    const imports = { "#lib/*": "./src/lib/*", "#one": "./src/lib/util.js" };
    expect(resolvePackageImport(imports, "#lib/util.js", known)).toBe("src/lib/util.js");
    expect(resolvePackageImport(imports, "#one", known)).toBe("src/lib/util.js");
  });

  it("returns undefined for unknown or non-local targets", () => {
    expect(resolvePackageImport({ "#x": "some-package" }, "#x", known)).toBeUndefined();
    expect(resolvePackageImport(undefined, "#x", known)).toBeUndefined();
  });
});
