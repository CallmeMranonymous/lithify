import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadTargetConfig } from "../config.ts";
import type { LithifyConfig } from "../config.ts";
import { readPipelineState, readAttempts } from "../pipeline/state.ts";
import type { AttemptRecord, PipelineState } from "../pipeline/state.ts";
import { readCalls } from "../providers/call-log.ts";
import type { CallLogEntry } from "../providers/call-log.ts";
import { readRuleDecisions } from "../recipe/learn.ts";
import { buildReport } from "../report/report.ts";
import type { SessionCostEntry } from "../report/report.ts";

export interface DiffLine {
  type: "add" | "del" | "ctx";
  text: string;
}

export interface ReplayFile {
  path: string;
  target: string;
  cluster: string;
  lines: number;
  patterns: string[];
  imports: string[];
  importedBy: string[];
  batchIndex: number;
  depth: number;
  covering: boolean;
  /** Final outcome from the run log. */
  status: "pending" | "passed" | "repaired" | "needs-human" | "failed";
  author: "open" | "closed" | null;
  firstTry: boolean;
  passedOnRetry: boolean;
  attempts: number;
  repairRounds: number;
  recipeVersion: number | null;
  models: string[];
  reasons: string[];
  /** Code diff — present only in the local replay (never in the public build). */
  diff?: DiffLine[];
  diffStats: { added: number; removed: number };
  /** True when a teacher request recorded a runtime behaviour change for this
   *  file (the open model changed behaviour and the teacher had to undo it). */
  behaviourChanged?: boolean;
  /** Normalised runtime diff from the saved teacher request — local replay
   *  only; the public build carries only `behaviourChanged`. */
  runtimeDiff?: DiffLine[];
}

export interface ReplayRecipeRule {
  version: number | null;
  taughtBy: string[];
  reason: string;
  /** Rule text — present only in the local replay. */
  rule?: string;
}

export interface ReplayData {
  meta: {
    repo: string;
    branch: string;
    baseBranch: string;
    baseCommit: string;
    startedAt: string;
    public: boolean;
    totalFiles: number;
    studentFiles: number;
    coveringFiles: number;
  };
  columns: Array<{ key: string; label: string; batchIndex: number; depth: number; files: string[] }>;
  cycles: string[][];
  files: Record<string, ReplayFile>;
  recipe: {
    currentVersion: number;
    ruleCount: number;
    tokenEstimate: number;
    newestRuleIndex: number;
    versions: Array<{ version: number; ruleCount: number; tokenEstimate: number; text?: string }>;
    rules: ReplayRecipeRule[];
    /** Full current recipe text — local replay only. */
    text?: string;
  };
  timeline: TimelineEvent[];
  summary: {
    totalFiles: number;
    covering: number;
    student: number;
    passedFirstTry: number;
    passedOnRetry: number;
    repaired: number;
    needsHuman: number;
    escapeHatches: number;
    typeWorkarounds: number;
    typeWorkaroundFiles: number;
    testsBaselinePassed: number | null;
    testsFinalPassed: number | null;
    testsFinalFailed: number | null;
    studentApiUsd: number;
    teacherEstimateUsd: number;
    lithifyApiEquivalentUsd: number;
    allTeacherLowUsd: number;
    allTeacherHighUsd: number;
    sessionKnownUsd: number;
    sessionComplete: boolean;
    sessionUnknownRequests: string[];
  };
  sessionCosts?: SessionCostEntry[];
}

export interface TimelineEvent {
  seq: number;
  /** Start time in synthetic replay milliseconds (deterministic). */
  t: number;
  dur: number;
  type:
    | "covering_pass"
    | "covering_repair"
    | "recipe_version"
    | "student_start"
    | "student_result"
    | "recheck"
    | "teacher_start"
    | "teacher_result"
    | "rule_learned"
    | "batch_check"
    | "run_done";
  file?: string;
  target?: string;
  result?: string;
  model?: string | null;
  modelClass?: "open" | "closed" | null;
  costUsd?: number | null;
  costDeltaUsd?: number;
  attempt?: number;
  round?: number;
  firstTry?: boolean;
  reasons?: string[];
  rule?: string;
  version?: number;
  taughtBy?: string[];
  batch?: number;
  depth?: number;
  ok?: boolean;
  errorCount?: number;
  files?: string[];
  test?: { verdict: string; passed: number | null; failed: number | null } | null;
  requestId?: string;
}

/** Event shape emitted live by the pipeline (same payload as a timeline event
 *  without synthetic timing; the server assigns seq/t/dur). */
export type PipelineLiveEvent = Omit<TimelineEvent, "seq" | "t" | "dur">;

export interface BuildReplayOptions {
  /** Include validator.js code (diffs, recipe text, rule text, raw reasons). */
  includeCode: boolean;
  sessionCosts?: SessionCostEntry[];
  config?: LithifyConfig;
}

/** Synthetic replay durations per event type (ms at 1×). */
const DURATIONS: Record<TimelineEvent["type"], number> = {
  covering_pass: 520,
  covering_repair: 620,
  recipe_version: 700,
  student_start: 110,
  student_result: 470,
  recheck: 420,
  teacher_start: 180,
  teacher_result: 560,
  rule_learned: 640,
  batch_check: 900,
  run_done: 320,
};

/** Build the deterministic replay payload from a run's logs (read-only).
 *  `includeCode: false` produces the public build: no source code, no recipe
 *  rule text, no diff content — only file names, statuses, diagnostics without
 *  code, and numbers. */
export function buildReplayData(repoRoot: string, options: BuildReplayOptions): ReplayData {
  const absRoot = path.resolve(repoRoot);
  const lithifyDir = path.join(absRoot, ".lithify");
  const state = readPipelineState(absRoot);
  if (state === undefined) throw new Error(`No Lithify run found in ${absRoot}`);
  const attempts = readAttempts(absRoot);
  const calls = readCalls(lithifyDir);
  const decisions = readRuleDecisions(absRoot);
  const config = options.config ?? safeConfig(absRoot);
  const scan = readJson<ScanJson>(path.join(lithifyDir, "scan.json"), { files: [], batches: [], stats: { cycles: [] } });
  const includeCode = options.includeCode;

  // ---- Files and columns --------------------------------------------------
  const runtimeDiffs = readRuntimeDiffs(lithifyDir);
  const coveringFrom = Object.keys(state.coveringTargets);
  const coveringSet = new Set(coveringFrom);
  const scanByPath = new Map(scan.files.map((f) => [f.path, f]));
  const planBatches = state.plan?.batches ?? [];
  const fileBatch = new Map<string, { index: number; depth: number }>();
  for (const batch of planBatches) {
    for (const file of batch.files) fileBatch.set(file, { index: batch.index, depth: batch.depth });
  }
  const allPaths = [
    ...coveringFrom,
    ...planBatches.flatMap((b) => b.files),
    ...Object.keys(state.files),
  ];
  const uniquePaths = [...new Set(allPaths)].filter((p) => p in state.files || coveringSet.has(p));
  const plannedSet = new Set(uniquePaths);

  const displayCluster = (file: string, fallback: string): string => {
    const m = /^src\/([^/]+)\/([^/]+)\//.exec(file);
    if (m !== null) return `${m[1]}/${m[2]}`;
    return fallback;
  };

  const files: Record<string, ReplayFile> = {};
  const modelsByFile = new Map<string, Set<string>>();
  for (const a of attempts) {
    if (a.model === null) continue;
    const set = modelsByFile.get(a.file) ?? new Set<string>();
    set.add(a.model);
    modelsByFile.set(a.file, set);
  }
  for (const file of uniquePaths) {
    const scanned = scanByPath.get(file);
    const rec = state.files[file];
    const covering = coveringSet.has(file);
    const batch = fileBatch.get(file);
    const target = covering ? state.coveringTargets[file]! : rec?.target ?? file.replace(/\.js$/, ".ts");
    const isFirstTry = rec !== undefined && rec.status === "passed" && (rec.firstTry ?? (rec.attempts === 1 && rec.rechecked?.firstTry !== false));
    const status: ReplayFile["status"] = covering ? "passed" : rec?.status ?? "pending";
    const author: ReplayFile["author"] = covering || status === "repaired" ? "closed" : status === "passed" ? "open" : null;
    const reasons = (rec?.reasons ?? []).map((r) => (includeCode ? r : redactReason(r)));
    const fileData: ReplayFile = {
      path: file,
      target,
      cluster: displayCluster(file, scanned?.cluster ?? "(root)"),
      lines: scanned?.lines ?? 0,
      patterns: scanned?.patterns ?? [],
      imports: (scanned?.imports ?? []).filter((i) => plannedSet.has(i)),
      importedBy: (scanned?.importedBy ?? []).filter((i) => plannedSet.has(i)),
      batchIndex: covering ? -1 : batch?.index ?? -1,
      depth: covering ? 0 : batch?.depth ?? 0,
      covering,
      status,
      author,
      firstTry: isFirstTry,
      passedOnRetry: status === "passed" && !isFirstTry && !covering,
      attempts: rec?.attempts ?? (covering ? 1 : 0),
      repairRounds: rec?.repairRounds ?? 0,
      recipeVersion: covering ? 1 : rec?.recipeVersion ?? null,
      models: [...(modelsByFile.get(file) ?? new Set<string>())].sort(),
      reasons,
      diffStats: { added: 0, removed: 0 },
    };
    // Diff stats (numbers only) are computed for both builds; the code lines
    // themselves only enter the local replay payload.
    const diff = diffForFile(absRoot, state, file, target);
    if (diff !== undefined) {
      fileData.diffStats = { added: diff.added, removed: diff.removed };
      if (includeCode) fileData.diff = diff.lines;
    }
    // A runtime behaviour change was caught for this file (the saved teacher
    // request holds the normalised diff). Both builds record the flag; only
    // the local replay carries the diff lines.
    const runtimeDiff = runtimeDiffs.get(target);
    if (runtimeDiff !== undefined) {
      fileData.behaviourChanged = true;
      if (includeCode) fileData.runtimeDiff = runtimeDiff;
    }
    files[file] = fileData;
  }

  // ---- Columns (covering set + one column per batch) ----------------------
  const sortFiles = (list: string[]): string[] =>
    list.slice().sort((a, b) => {
      const ca = files[a]?.cluster ?? "";
      const cb = files[b]?.cluster ?? "";
      return ca.localeCompare(cb) || a.localeCompare(b);
    });
  const columns: ReplayData["columns"] = [];
  if (coveringFrom.length > 0) {
    columns.push({
      key: "covering",
      label: "recipe · covering set",
      batchIndex: -1,
      depth: 0,
      files: sortFiles(coveringFrom),
    });
  }
  for (const batch of planBatches) {
    columns.push({
      key: `batch-${batch.index}`,
      label: `batch ${batch.index + 1} · depth ${batch.depth}`,
      batchIndex: batch.index,
      depth: batch.depth,
      files: sortFiles(batch.files.filter((f) => plannedSet.has(f))),
    });
  }

  // ---- Recipe -------------------------------------------------------------
  const recipeVersions = listRecipeVersions(lithifyDir, includeCode);
  const recipeText = fs.existsSync(path.join(lithifyDir, "recipe.md"))
    ? fs.readFileSync(path.join(lithifyDir, "recipe.md"), "utf8")
    : "";
  const currentVersion = recipeVersions.length > 0 ? recipeVersions[recipeVersions.length - 1]!.version : 0;
  const addedRules = decisions.filter((d) => d.outcome === "added");
  const ruleCount = countRules(recipeText);
  const recipe: ReplayData["recipe"] = {
    currentVersion,
    ruleCount,
    tokenEstimate: Math.ceil(recipeText.length / 4),
    newestRuleIndex: ruleCount,
    versions: recipeVersions.map((v) => ({
      version: v.version,
      ruleCount: v.ruleCount,
      tokenEstimate: v.tokenEstimate,
      ...(v.text !== undefined ? { text: v.text } : {}),
    })),
    rules: addedRules.map((d) => ({
      version: d.version ?? null,
      taughtBy: d.taughtBy,
      reason: d.reason,
      ...(includeCode ? { rule: d.rule } : {}),
    })),
    ...(includeCode ? { text: recipeText } : {}),
  };

  // ---- Timeline -----------------------------------------------------------
  const timeline = buildTimeline({
    state,
    attempts,
    calls,
    decisions: addedRules,
    coveringFrom,
    recipeVersions,
    includeCode,
  });

  // ---- Summary (from the report builder) ----------------------------------
  const report = buildReport({
    repoRoot: absRoot,
    config,
    ...(options.sessionCosts !== undefined ? { sessionCosts: options.sessionCosts } : {}),
  });
  const summary: ReplayData["summary"] = {
    totalFiles: report.files.total,
    covering: report.files.covering,
    student: report.files.student,
    passedFirstTry: report.files.passedFirstTry,
    passedOnRetry: report.files.passedOnRetry,
    repaired: report.files.repaired,
    needsHuman: report.files.needsHuman,
    escapeHatches: report.escapeHatches.count,
    typeWorkarounds: report.typeWorkarounds.count,
    typeWorkaroundFiles: report.typeWorkarounds.files.length,
    testsBaselinePassed: report.tests.baseline?.passed ?? null,
    testsFinalPassed: report.tests.final?.passed ?? null,
    testsFinalFailed: report.tests.final?.failed ?? null,
    studentApiUsd: report.costs.studentApi.usd,
    teacherEstimateUsd: report.costs.teacherEstimate.usd,
    lithifyApiEquivalentUsd: report.costs.lithifyApiEquivalent.usd,
    allTeacherLowUsd: report.costs.allTeacherEstimate.lowUsd,
    allTeacherHighUsd: report.costs.allTeacherEstimate.highUsd,
    sessionKnownUsd: report.costs.sessionCosts.knownUsd,
    sessionComplete: report.costs.sessionCosts.complete,
    sessionUnknownRequests: report.costs.sessionCosts.unknownRequests,
  };

  return {
    meta: {
      repo: report.repo.name,
      branch: state.branch,
      baseBranch: state.baseBranch,
      baseCommit: state.baseCommit,
      startedAt: state.startedAt,
      public: !includeCode,
      totalFiles: report.files.total,
      studentFiles: report.files.student,
      coveringFiles: report.files.covering,
    },
    columns,
    cycles: scan.stats?.cycles ?? [],
    files,
    recipe,
    timeline,
    summary,
    ...(options.sessionCosts !== undefined ? { sessionCosts: options.sessionCosts } : {}),
  };
}

/** Public static build: everything redacted (no source code). */
export function buildPublicReplayData(
  repoRoot: string,
  options: { sessionCosts?: SessionCostEntry[] } = {},
): ReplayData {
  return buildReplayData(repoRoot, {
    includeCode: false,
    ...(options.sessionCosts !== undefined ? { sessionCosts: options.sessionCosts } : {}),
  });
}

// ---- Timeline builder ------------------------------------------------------

interface BuildTimelineArgs {
  state: PipelineState;
  attempts: AttemptRecord[];
  calls: CallLogEntry[];
  decisions: ReturnType<typeof readRuleDecisions>;
  coveringFrom: string[];
  recipeVersions: Array<{ version: number; ruleCount: number; tokenEstimate: number }>;
  includeCode: boolean;
}

function buildTimeline(args: BuildTimelineArgs): TimelineEvent[] {
  const { state, attempts, calls, decisions, coveringFrom, recipeVersions, includeCode } = args;
  const coveringSet = new Set(coveringFrom);
  const usedCalls = new Set<number>();
  const items: Array<{ at: string; priority: number; order: number; event: Omit<TimelineEvent, "seq" | "t" | "dur"> }> = [];
  let order = 0;

  const push = (at: string, priority: number, event: Omit<TimelineEvent, "seq" | "t" | "dur">): void => {
    items.push({ at, priority, order: order++, event });
  };

  // 1. Recipe-step teacher calls (covering set + recipe) from calls.jsonl.
  const coveringTargets = Object.values(state.coveringTargets);
  const coveringTargetSet = new Set(coveringTargets);
  const firstStudentTs = attempts.find((a) => a.role === "student")?.timestamp;
  const coveringSeen = new Set<string>();
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i]!;
    if (call.role !== "teacher") continue;
    const callFiles = call.files ?? (call.file !== undefined ? [call.file] : []);
    if (callFiles.includes(".lithify/recipe.md")) {
      usedCalls.add(i);
      const v = recipeVersions[0]?.version ?? 1;
      push(call.timestamp, 0, {
        type: "recipe_version",
        version: v,
        ok: true,
        costUsd: call.costUsd,
        costDeltaUsd: call.costUsd ?? 0,
        model: call.model,
        modelClass: "closed",
      });
      continue;
    }
    if (
      callFiles.length > 0 &&
      callFiles.every((f) => coveringTargetSet.has(f)) &&
      (firstStudentTs === undefined || call.timestamp <= firstStudentTs)
    ) {
      usedCalls.add(i);
      const froms = callFiles
        .map((t) => coveringFrom.find((c) => state.coveringTargets[c] === t))
        .filter((c): c is string => c !== undefined);
      // A later request for a single already-migrated covering file is a
      // covering-set repair, not another first migration.
      const repair = froms.length === 1 && froms.every((f) => coveringSeen.has(f));
      for (let k = 0; k < froms.length; k++) {
        const from = froms[k]!;
        if (!repair) coveringSeen.add(from);
        push(call.timestamp, 0, {
          type: repair ? "covering_repair" : "covering_pass",
          file: from,
          target: state.coveringTargets[from]!,
          result: "passed",
          model: call.model,
          modelClass: "closed",
          costUsd: call.costUsd,
          costDeltaUsd: k === 0 ? call.costUsd ?? 0 : 0,
          attempt: 1,
          firstTry: true,
        });
      }
    }
  }

  // 2. Attempt records (student, recheck, teacher).
  const teacherRequestFirst = new Map<string, AttemptRecord>();
  for (const a of attempts) {
    if (a.role !== "teacher") continue;
    const key = a.requestId ?? `${a.timestamp}:${a.target}`;
    if (!teacherRequestFirst.has(key)) teacherRequestFirst.set(key, a);
  }

  // Map repair calls (calls.jsonl teacher entries not used above) to requestIds by file set.
  const requestFiles = new Map<string, Set<string>>();
  for (const a of attempts) {
    if (a.role !== "teacher") continue;
    const key = a.requestId ?? `${a.timestamp}:${a.target}`;
    const set = requestFiles.get(key) ?? new Set<string>();
    set.add(a.target);
    requestFiles.set(key, set);
  }
  const callCostByRequest = new Map<string, number>();
  for (let i = 0; i < calls.length; i++) {
    if (usedCalls.has(i)) continue;
    const call = calls[i]!;
    if (call.role !== "teacher") continue;
    const callFiles = new Set(call.files ?? (call.file !== undefined ? [call.file] : []));
    for (const [reqId, files] of requestFiles) {
      if (files.size === callFiles.size && [...files].every((f) => callFiles.has(f))) {
        callCostByRequest.set(reqId, call.costUsd ?? 0);
        usedCalls.add(i);
        break;
      }
    }
  }

  // Match student calls to attempts (same target, closest timestamp, within 15 s).
  const studentCallUsed = new Set<number>();
  const callForAttempt = new Map<number, CallLogEntry>();
  attempts.forEach((a, index) => {
    if (a.role !== "student") return;
    let best = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    const at = Date.parse(a.timestamp);
    for (let i = 0; i < calls.length; i++) {
      if (studentCallUsed.has(i) || usedCalls.has(i)) continue;
      const call = calls[i]!;
      if (call.role !== "student") continue;
      const target = call.file ?? call.files?.[0];
      if (target !== a.target) continue;
      const delta = Math.abs(Date.parse(call.timestamp) - at);
      if (delta < bestDelta && delta <= 15_000) {
        best = i;
        bestDelta = delta;
      }
    }
    if (best >= 0) {
      studentCallUsed.add(best);
      callForAttempt.set(index, calls[best]!);
      usedCalls.add(best);
    }
  });

  const seenTeacherRequest = new Set<string>();
  attempts.forEach((a, index) => {
    if (a.role === "student") {
      push(a.timestamp, 0, {
        type: "student_start",
        file: a.file,
        target: a.target,
        attempt: a.attempt,
        model: a.model,
        modelClass: a.modelClass,
      });
      const call = callForAttempt.get(index);
      const cost = call?.costUsd ?? a.costUsd ?? 0;
      push(a.timestamp, 0, {
        type: "student_result",
        file: a.file,
        target: a.target,
        attempt: a.attempt,
        result: a.result,
        model: call?.model ?? a.model,
        modelClass: call?.modelClass ?? a.modelClass,
        costUsd: call?.costUsd ?? a.costUsd,
        costDeltaUsd: cost,
        firstTry: a.firstTry ?? (a.result === "passed" && a.attempt === 1),
        reasons: a.reasons.map((r) => (includeCode ? r : redactReason(r))),
      });
      return;
    }
    if (a.role === "recheck") {
      push(a.timestamp, 0, {
        type: "recheck",
        file: a.file,
        target: a.target,
        result: a.result,
        firstTry: a.firstTry ?? false,
        reasons: a.reasons.map((r) => (includeCode ? r : redactReason(r))),
        costDeltaUsd: 0,
      });
      return;
    }
    // teacher repair record
    const key = a.requestId ?? `${a.timestamp}:${a.target}`;
    const first = teacherRequestFirst.get(key);
    const isFirst = !seenTeacherRequest.has(key);
    if (isFirst) seenTeacherRequest.add(key);
    const round = a.round ?? 1;
    push(a.timestamp, 0, {
      type: "teacher_start",
      file: a.file,
      target: a.target,
      round,
      model: a.model,
      modelClass: a.modelClass,
    });
    const groupCost = callCostByRequest.get(key) ?? first?.costUsd ?? a.costUsd ?? 0;
    push(a.timestamp, 0, {
      type: "teacher_result",
      file: a.file,
      target: a.target,
      round,
      result: a.result,
      model: a.model,
      modelClass: a.modelClass,
      costUsd: isFirst ? groupCost : null,
      costDeltaUsd: isFirst ? groupCost : 0,
      reasons: a.reasons.map((r) => (includeCode ? r : redactReason(r))),
      ...(a.requestId !== undefined ? { requestId: a.requestId } : {}),
    });
  });

  // 3. Learned rules.
  for (const d of decisions) {
    push(d.decidedAt, 1, {
      type: "rule_learned",
      ...(includeCode ? { rule: d.rule } : {}),
      ...(d.version !== undefined ? { version: d.version } : {}),
      taughtBy: d.taughtBy,
      ...(d.taughtBy[0] !== undefined ? { file: d.taughtBy[0] } : {}),
      costDeltaUsd: 0,
    });
  }

  // 4. Batch checks, placed after the last attempt for that batch.
  for (const batch of state.plan?.batches ?? []) {
    const fileSet = new Set(batch.files);
    let lastTs = state.startedAt;
    for (const a of attempts) {
      if (fileSet.has(a.file) && a.timestamp > lastTs) lastTs = a.timestamp;
    }
    push(lastTs, 2, {
      type: "batch_check",
      batch: batch.index,
      depth: batch.depth,
      files: batch.files,
      ok: batch.projectCheck?.ok ?? true,
      errorCount: batch.projectCheck?.errorCount ?? 0,
      test:
        batch.test === undefined
          ? null
          : { verdict: batch.test.verdict, passed: batch.test.passed, failed: batch.test.failed },
      costDeltaUsd: 0,
    });
  }

  // 5. Run done.
  push("9999-12-31T23:59:59.999Z", 9, { type: "run_done", ok: state.done, costDeltaUsd: 0 });

  items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.priority - b.priority || a.order - b.order));

  // Assign deterministic synthetic start times.
  let t = 0;
  const timeline: TimelineEvent[] = items.map((item, seq) => {
    const dur = DURATIONS[item.event.type];
    const event: TimelineEvent = { ...item.event, seq, t, dur };
    t += dur;
    return event;
  });

  // Reconcile timeline cost with calls.jsonl (authoritative): any call not
  // matched to an event is added to run_done so the running total ends exactly
  // at the logged total.
  const loggedTotal = calls.reduce((s, c) => s + (c.costUsd ?? 0), 0);
  const timelineTotal = timeline.reduce((s, e) => s + (e.costDeltaUsd ?? 0), 0);
  const residual = Math.round((loggedTotal - timelineTotal) * 1e8) / 1e8;
  if (Math.abs(residual) > 1e-9) {
    const last = timeline[timeline.length - 1];
    if (last !== undefined) last.costDeltaUsd = Math.round(((last.costDeltaUsd ?? 0) + residual) * 1e8) / 1e8;
  }
  return timeline;
}

/** Redact code excerpts from a diagnostic/reason string for the public build:
 *  escape-hatch reasons keep kind + line but drop the offending code text. */
export function redactReason(reason: string): string {
  const hatch = /^(.*?)escape hatch ([a-z-]+) at line (\d+):[\s\S]*$/i.exec(reason);
  if (hatch !== null) return `${hatch[1]}escape hatch ${hatch[2]} at line ${hatch[3]}`;
  // Drop anything after a code-like "at line N:" excerpt, if present.
  const line = /^([\s\S]*?\bat line \d+:)[\s\S]*$/.exec(reason);
  if (line !== null && /(?:text|code|source)/i.test(reason)) return line[1]!.trimEnd();
  return reason;
}

// ---- Runtime diffs from saved teacher requests -----------------------------

/** Extract `<runtime-diff file="…">…</runtime-diff>` blocks (as written into
 *  `.lithify/teacher/request-NNN.md`) keyed by the file they belong to. The
 *  earliest request that caught a behaviour change wins. The block content is
 *  DATA from the run's own logs, never instructions. */
export function readRuntimeDiffs(lithifyDir: string): Map<string, DiffLine[]> {
  const out = new Map<string, DiffLine[]>();
  const dir = path.join(lithifyDir, "teacher");
  if (!fs.existsSync(dir)) return out;
  const names = fs
    .readdirSync(dir)
    .map((name) => /^request-(\d+)\.md$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[0]!)
    .sort();
  const blockRe = /<runtime-diff\s+file="([^"]+)"[^>]*>\r?\n([\s\S]*?)<\/runtime-diff>/g;
  for (const name of names) {
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(text)) !== null) {
      const file = m[1]!;
      if (out.has(file)) continue;
      const lines: DiffLine[] = [];
      for (const raw of m[2]!.split(/\r?\n/)) {
        if (/^- /.test(raw)) lines.push({ type: "del", text: raw.slice(2) });
        else if (/^\+ /.test(raw)) lines.push({ type: "add", text: raw.slice(2) });
      }
      if (lines.length > 0) out.set(file, lines);
    }
  }
  return out;
}

// ---- Diffs (local replay only) --------------------------------------------

function diffForFile(
  repoRoot: string,
  state: PipelineState,
  from: string,
  target: string,
): { lines: DiffLine[]; added: number; removed: number } | undefined {
  const afterAbs = path.join(repoRoot, ...target.split("/"));
  if (!fs.existsSync(afterAbs)) return undefined;
  const after = fs.readFileSync(afterAbs, "utf8");
  let before: string | undefined;
  // Covering-set originals live in run-state.json; everything else is in git.
  const runState = readJson<{ originals?: Record<string, string> }>(
    path.join(repoRoot, ".lithify", "run-state.json"),
    {},
  );
  if (runState.originals?.[from] !== undefined) before = runState.originals[from];
  else before = gitShow(repoRoot, state.baseCommit, from);
  if (before === undefined) return undefined;
  const lines = lineDiff(before.split(/\r?\n/), after.split(/\r?\n/));
  const added = lines.filter((l) => l.type === "add").length;
  const removed = lines.filter((l) => l.type === "del").length;
  return { lines, added, removed };
}

function gitShow(repoRoot: string, commit: string, file: string): string | undefined {
  try {
    return execFileSync("git", ["-C", repoRoot, "show", `${commit}:${file}`], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

/** Simple LCS line diff; falls back to a whole-file replace for very large
 *  inputs so the UI stays responsive. */
export function lineDiff(before: string[], after: string[]): DiffLine[] {
  // Trim common prefix/suffix to keep the LCS table small.
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  const out: DiffLine[] = [];
  for (let i = 0; i < start; i++) out.push({ type: "ctx", text: before[i]! });
  const a = before.slice(start, endBefore);
  const b = after.slice(start, endAfter);
  const n = a.length;
  const m = b.length;
  if (n * m > 600_000) {
    for (const text of a) out.push({ type: "del", text });
    for (const text of b) out.push({ type: "add", text });
  } else {
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        out.push({ type: "ctx", text: a[i]! });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        out.push({ type: "del", text: a[i]! });
        i++;
      } else {
        out.push({ type: "add", text: b[j]! });
        j++;
      }
    }
    while (i < n) out.push({ type: "del", text: a[i++]! });
    while (j < m) out.push({ type: "add", text: b[j++]! });
  }
  for (let i = endBefore; i < before.length; i++) out.push({ type: "ctx", text: before[i]! });
  // Cap very long diffs in the replay payload.
  const MAX_DIFF_LINES = 600;
  return out.length > MAX_DIFF_LINES ? out.slice(0, MAX_DIFF_LINES) : out;
}

// ---- Helpers ---------------------------------------------------------------

interface ScanJson {
  files: Array<{
    path: string;
    lines: number;
    cluster: string;
    patterns: string[];
    imports: string[];
    importedBy: string[];
  }>;
  batches: Array<{ depth: number; files: string[] }>;
  stats?: { cycles?: string[][] };
}

function listRecipeVersions(
  lithifyDir: string,
  includeText: boolean,
): Array<{ version: number; ruleCount: number; tokenEstimate: number; text?: string }> {
  if (!fs.existsSync(lithifyDir)) return [];
  return fs
    .readdirSync(lithifyDir)
    .map((name) => /^recipe\.v(\d+)\.md$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => {
      const version = Number(m[1]);
      const text = fs.readFileSync(path.join(lithifyDir, `recipe.v${version}.md`), "utf8");
      return {
        version,
        ruleCount: countRules(text),
        tokenEstimate: Math.ceil(text.length / 4),
        ...(includeText ? { text } : {}),
      };
    })
    .sort((a, b) => a.version - b.version);
}

function countRules(recipe: string): number {
  let count = 0;
  for (const line of recipe.split(/\r?\n/)) {
    if (/^\s*(?:\d+[.)]|[-*])\s+(.*\S)\s*$/.test(line)) count += 1;
  }
  return count;
}

function readJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function safeConfig(repoRoot: string): LithifyConfig {
  try {
    return loadTargetConfig(repoRoot);
  } catch {
    return loadTargetConfig(process.cwd());
  }
}
