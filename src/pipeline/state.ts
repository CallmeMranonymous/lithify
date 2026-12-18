import fs from "node:fs";
import path from "node:path";
import type { TestRunResult, TestVerdict } from "../check/testRunner.ts";

export const PIPELINE_FILE = path.join(".lithify", "pipeline.json");
export const ATTEMPTS_FILE = path.join(".lithify", "attempts.jsonl");

export type FileStatus = "pending" | "passed" | "failed" | "needs-human";

export interface FileRecord {
  from: string;
  target: string;
  /** Index into plan.batches. */
  batch: number;
  status: FileStatus;
  /** Why it failed (for milestone 6 repairs). */
  reasons: string[];
  /** Local imports (from-paths), for migrated-import signatures. */
  imports: string[];
  attempts: number;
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
  finalProjectCheck?: { ok: boolean; errorCount: number; filesWithErrors: string[] };
  finalTest?: BatchTestResult;
  stopped?: string;
  done: boolean;
}

export function readPipelineState(repoRoot: string): PipelineState | undefined {
  const file = path.join(repoRoot, PIPELINE_FILE);
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, "utf8")) as PipelineState;
}

export function writePipelineState(repoRoot: string, state: PipelineState): void {
  const file = path.join(repoRoot, PIPELINE_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write-then-rename so an interrupted write never leaves a corrupt file.
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

export interface AttemptRecord {
  timestamp: string;
  file: string;
  target: string;
  batch: number;
  attempt: number;
  role: "student";
  model: string | null;
  modelClass: "open" | "closed" | null;
  costUsd: number | null;
  costSource: string | null;
  latencyMs: number;
  result: "passed" | "failed" | "error" | "needs-human";
  reasons: string[];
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
