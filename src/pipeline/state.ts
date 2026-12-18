import fs from "node:fs";
import path from "node:path";
import { withParsedCounts } from "../check/testRunner.ts";
import type { TestRunResult, TestVerdict } from "../check/testRunner.ts";
import type { FailInfo } from "../providers/handoff.ts";

export const PIPELINE_FILE = path.join(".lithify", "pipeline.json");
export const ATTEMPTS_FILE = path.join(".lithify", "attempts.jsonl");
/** The latest failed version of each file (student or repair), for repairs. */
export const CANDIDATES_DIR = path.join(".lithify", "candidates");

/**
 * - pending: not attempted yet
 * - passed: the student's FIRST attempt passed every check
 * - failed: the student's attempt failed; waiting for a teacher repair
 * - repaired: a teacher repair passed every check
 * - needs-human: repairs ran out (or the file cannot be migrated); the
 *   original JS is in place
 * The three outcomes are kept apart so a report can never mix them up.
 */
export type FileStatus = "pending" | "passed" | "failed" | "repaired" | "needs-human";

/** Files whose migrated .ts is in the tree. */
export const MIGRATED: ReadonlySet<FileStatus> = new Set(["passed", "repaired"]);

export interface FileRecord {
  from: string;
  target: string;
  /** Index into plan.batches. */
  batch: number;
  status: FileStatus;
  /** Why it failed / needs a human. */
  reasons: string[];
  /** Local imports (from-paths) known when planned. */
  imports: string[];
  /** Student attempts. */
  attempts: number;
  /** Teacher repair rounds used (max 2). */
  repairRounds?: number;
  /** Why the student's attempt failed, kept for the needs-human report. */
  initialReasons?: string[];
  /** Latest failure details, for the next repair request. */
  fail?: FailInfo;
  /** Path (repo-relative, under .lithify/candidates/) of the latest failed
   *  version; absent when there is no usable student output. */
  candidateFile?: string;
  /** Why the latest failed version can't be edited (repair asks for the
   *  whole file instead). */
  unusable?: string;
  /** True only when the passing version is the student's unmodified first
   *  reply (absent on older records: derived from attempts/repairRounds). */
  firstTry?: boolean;
  /** True when the saved candidate came from the student's first reply. */
  candidateFirstTry?: boolean;
  /** Recorded when a saved failed version was rechecked on resume. */
  rechecked?: {
    at: string;
    accepted: boolean;
    firstTry: boolean;
    candidate: string;
  };
  /** Recipe version in force when the file passed (first try or repair). */
  recipeVersion?: number;
  /** Kept until the batch is committed, for project-check reverts. */
  originalB64?: string;
  writtenHash?: string;
}

export interface BatchTestResult {
  command: string;
  verdict: TestVerdict;
  ok: boolean;
  exitCode: number | null;
  passed: number | null;
  failed: number | null;
}

export interface BatchRecord {
  index: number;
  depth: number;
  files: string[];
  /** Commit hash, or "none" when the batch changed nothing. */
  committed?: string;
  projectCheck?: { ok: boolean; errorCount: number; filesWithErrors: string[] };
  test?: BatchTestResult;
}

export interface PipelineState {
  version: 1;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  startedAt: string;
  options: {
    provider: string;
    teacherMode: string;
    limit: number | null;
  };
  /** What `lithify resume` continues: the full run, or a --repair-only pass. */
  activeCommand?: "run" | "repair-only";
  setupCommit?: string;
  testBaseline?: TestRunResult | null;
  recipeDone: boolean;
  recipeCommit?: string;
  /** Covering-set from -> target (teacher-migrated, passed). */
  coveringTargets: Record<string, string>;
  /** Covering-set files the teacher could not migrate (left as JS). */
  coveringNeedsHuman: Record<string, string>;
  plan?: { batches: BatchRecord[]; excludedByLimit: number };
  files: Record<string, FileRecord>;
  /** Commits made by --repair-only passes. */
  repairCommits?: string[];
  finalProjectCheck?: { ok: boolean; errorCount: number; filesWithErrors: string[] };
  finalTest?: BatchTestResult;
  stopped?: string;
  done: boolean;
}

/**
 * Load the pipeline state, upgrading files written by older Lithify
 * versions (milestone 5): defaults for new fields, and test counts parsed
 * from the saved output when they were recorded as unknown.
 */
export function readPipelineState(repoRoot: string): PipelineState | undefined {
  const file = path.join(repoRoot, PIPELINE_FILE);
  if (!fs.existsSync(file)) return undefined;
  return upgradePipelineState(JSON.parse(fs.readFileSync(file, "utf8")) as PipelineState);
}

export function upgradePipelineState(state: PipelineState): PipelineState {
  if (state.testBaseline !== undefined && state.testBaseline !== null) {
    state.testBaseline = withParsedCounts(state.testBaseline);
  }
  state.activeCommand ??= "run";
  for (const rec of Object.values(state.files ?? {})) {
    rec.reasons ??= [];
    rec.imports ??= [];
    rec.attempts ??= 0;
    rec.repairRounds ??= 0;
    if (rec.firstTry === undefined && rec.status === "passed") {
      rec.firstTry = rec.attempts === 1 && rec.rechecked?.firstTry !== false;
    }
  }
  return state;
}

export function writePipelineState(repoRoot: string, state: PipelineState): void {
  const file = path.join(repoRoot, PIPELINE_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write-then-rename so an interrupted write never leaves a corrupt file.
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/** Save a failed version for the next repair; returns its repo-relative path. */
export function saveCandidate(repoRoot: string, target: string, content: string): string {
  const rel = path.join(CANDIDATES_DIR, target.replace(/[\\/]/g, "__")).split(path.sep).join("/");
  const abs = path.join(repoRoot, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return rel;
}

export function readCandidate(repoRoot: string, rel: string | undefined): string | undefined {
  if (rel === undefined) return undefined;
  const abs = path.join(repoRoot, ...rel.split("/"));
  return fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : undefined;
}

export interface AttemptRecord {
  timestamp: string;
  file: string;
  target: string;
  batch: number;
  attempt: number;
  /** "recheck" = a saved failed version re-evaluated on resume, no model call. */
  role: "student" | "teacher" | "recheck";
  model: string | null;
  modelClass: "open" | "closed" | null;
  costUsd: number | null;
  costSource: string | null;
  latencyMs: number;
  result: "passed" | "failed" | "error" | "needs-human" | "repaired";
  reasons: string[];
  /** Token usage of the call (also recorded for cut-off replies). */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Recipe version in force for this attempt (absent in milestone 5 logs). */
  recipeVersion?: number | null;
  /** True only for a student's unmodified first reply that passed. */
  firstTry?: boolean;
  /** Set on recheck records (no model call). */
  rechecked?: boolean;
  /** Teacher repairs: round (1-2), mode, and the grouped request it was in. */
  round?: number;
  mode?: "edit" | "whole-file";
  /** Number of files sharing the grouped request (and its costUsd). */
  groupSize?: number;
  requestId?: string;
}

export function appendAttempt(repoRoot: string, record: AttemptRecord): void {
  const file = path.join(repoRoot, ATTEMPTS_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(record) + "\n", "utf8");
}

export function readAttempts(repoRoot: string): AttemptRecord[] {
  const file = path.join(repoRoot, ATTEMPTS_FILE);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as AttemptRecord);
}
