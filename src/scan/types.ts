/** Lightweight AST pattern keys detected per file (see patterns.ts). */
export const PATTERN_KEYS = [
  "react-component",
  "react-hook",
  "prop-types",
  "class",
  "fetch",
  "json-parse",
  "event-emitter",
  "default-export",
  "named-export",
  "cjs-require",
  "dynamic-object-key",
] as const;

export type PatternKey = (typeof PATTERN_KEYS)[number];

export interface ImportRef {
  from: string;
  specifier: string;
}

export interface AssetImportRef extends ImportRef {
  /** Lower-cased asset extension, e.g. ".css". */
  extension: string;
}

export interface ScanFile {
  /** Repo-root-relative path with forward slashes. */
  path: string;
  /** Line count. */
  lines: number;
  /** Module cluster (top-level folder), for the dependency map. */
  cluster: string;
  /** Test file (*.test.*, *.spec.*, __tests__/, test/, tests/). */
  isTest: boolean;
  /** Matched config.exclude: never migrated, never in the covering set. */
  excluded: boolean;
  /** Detected patterns, in PATTERN_KEYS order. */
  patterns: PatternKey[];
  /** Resolved local files this file imports. */
  imports: string[];
  /** Local files that import this file. */
  importedBy: string[];
  /** Syntax errors found while parsing ("line:col TSxxxx: message"). */
  syntaxErrors: string[];
}

/** Files at the same migration depth run in parallel; a batch never contains
 *  two files where one imports the other (SCCs are batched together). */
export interface Batch {
  depth: number;
  files: string[];
}

export interface ScanStats {
  fileCount: number;
  edgeCount: number;
  /** Strongly connected components with more than one member (migratable
   *  files only). */
  cycles: string[][];
  patternCounts: Partial<Record<PatternKey, number>>;
  /** Files classified as tests. */
  testCount: number;
  /** Files with syntax errors. */
  syntaxErrorFiles: string[];
}

export interface ScanResult {
  /** Absolute path of the scanned repo. */
  repoRoot: string;
  scannedAt: string;
  files: ScanFile[];
  /** Migration batches (test files excluded unless migrateTests is on). */
  batches: Batch[];
  /** Code imports that could not be resolved. */
  unresolved: ImportRef[];
  /** Non-code imports (css, images, json, …) — recorded, never errors. */
  assetImports: AssetImportRef[];
  stats: ScanStats;
}

export const SCAN_DIR = ".lithify";
export const SCAN_FILE = "scan.json";
