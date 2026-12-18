import fs from "node:fs";
import path from "node:path";
import ignore from "ignore";
import ts from "typescript";
import { orderBatches } from "../graph/order.ts";
import { discoverSourceFiles } from "./discover.ts";
import { buildImportGraph } from "./importGraph.ts";
import { analyzeSource } from "./patterns.ts";
import { isTestFile } from "./testFiles.ts";
import { PATTERN_KEYS, SCAN_DIR, SCAN_FILE } from "./types.ts";
import type { PatternKey, ScanFile, ScanResult, ScanStats } from "./types.ts";

export interface ScanOptions {
  /** Include test files in migration batches (config.migrateTests).
   *  Default false: tests stay in the scan and graph as the behaviour check. */
  migrateTests?: boolean;
  /** gitignore-style patterns for files that must never be migrated (build
   *  scripts, generated code). They stay in the scan and graph, like tests,
   *  but never enter a migration batch or the covering set. */
  exclude?: readonly string[];
}

/**
 * Scan a repo: discover JS source files, detect patterns, build the import
 * graph and order files into batches. Pure read — writes nothing.
 */
export function scanRepo(repoRoot: string, options: ScanOptions = {}): ScanResult {
  const migrateTests = options.migrateTests ?? false;
  const absRoot = path.resolve(repoRoot);
  const paths = discoverSourceFiles(absRoot);

  const sources = paths.map((relPath) => ({
    path: relPath,
    source: fs.readFileSync(path.join(absRoot, ...relPath.split("/")), "utf8"),
  }));
  const syntaxErrors = collectSyntaxErrors(
    absRoot,
    sources.map((s) => s.path),
  );

  const analyses = sources.map(({ path: relPath, source }) => ({
    path: relPath,
    lines: countLines(source),
    ...analyzeSource(relPath, source),
  }));

  const graph = buildImportGraph(
    absRoot,
    analyses.map((a) => ({ path: a.path, specifiers: a.specifiers })),
  );

  const isTest = new Map(paths.map((p) => [p, isTestFile(p)]));
  const excludeMatcher = ignore().add([...(options.exclude ?? [])]);
  const isExcluded = new Map(paths.map((p) => [p, excludeMatcher.ignores(p)]));
  const migratable = new Set(
    paths.filter((p) => (migrateTests || !isTest.get(p)) && !isExcluded.get(p)),
  );

  // Batches and cycles are computed over migratable files only. Test files
  // remain in the graph (imports / importedBy) but never enter a batch unless
  // migrateTests is on.
  const migratableEdges = new Map<string, Set<string>>();
  for (const [from, deps] of graph.edges) {
    if (!migratable.has(from)) continue;
    migratableEdges.set(from, new Set([...deps].filter((d) => migratable.has(d))));
  }
  const { batches, cycles } = orderBatches(migratableEdges);

  const dominantRoot = dominantTopSegment(paths);
  const importedBy = new Map<string, string[]>();
  for (const p of paths) importedBy.set(p, []);
  for (const [from, deps] of graph.edges) {
    for (const dep of deps) importedBy.get(dep)?.push(from);
  }

  const files: ScanFile[] = analyses.map((a) => ({
    path: a.path,
    lines: a.lines,
    cluster: clusterOf(a.path, dominantRoot),
    isTest: isTest.get(a.path) ?? false,
    excluded: isExcluded.get(a.path) ?? false,
    patterns: a.patterns,
    imports: [...(graph.edges.get(a.path) ?? [])].sort(),
    importedBy: [...(importedBy.get(a.path) ?? [])].sort(),
    syntaxErrors: syntaxErrors.get(a.path) ?? [],
  }));

  const patternCounts: Partial<Record<PatternKey, number>> = {};
  for (const key of PATTERN_KEYS) {
    const count = files.filter((f) => f.patterns.includes(key)).length;
    if (count > 0) patternCounts[key] = count;
  }

  let edgeCount = 0;
  for (const deps of graph.edges.values()) edgeCount += deps.size;

  const stats: ScanStats = {
    fileCount: files.length,
    edgeCount,
    cycles,
    patternCounts,
    testCount: files.filter((f) => f.isTest).length,
    syntaxErrorFiles: files.filter((f) => f.syntaxErrors.length > 0).map((f) => f.path),
  };

  return {
    repoRoot: absRoot,
    scannedAt: new Date().toISOString(),
    files,
    batches,
    unresolved: graph.unresolved,
    assetImports: graph.assetImports,
    stats,
  };
}

/** Write `.lithify/scan.json` inside the scanned repo. Returns its path. */
export function persistScan(result: ScanResult): string {
  const dir = path.join(result.repoRoot, SCAN_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SCAN_FILE);
  fs.writeFileSync(file, JSON.stringify(result, null, 2) + "\n", "utf8");
  return file;
}

/** Human-readable summary for `lithify scan`. */
export function formatScanSummary(result: ScanResult): string {
  const { stats, batches } = result;
  const lines: string[] = [];
  lines.push(`Scanned ${stats.fileCount} files, ${stats.edgeCount} local imports.`);

  lines.push("");
  lines.push(`Batches (${batches.length}):`);
  for (const batch of batches) {
    lines.push(`  depth ${batch.depth}: ${batch.files.length} file(s)`);
  }

  if (stats.testCount > 0) {
    lines.push("");
    lines.push(
      `Test files: ${stats.testCount} (kept out of migration batches; set migrateTests to include them)`,
    );
  }

  if (stats.cycles.length > 0) {
    lines.push("");
    lines.push(`Cycles (${stats.cycles.length}):`);
    for (const cycle of stats.cycles) {
      lines.push(`  ${cycle.join(" <-> ")}`);
    }
  }

  if (stats.syntaxErrorFiles.length > 0) {
    lines.push("");
    lines.push(`Syntax errors (${stats.syntaxErrorFiles.length} file(s)):`);
    for (const file of result.files) {
      for (const error of file.syntaxErrors) {
        lines.push(`  ${file.path}: ${error}`);
      }
    }
  }

  if (result.unresolved.length > 0) {
    lines.push("");
    lines.push(`Unresolved imports (${result.unresolved.length}):`);
    for (const ref of result.unresolved) {
      lines.push(`  ${ref.from} -> ${ref.specifier}`);
    }
  }

  if (result.assetImports.length > 0) {
    lines.push("");
    lines.push(`Asset imports (${result.assetImports.length}, not errors):`);
    for (const ref of result.assetImports) {
      lines.push(`  ${ref.from} -> ${ref.specifier}`);
    }
  }

  lines.push("");
  lines.push("Patterns:");
  for (const key of PATTERN_KEYS) {
    const count = stats.patternCounts[key];
    if (count !== undefined) lines.push(`  ${key.padEnd(20)} ${count}`);
  }

  const clusters = new Map<string, number>();
  for (const file of result.files) {
    clusters.set(file.cluster, (clusters.get(file.cluster) ?? 0) + 1);
  }
  lines.push("");
  lines.push("Clusters:");
  for (const [cluster, count] of [...clusters.entries()].sort()) {
    lines.push(`  ${cluster.padEnd(20)} ${count}`);
  }

  return lines.join("\n") + "\n";
}

/** Parse every file with the compiler API and return syntactic errors. */
function collectSyntaxErrors(repoRoot: string, relPaths: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (relPaths.length === 0) return out;

  const absFiles = relPaths.map((p) => path.join(repoRoot, ...p.split("/")));
  const program = ts.createProgram(absFiles, {
    allowJs: true,
    noEmit: true,
    noResolve: true,
    types: [],
    jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  });

  for (const relPath of relPaths) {
    const abs = path.join(repoRoot, ...relPath.split("/"));
    const sourceFile = program.getSourceFile(abs);
    if (sourceFile === undefined) {
      out.set(relPath, []);
      continue;
    }
    const errors = program
      .getSyntacticDiagnostics(sourceFile)
      .filter((d) => d.category === ts.DiagnosticCategory.Error && d.file !== undefined && d.start !== undefined)
      .map((d) => {
        const { line, character } = d.file!.getLineAndCharacterOfPosition(d.start!);
        return `${line + 1}:${character + 1} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
      });
    out.set(relPath, errors);
  }
  return out;
}

function countLines(source: string): number {
  if (source === "") return 0;
  const trimmed = source.endsWith("\n") ? source.slice(0, -1) : source;
  return trimmed.split(/\r?\n/).length;
}

/**
 * If at least two thirds of files share one top-level folder (e.g. `src/`),
 * that folder is structure, not a module cluster — clusters are the folders
 * inside it. Otherwise clusters are the top-level folders themselves.
 */
function dominantTopSegment(paths: readonly string[]): string | null {
  if (paths.length === 0) return null;
  const counts = new Map<string, number>();
  let topLevelFiles = 0;
  for (const p of paths) {
    const slash = p.indexOf("/");
    if (slash < 0) {
      topLevelFiles++;
      continue;
    }
    const top = p.slice(0, slash);
    counts.set(top, (counts.get(top) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [name, count] of counts) {
    if (count > bestCount) {
      best = name;
      bestCount = count;
    }
  }
  // A shared root must clearly dominate (and files at the root don't count).
  return best !== null && bestCount * 3 >= paths.length * 2 && topLevelFiles * 3 < paths.length
    ? best
    : null;
}

function clusterOf(relPath: string, dominantRoot: string | null): string {
  const segments = relPath.split("/");
  if (segments.length === 1) return "(root)";
  if (dominantRoot !== null && segments[0] === dominantRoot) {
    return segments.length > 2 ? segments[1]! : dominantRoot;
  }
  return segments[0]!;
}
