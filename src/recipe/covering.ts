import type { ScanFile } from "../scan/types.ts";

/** How many files the covering set may contain (BRIEF.md: 2–3). */
export const MAX_COVERING_SET_SIZE = 3;

/** Candidates above this count fall back to greedy selection (exhaustive
 *  search would still be fast far beyond this, but it is a clear cutoff). */
const EXHAUSTIVE_LIMIT = 60;

export interface CoveringPreferences {
  /** Leaf-ish: fewer local imports is better. */
  imports: number;
  /** Medium size: smaller deviation from the median line count is better. */
  lines: number;
}

/**
 * Pick the covering set: the smallest set (up to 3 files) whose combined
 * patterns cover the most pattern types in the repo.
 *
 * - Test files and files with syntax errors are never candidates.
 * - Among sets with equal coverage, prefer leaf-ish files of medium size
 *   (BRIEF.md: "do not just pick the hardest files"), then lexicographic
 *   order for determinism.
 */
export function selectCoveringSet(
  files: readonly ScanFile[],
  maxSize: number = MAX_COVERING_SET_SIZE,
): string[] {
  const candidates = files.filter(
    (f) => !f.isTest && !f.excluded && f.syntaxErrors.length === 0 && f.patterns.length > 0,
  );
  if (candidates.length === 0) {
    // A repo with no detectable patterns: any leaf-ish file works.
    return fallbackLeaf(files).map((f) => f.path);
  }

  const median = medianOf(candidates.map((f) => f.lines));
  const prefs = new Map<string, CoveringPreferences>(
    candidates.map((f) => [f.path, { imports: f.imports.length, lines: Math.abs(f.lines - median) }]),
  );

  const compare = (a: readonly string[], b: readonly string[]): number => {
    const coverageDiff = coverageOf(b, files) - coverageOf(a, files);
    if (coverageDiff !== 0) return coverageDiff;
    const prefA = preferenceScore(a, prefs);
    const prefB = preferenceScore(b, prefs);
    if (prefA !== prefB) return prefA - prefB;
    return a.join("|").localeCompare(b.join("|"));
  };

  const chosen =
    candidates.length <= EXHAUSTIVE_LIMIT
      ? exhaustiveBest(candidates.map((f) => f.path), maxSize, compare)
      : greedyBest(candidates.map((f) => f.path), maxSize, files, compare);

  // Trim: if a smaller set has the same coverage, keep the smaller one.
  return trimToSmallest(chosen, files, compare).sort();
}

function coverageOf(set: readonly string[], allFiles: readonly ScanFile[]): number {
  const patterns = new Set<string>();
  for (const file of allFiles) {
    if (set.includes(file.path)) {
      for (const pattern of file.patterns) patterns.add(pattern);
    }
  }
  return patterns.size;
}

/** Lower is better: total imports, then total size deviation. */
function preferenceScore(
  set: readonly string[],
  prefs: ReadonlyMap<string, CoveringPreferences>,
): number {
  let imports = 0;
  let deviation = 0;
  for (const path of set) {
    const pref = prefs.get(path);
    imports += pref?.imports ?? 0;
    deviation += pref?.lines ?? 0;
  }
  return imports * 1000 + deviation;
}

function exhaustiveBest(
  paths: readonly string[],
  maxSize: number,
  compare: (a: readonly string[], b: readonly string[]) => number,
): string[] {
  // Per size, find the best set; then pick the best across sizes. compare()
  // ranks coverage first and preference second, so on equal coverage the
  // smaller, leaf-ier set wins.
  let overall: string[] = [];
  for (let size = 1; size <= Math.min(maxSize, paths.length); size++) {
    let bestOfSize: string[] | undefined;
    for (const combo of combinations(paths, size)) {
      if (bestOfSize === undefined || compare(combo, bestOfSize) < 0) bestOfSize = combo;
    }
    if (bestOfSize === undefined) continue;
    if (overall.length === 0 || compare(bestOfSize, overall) < 0) overall = bestOfSize;
  }
  return overall;
}

function greedyBest(
  paths: readonly string[],
  maxSize: number,
  files: readonly ScanFile[],
  compare: (a: readonly string[], b: readonly string[]) => number,
): string[] {
  const chosen: string[] = [];
  const remaining = [...paths];
  while (chosen.length < maxSize && remaining.length > 0) {
    let best: string[] | undefined;
    for (const candidate of remaining) {
      const attempt = [...chosen, candidate];
      if (best === undefined || compare(attempt, best) < 0) best = attempt;
    }
    if (best === undefined) break;
    const added = best.find((p) => !chosen.includes(p))!;
    chosen.push(added);
    remaining.splice(remaining.indexOf(added), 1);
    // Stop when every pattern in the repo that any candidate can cover is covered.
    if (coverageOf(chosen, files) === maxAchievableCoverage(paths, files)) break;
  }
  return chosen;
}

function maxAchievableCoverage(paths: readonly string[], files: readonly ScanFile[]): number {
  const patterns = new Set<string>();
  for (const file of files) {
    if (paths.includes(file.path)) {
      for (const pattern of file.patterns) patterns.add(pattern);
    }
  }
  return patterns.size;
}

function trimToSmallest(
  set: readonly string[],
  files: readonly ScanFile[],
  compare: (a: readonly string[], b: readonly string[]) => number,
): string[] {
  for (let size = 1; size < set.length; size++) {
    for (const combo of combinations(set, size)) {
      if (compare(combo, set) <= 0) return [...combo];
    }
  }
  return [...set];
}

function* combinations(items: readonly string[], size: number): Generator<string[]> {
  if (size === 1) {
    for (const item of items) yield [item];
    return;
  }
  for (let i = 0; i <= items.length - size; i++) {
    const head = items[i]!;
    for (const tail of combinations(items.slice(i + 1), size - 1)) {
      yield [head, ...tail];
    }
  }
}

function fallbackLeaf(files: readonly ScanFile[]): ScanFile[] {
  const eligible = files.filter((f) => !f.isTest && !f.excluded && f.syntaxErrors.length === 0);
  if (eligible.length === 0) return [];
  const sorted = [...eligible].sort((a, b) => a.imports.length - b.imports.length || a.lines - b.lines);
  return sorted.slice(0, 1);
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
