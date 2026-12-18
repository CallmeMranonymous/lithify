import fs from "node:fs";
import path from "node:path";
import { orderBatches } from "../graph/order.ts";
import { discoverSourceFiles } from "./discover.ts";
import { buildImportGraph } from "./importGraph.ts";
import { analyzeSource } from "./patterns.ts";
import { PATTERN_KEYS, SCAN_DIR, SCAN_FILE } from "./types.ts";
import type { PatternKey, ScanFile, ScanResult, ScanStats } from "./types.ts";

/**
 * Scan a repo: discover JS source files, detect patterns, build the local
 * import graph and order files into batches. Pure read — writes nothing.
 */
export function scanRepo(repoRoot: string): ScanResult {
  const absRoot = path.resolve(repoRoot);
  const paths = discoverSourceFiles(absRoot);

  const analyses = paths.map((relPath) => {
    const source = fs.readFileSync(path.join(absRoot, ...relPath.split("/")), "utf8");
    return {
      path: relPath,
      lines: countLines(source),
      ...analyzeSource(relPath, source),
    };
  });

  const graph = buildImportGraph(
    analyses.map((a) => ({ path: a.path, specifiers: a.specifiers })),
  );
  const { batches, cycles } = orderBatches(graph.edges);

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
    patterns: a.patterns,
    imports: [...(graph.edges.get(a.path) ?? [])].sort(),
    importedBy: [...(importedBy.get(a.path) ?? [])].sort(),
  }));

  const patternCounts: Partial<Record<PatternKey, number>> = {};
  for (const key of PATTERN_KEYS) {
    const count = files.filter((f) => f.patterns.includes(key)).length;
    if (count > 0) patternCounts[key] = count;
  }

  let edgeCount = 0;
  for (const deps of graph.edges.values()) edgeCount += deps.size;

  const stats: ScanStats = { fileCount: files.length, edgeCount, cycles, patternCounts };

  return {
    repoRoot: absRoot,
    scannedAt: new Date().toISOString(),
    files,
    batches,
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

  if (stats.cycles.length > 0) {
    lines.push("");
    lines.push(`Cycles (${stats.cycles.length}):`);
    for (const cycle of stats.cycles) {
      lines.push(`  ${cycle.join(" <-> ")}`);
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
