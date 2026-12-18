import { describe, expect, it } from "vitest";
import { orderBatches } from "../src/graph/order.ts";
import { buildImportGraph, resolveSpecifier } from "../src/scan/importGraph.ts";
import { discoverSourceFiles } from "../src/scan/discover.ts";
import { analyzeSource } from "../src/scan/patterns.ts";
import fs from "node:fs";
import path from "node:path";

const FIXTURE = path.resolve("fixtures/demo-js");

function edgesOf(map: Record<string, string[]>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [k, v] of Object.entries(map)) out.set(k, new Set(v));
  return out;
}

function batchIndexByFile(batches: Array<{ depth: number; files: string[] }>): Map<string, number> {
  const index = new Map<string, number>();
  batches.forEach((batch, i) => {
    for (const file of batch.files) index.set(file, i);
  });
  return index;
}

describe("resolveSpecifier", () => {
  const paths = new Set([
    "src/lib/a.js",
    "src/lib/b.jsx",
    "src/lib/index.js",
    "src/lib/c.cjs",
  ]);

  it("resolves exact relative paths", () => {
    expect(resolveSpecifier("src/lib/a.js", "./b.jsx", paths)).toBe("src/lib/b.jsx");
    expect(resolveSpecifier("src/lib/a.js", "../lib/c.cjs", paths)).toBe("src/lib/c.cjs");
  });

  it("resolves extensionless imports and index files", () => {
    expect(resolveSpecifier("src/lib/a.js", "./b", paths)).toBe("src/lib/b.jsx");
    expect(resolveSpecifier("src/lib/a.js", "./c", paths)).toBe("src/lib/c.cjs");
    expect(resolveSpecifier("src/lib/a.js", ".", paths)).toBe("src/lib/index.js");
  });

  it("resolves bundler-style extension swaps (.js specifier to a .jsx file)", () => {
    expect(resolveSpecifier("src/lib/a.js", "./b.js", paths)).toBe("src/lib/b.jsx");
  });

  it("returns undefined for unknown files", () => {
    expect(resolveSpecifier("src/lib/a.js", "./missing.js", paths)).toBeUndefined();
  });
});

describe("buildImportGraph", () => {
  it("ignores package imports and keeps local edges", () => {
    const graph = buildImportGraph([
      { path: "src/a.js", specifiers: ["./b.js", "react", "node:fs"] },
      { path: "src/b.js", specifiers: [] },
    ]);
    expect([...(graph.edges.get("src/a.js") ?? [])]).toEqual(["src/b.js"]);
    expect([...(graph.edges.get("src/b.js") ?? [])]).toEqual([]);
    expect(graph.unresolved).toEqual([]);
  });

  it("records unresolved relative imports instead of guessing", () => {
    const graph = buildImportGraph([
      { path: "src/a.js", specifiers: ["./ghost.js"] },
    ]);
    expect(graph.unresolved).toEqual([{ from: "src/a.js", specifier: "./ghost.js" }]);
    expect([...(graph.edges.get("src/a.js") ?? [])]).toEqual([]);
  });

  it("never creates self-edges", () => {
    const graph = buildImportGraph([
      { path: "src/a.js", specifiers: ["./a.js"] },
    ]);
    expect([...(graph.edges.get("src/a.js") ?? [])]).toEqual([]);
  });

  it("builds the fixture graph: cycle edges and real dependencies", () => {
    const paths = discoverSourceFiles(FIXTURE);
    const inputs = paths.map((p) => ({
      path: p,
      specifiers: analyzeSource(p, fs.readFileSync(path.join(FIXTURE, p), "utf8")).specifiers,
    }));
    const graph = buildImportGraph(inputs);

    expect(graph.unresolved).toEqual([]);
    expect([...(graph.edges.get("src/lib/cycle-a.js") ?? [])]).toEqual(["src/lib/cycle-b.js"]);
    expect([...(graph.edges.get("src/lib/cycle-b.js") ?? [])]).toEqual(["src/lib/cycle-a.js"]);
    expect([...(graph.edges.get("src/api/client.js") ?? [])].sort()).toEqual([
      "src/api/config.js",
      "src/lib/events.js",
    ]);
    // CommonJS require() of a relative path is an edge too.
    expect([...(graph.edges.get("src/index.js") ?? [])].sort()).toEqual([
      "src/legacy/logger.cjs",
      "src/lib/storage.js",
      "src/pages/About.jsx",
      "src/pages/Home.jsx",
    ]);
  });
});

describe("orderBatches", () => {
  it("orders a chain so dependencies come first", () => {
    const { batches, cycles } = orderBatches(
      edgesOf({ a: ["b"], b: ["c"], c: [] }),
    );
    expect(cycles).toEqual([]);
    expect(batches).toEqual([
      { depth: 0, files: ["c"] },
      { depth: 1, files: ["b"] },
      { depth: 2, files: ["a"] },
    ]);
  });

  it("uses longest-path depth in a diamond", () => {
    // d -> b -> a, d -> c -> a
    const { batches } = orderBatches(
      edgesOf({ d: ["b", "c"], b: ["a"], c: ["a"], a: [] }),
    );
    expect(batches).toEqual([
      { depth: 0, files: ["a"] },
      { depth: 1, files: ["b", "c"] },
      { depth: 2, files: ["d"] },
    ]);
  });

  it("puts a cycle's files in one batch", () => {
    const { batches, cycles } = orderBatches(
      edgesOf({ x: ["y"], y: ["x"], z: ["x"] }),
    );
    expect(cycles).toEqual([["x", "y"]]);
    // x and y share a batch; z (which imports the cycle) is later.
    const index = batchIndexByFile(batches);
    expect(index.get("x")).toBe(index.get("y"));
    expect(index.get("z")!).toBeGreaterThan(index.get("x")!);
  });

  it("handles a cycle with an external dependency", () => {
    // p <-> q, p -> r (leaf). r must come before the p/q batch.
    const { batches, cycles } = orderBatches(
      edgesOf({ p: ["q", "r"], q: ["p"], r: [] }),
    );
    expect(cycles).toEqual([["p", "q"]]);
    const index = batchIndexByFile(batches);
    expect(index.get("p")).toBe(index.get("q"));
    expect(index.get("r")!).toBeLessThan(index.get("p")!);
  });

  it("is deterministic and independent of insertion order", () => {
    const one = orderBatches(edgesOf({ b: ["a"], a: [], c: ["a"], d: ["b", "c"] }));
    const two = orderBatches(edgesOf({ d: ["c", "b"], c: ["a"], a: [], b: ["a"] }));
    expect(two).toEqual(one);
    // Same input twice gives identical output.
    expect(orderBatches(edgesOf({ b: ["a"], a: [], c: ["a"], d: ["b", "c"] }))).toEqual(one);
  });

  it("every edge points to a strictly earlier batch on the fixture", () => {
    const paths = discoverSourceFiles(FIXTURE);
    const inputs = paths.map((p) => ({
      path: p,
      specifiers: analyzeSource(p, fs.readFileSync(path.join(FIXTURE, p), "utf8")).specifiers,
    }));
    const graph = buildImportGraph(inputs);
    const { batches, cycles } = orderBatches(graph.edges);

    // cycle-a.js and cycle-b.js land in one batch.
    const cycleBatch = batches.find((b) => b.files.includes("src/lib/cycle-a.js"));
    expect(cycleBatch).toBeDefined();
    expect(cycleBatch!.files).toContain("src/lib/cycle-b.js");
    expect(cycles).toEqual([["src/lib/cycle-a.js", "src/lib/cycle-b.js"]]);

    // Every file appears exactly once.
    const all = batches.flatMap((b) => b.files);
    expect(all.sort()).toEqual([...paths].sort());

    // Every local import outside the cycle points to an earlier batch.
    const index = batchIndexByFile(batches);
    for (const [from, deps] of graph.edges) {
      for (const dep of deps) {
        const sameCycle =
          cycles.some((c) => c.includes(from) && c.includes(dep));
        if (sameCycle) {
          expect(index.get(dep)).toBe(index.get(from));
        } else {
          expect(index.get(dep)!).toBeLessThan(index.get(from)!);
        }
      }
    }
  });
});
