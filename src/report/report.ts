import fs from "node:fs";
import path from "node:path";
import { findEscapeHatches, findTypeWorkarounds, strictnessScore } from "../check/escapeHatches.ts";
import type { TypeWorkaround } from "../check/escapeHatches.ts";
import { DEFAULT_CONFIG, loadTargetConfig } from "../config.ts";
import type { LithifyConfig, ModelPricing } from "../config.ts";
import { readPipelineState } from "../pipeline/state.ts";
import type { FileRecord, PipelineState } from "../pipeline/state.ts";
import { readAttempts } from "../pipeline/state.ts";
import { readCalls } from "../providers/call-log.ts";
import type { CallLogEntry } from "../providers/call-log.ts";
import { computeCost, estimateTokens } from "../providers/cost.ts";
import { existingRules, readRuleDecisions } from "../recipe/learn.ts";
import type { RuleDecision } from "../recipe/learn.ts";

export interface SessionCostEntry {
  /** Request ids this cost covers, e.g. ["005"] or ["008","009","010","011"]. */
  requests: string[];
  /** USD as entered by the user. */
  usd: number;
  /** Optional note, e.g. how the figure was grouped when entered. */
  note?: string;
}

export interface SessionCosts {
  entries: SessionCostEntry[];
  knownUsd: number;
  knownRequests: string[];
  allRequests: string[];
  unknownRequests: string[];
  /** False while any teacher request has no entered cost. */
  complete: boolean;
}

export interface ModelCallSummary {
  role: "teacher" | "student";
  model: string;
  modelClass: "open" | "closed" | "unknown";
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  unpricedCalls: number;
  costSources: string[];
}

export interface BatchSummary {
  index: number;
  depth: number;
  files: number;
  firstTry: number;
  passedOnRetry: number;
  repaired: number;
  needsHuman: number;
  pending: number;
  failed: number;
  /** firstTry / files (0–1). */
  firstTryRate: number;
  test: { verdict: string; passed: number | null; failed: number | null; exitCode: number | null } | undefined;
}

export interface FileSummary {
  from: string;
  target: string;
  status: FileRecord["status"];
  batch: number | null;
  covering: boolean;
  firstTry: boolean;
  passedOnRetry: boolean;
  repairedByTeacher: boolean;
  attempts: number;
  repairRounds: number;
  recipeVersion: number | null;
  models: string[];
  reasons: string[];
}

export interface Report {
  schemaVersion: 1;
  generatedAt: string;
  repo: {
    name: string;
    branch: string;
    baseBranch: string;
    baseCommit: string;
    startedAt: string;
    teacherMode: string;
    provider: string;
  };
  files: {
    total: number;
    covering: number;
    student: number;
    passedFirstTry: number;
    passedOnRetry: number;
    repaired: number;
    needsHuman: number;
    pending: number;
    failed: number;
    firstTryRateStudent: number;
    firstTryRateAll: number;
  };
  escapeHatches: { count: number; strictnessScore: number; filesScanned: number };
  typeWorkarounds: {
    kind: string;
    count: number;
    files: Array<{ file: string; count: number; occurrences: TypeWorkaround[] }>;
  };
  tests: {
    baseline: { passed: number | null; failed: number | null; exitCode: number | null } | null;
    final: { passed: number | null; failed: number | null; exitCode: number | null; verdict: string } | null;
  };
  calls: {
    total: number;
    byModel: ModelCallSummary[];
    tokens: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  };
  costs: {
    studentApi: { usd: number; calls: number; unpricedCalls: number; note: string };
    teacherEstimate: { usd: number; calls: number; note: string };
    teacherApi: { usd: number; calls: number; note: string };
    lithifyApiEquivalent: { usd: number; note: string };
    sessionCosts: SessionCosts & { note: string };
    allTeacherEstimate: {
      /** Low end of the range: one-pass Claude run (see lowMethod). */
      lowUsd: number;
      /** High end of the range: every logged call priced at teacher list prices. */
      highUsd: number;
      /** Same as highUsd (kept for readers of older report.json files). */
      usd: number;
      teacherModel: string;
      pricing: ModelPricing;
      method: string;
      lowMethod: string;
      label: "estimate";
      comparison: string;
      studentTokensUsd: number;
      teacherTokensUsd: number;
      lowInputUsd: number;
      lowFinalOutputTokens: number;
      lowFinalOutputUsd: number;
      lowFinalOutputFiles: number;
      lowTeacherSetupUsd: number;
      lowTeacherSetupCalls: number;
    };
  };
  recipe: {
    currentVersion: number;
    ruleCount: number;
    tokenEstimate: number;
    versions: Array<{ version: number; path: string; tokenEstimate: number; ruleCount: number }>;
    rulesAdded: RuleDecision[];
    otherDecisions: RuleDecision[];
  };
  batches: BatchSummary[];
  runtime: { identical: number; changed: number; total: number };
  files_detail: FileSummary[];
  notes: string[];
}

export interface ReportOptions {
  /** Target repo root (or a `.lithify` directory). */
  repoRoot: string;
  /** Optional user-entered Claude session costs. */
  sessionCosts?: SessionCostEntry[];
  /** Config to price models with (defaults to the target repo's config). */
  config?: LithifyConfig;
  now?: Date;
}

/** Parse a user-entered session-costs file. Accepts:
 *  - `{ "entries": [{ "requests": ["005"], "usd": 0.98 }] }`
 *  - an array of entries
 *  - a map `{ "005": 0.98, "008-011": 2.70 }`
 */
export function parseSessionCosts(raw: unknown): SessionCostEntry[] {
  const entryFrom = (requests: string[], usd: unknown, note?: unknown): SessionCostEntry => {
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) {
      throw new Error(`Invalid session cost for ${requests.join(", ")}: expected a non-negative number.`);
    }
    const ids = requests.flatMap(expandRequestId);
    return {
      requests: ids,
      usd,
      ...(typeof note === "string" ? { note } : {}),
    };
  };
  const asEntry = (value: unknown): SessionCostEntry => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("Session cost entry must be an object with requests and usd.");
    }
    const record = value as Record<string, unknown>;
    const requests = Array.isArray(record["requests"])
      ? (record["requests"] as unknown[]).map(String)
      : typeof record["requests"] === "string"
        ? [record["requests"]]
        : [];
    return entryFrom(requests, record["usd"], record["note"]);
  };
  if (Array.isArray(raw)) return raw.map(asEntry);
  if (typeof raw === "object" && raw !== null) {
    const record = raw as Record<string, unknown>;
    if (Array.isArray(record["entries"])) return (record["entries"] as unknown[]).map(asEntry);
    const out: SessionCostEntry[] = [];
    for (const [key, value] of Object.entries(record)) {
      if (key === "currency" || key === "note") continue;
      out.push(entryFrom([key], value));
    }
    return out;
  }
  throw new Error("Session costs file must contain a JSON object or array.");
}

/** "005" stays "005"; "008-011" expands to ["008","009","010","011"]. */
function expandRequestId(id: string): string[] {
  const trimmed = id.trim();
  const range = /^(\d+)\s*-\s*(\d+)$/.exec(trimmed);
  if (range === null) return [trimmed.padStart(3, "0")];
  const start = Number(range[1]);
  const end = Number(range[2]);
  if (end < start) return [trimmed];
  const out: string[] = [];
  for (let n = start; n <= end; n++) out.push(String(n).padStart(3, "0"));
  return out;
}

export function readSessionCostsFile(file: string): SessionCostEntry[] {
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  return parseSessionCosts(raw);
}

/** Resolve a CLI path (repo root or `.lithify` dir) to repoRoot + lithifyDir. */
export function resolveRunPaths(target: string): { repoRoot: string; lithifyDir: string } {
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) throw new Error(`No such directory: ${abs}`);
  if (path.basename(abs) === ".lithify" || fs.existsSync(path.join(abs, "pipeline.json"))) {
    return { repoRoot: path.dirname(abs), lithifyDir: abs };
  }
  return { repoRoot: abs, lithifyDir: path.join(abs, ".lithify") };
}

function isFirstTry(rec: FileRecord): boolean {
  if (rec.status !== "passed") return false;
  return rec.firstTry ?? (rec.attempts === 1 && rec.rechecked?.firstTry !== false);
}

function readJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Build the report entirely from the run's logs (`.lithify/`) and, for the
 *  strictness/type-workaround scan, the migrated files on disk (read-only). */
export function buildReport(options: ReportOptions): Report {
  const abs = path.resolve(options.repoRoot);
  const { lithifyDir } = fs.existsSync(path.join(abs, ".lithify", "pipeline.json"))
    ? { lithifyDir: path.join(abs, ".lithify") }
    : path.basename(abs) === ".lithify"
      ? { lithifyDir: abs }
      : { lithifyDir: path.join(abs, ".lithify") };
  const repoRoot = path.basename(abs) === ".lithify" ? path.dirname(abs) : abs;
  const config = options.config ?? safeTargetConfig(repoRoot);
  const state = readPipelineState(repoRoot);
  if (state === undefined) {
    throw new Error(`No Lithify run found: ${path.join(lithifyDir, "pipeline.json")} does not exist.`);
  }
  const attempts = readAttempts(repoRoot);
  const calls = readCalls(lithifyDir);
  const ruleDecisions = readRuleDecisions(repoRoot);
  const scan = readJson<{ files?: Array<{ path: string; lines: number; cluster: string; imports: string[] }> }>(
    path.join(lithifyDir, "scan.json"),
    {},
  );
  const runtimeChecks = readJson<Record<string, { status?: string }>>(
    path.join(lithifyDir, "runtime-check.json"),
    {},
  );

  const notes: string[] = [];

  // ---- Files & outcomes ---------------------------------------------------
  const coveringFrom = Object.keys(state.coveringTargets);
  const coveringNeedsHumanFrom = Object.keys(state.coveringNeedsHuman ?? {});
  const coveringCount = coveringFrom.length + coveringNeedsHumanFrom.length;
  const studentRecords = Object.values(state.files);
  const studentCount = studentRecords.length;
  const passedFirstTry = studentRecords.filter(isFirstTry).length;
  const passedOnRetry = studentRecords.filter(
    (r) => r.status === "passed" && !isFirstTry(r),
  ).length;
  const repaired = studentRecords.filter((r) => r.status === "repaired").length;
  const needsHumanStudent = studentRecords.filter((r) => r.status === "needs-human").length;
  const pending = studentRecords.filter((r) => r.status === "pending").length;
  const failed = studentRecords.filter((r) => r.status === "failed").length;
  const needsHuman = needsHumanStudent + coveringNeedsHumanFrom.length;
  const totalFiles = coveringCount + studentCount;

  // Explanations computed from the logs (never hard-coded expectations).
  const passedAttemptsWithoutFlag = attempts.filter(
    (a) => a.role === "student" && a.result === "passed" && a.firstTry === undefined,
  ).length;
  if (passedAttemptsWithoutFlag > 0) {
    notes.push(
      `${passedAttemptsWithoutFlag} passing student attempt record(s) predate the explicit firstTry flag; ` +
        "they were counted as first-try because they passed on attempt 1 and no repair or retry was involved.",
    );
  }
  const recheckedAccepted = studentRecords.filter((r) => r.rechecked?.accepted === true);
  if (recheckedAccepted.length > 0) {
    const firstTryRechecked = recheckedAccepted.filter(isFirstTry).length;
    notes.push(
      `${recheckedAccepted.length} file(s) were accepted on resume by rechecking a saved version with no model call ` +
        `(${recheckedAccepted.map((r) => r.from).join(", ")}); counted as first-try: ${firstTryRechecked}, ` +
        `passed-on-retry: ${recheckedAccepted.length - firstTryRechecked}.`,
    );
  }
  if (studentRecords.some((r) => r.status === "repaired" && (r.repairRounds ?? 0) > 1)) {
    notes.push("Some files needed more than one teacher repair round.");
  }

  // ---- Strictness and `as never` workarounds (read-only scan) -------------
  const migratedTargets = [
    ...Object.values(state.coveringTargets),
    ...studentRecords.filter((r) => r.status === "passed" || r.status === "repaired").map((r) => r.target),
  ];
  let escapeHatchCount = 0;
  const perFileScores: number[] = [];
  const workaroundByFile: Array<{ file: string; count: number; occurrences: TypeWorkaround[] }> = [];
  let filesScanned = 0;
  for (const target of [...new Set(migratedTargets)].sort()) {
    const fileAbs = path.join(repoRoot, ...target.split("/"));
    if (!fs.existsSync(fileAbs)) continue;
    filesScanned += 1;
    const source = fs.readFileSync(fileAbs, "utf8");
    const hatches = findEscapeHatches(target, source);
    escapeHatchCount += hatches.length;
    perFileScores.push(strictnessScore(hatches.length));
    const workarounds = findTypeWorkarounds(target, source);
    if (workarounds.length > 0) {
      workaroundByFile.push({ file: target, count: workarounds.length, occurrences: workarounds });
    }
  }
  if (filesScanned === 0) {
    notes.push(
      "Migrated files were not readable at report time, so the escape-hatch and `as never` counts come from the " +
        "final project check recorded in the run log only.",
    );
  } else if (filesScanned < new Set(migratedTargets).size) {
    notes.push(
      `Only ${filesScanned} of ${new Set(migratedTargets).size} migrated files were readable for the strictness scan.`,
    );
  }
  const strictnessScoreValue =
    perFileScores.length === 0
      ? state.finalProjectCheck?.ok === false
        ? 0
        : 100
      : Math.round(perFileScores.reduce((a, b) => a + b, 0) / perFileScores.length);
  if (filesScanned === 0 && state.finalProjectCheck !== undefined) {
    escapeHatchCount = state.finalProjectCheck.errorCount;
  }
  const workaroundCount = workaroundByFile.reduce((sum, f) => sum + f.count, 0);
  const workaroundLineCount = workaroundByFile.reduce(
    (sum, f) => sum + new Set(f.occurrences.map((o) => o.line)).size,
    0,
  );
  if (workaroundCount > workaroundLineCount) {
    notes.push(
      `The ${workaroundCount} \`as never\` assertions sit on ${workaroundLineCount} lines in ` +
        `${workaroundByFile.length} file(s): some lines contain more than one assertion.`,
    );
  }

  // ---- Tests --------------------------------------------------------------
  const lastBatchWithTest = [...(state.plan?.batches ?? [])].reverse().find((b) => b.test !== undefined);
  const finalTestResult = state.finalTest ?? lastBatchWithTest?.test;
  const tests = {
    baseline:
      state.testBaseline === null || state.testBaseline === undefined
        ? null
        : {
            passed: state.testBaseline.passed,
            failed: state.testBaseline.failed,
            exitCode: state.testBaseline.exitCode,
          },
    final:
      finalTestResult === undefined
        ? null
        : {
            passed: finalTestResult.passed,
            failed: finalTestResult.failed,
            exitCode: finalTestResult.exitCode,
            verdict: finalTestResult.verdict,
          },
  };

  // ---- Calls by model -----------------------------------------------------
  const byModelMap = new Map<string, ModelCallSummary>();
  for (const call of calls) {
    const key = `${call.role}:${call.model}`;
    const entry =
      byModelMap.get(key) ??
      ({
        role: call.role,
        model: call.model,
        modelClass: "unknown",
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        unpricedCalls: 0,
        costSources: [],
      } satisfies ModelCallSummary);
    entry.calls += 1;
    entry.inputTokens += call.inputTokens ?? 0;
    entry.outputTokens += call.outputTokens ?? 0;
    entry.cacheReadTokens += call.cacheReadTokens ?? 0;
    entry.cacheWriteTokens += call.cacheWriteTokens ?? 0;
    if (call.costUsd === null || call.costUsd === undefined) entry.unpricedCalls += 1;
    else entry.costUsd += call.costUsd;
    if (call.modelClass !== undefined) entry.modelClass = call.modelClass;
    if (call.costSource !== undefined && !entry.costSources.includes(call.costSource)) {
      entry.costSources.push(call.costSource);
    }
    byModelMap.set(key, entry);
  }
  const byModel = [...byModelMap.values()].sort(
    (a, b) => a.role.localeCompare(b.role) || b.costUsd - a.costUsd || a.model.localeCompare(b.model),
  );
  for (const m of byModel) m.costUsd = round8(m.costUsd);
  const tokens = {
    inputTokens: calls.reduce((s, c) => s + (c.inputTokens ?? 0), 0),
    outputTokens: calls.reduce((s, c) => s + (c.outputTokens ?? 0), 0),
    cacheReadTokens: calls.reduce((s, c) => s + (c.cacheReadTokens ?? 0), 0),
    cacheWriteTokens: calls.reduce((s, c) => s + (c.cacheWriteTokens ?? 0), 0),
  };

  // ---- Costs --------------------------------------------------------------
  const studentCalls = calls.filter((c) => c.role === "student");
  const teacherCalls = calls.filter((c) => c.role === "teacher");
  const teacherApiCalls = teacherCalls.filter((c) => c.mode === "api");
  const teacherEstimateCalls = teacherCalls.filter((c) => c.mode === "handoff");
  const studentApiUsd = round8(sumCost(studentCalls));
  const teacherEstimateUsd = round8(sumCost(teacherEstimateCalls));
  const teacherApiUsd = round8(sumCost(teacherApiCalls));
  const lithifyApiEquivalentUsd = round8(studentApiUsd + teacherEstimateUsd + teacherApiUsd);

  // Attempt-cost vs calls-cost check (the calls log is authoritative).
  const studentAttemptCost = sumCost(
    attempts.filter((a) => a.role === "student").map((a) => ({ costUsd: a.costUsd })),
  );
  if (Math.abs(studentAttemptCost - studentApiUsd) > 0.000001) {
    notes.push(
      `Per-attempt student cost sums to $${studentAttemptCost.toFixed(4)} while calls.jsonl sums to ` +
        `$${studentApiUsd.toFixed(4)}; the report uses calls.jsonl (one record per billed model call). ` +
        "The difference comes from attempts whose call was cut off or aborted without a recorded cost, or whose usage was logged only on the call.",
    );
  }
  const teacherAttemptCost = sumCost(
    attempts.filter((a) => a.role === "teacher").map((a) => ({ costUsd: a.costUsd })),
  );
  if (Math.abs(teacherAttemptCost - teacherEstimateUsd) > 0.000001) {
    notes.push(
      "Teacher attempt records repeat the cost of a grouped request on each file it covered, so their sum is not " +
        "a cost total; the report uses calls.jsonl (one record per teacher request).",
    );
  }

  // Session costs entered by the user (optional, separate).
  const allRequests = listTeacherRequests(lithifyDir);
  const sessionEntries = (options.sessionCosts ?? []).map((entry) => ({
    ...entry,
    requests: entry.requests.flatMap(expandRequestId),
  }));
  const knownRequests = [...new Set(sessionEntries.flatMap((e) => e.requests))].sort();
  const unknownRequests = allRequests.filter((r) => !knownRequests.includes(r));
  const sessionCosts: SessionCosts & { note: string } = {
    entries: sessionEntries,
    knownUsd: round8(sessionEntries.reduce((s, e) => s + e.usd, 0)),
    knownRequests,
    allRequests,
    unknownRequests,
    complete: allRequests.length > 0 && unknownRequests.length === 0 && knownRequests.every((r) => allRequests.includes(r)),
    note:
      sessionEntries.length === 0
        ? "No user-entered Claude session costs were supplied; all teacher session costs are unknown."
        : allRequests.length > 0 && unknownRequests.length === 0
          ? "User-entered Claude Code session costs (separate from API costs; not included in the API-equivalent total)."
          : `User-entered Claude Code session costs are incomplete: ${knownRequests.length} of ${allRequests.length} ` +
            `teacher request(s) have an entered cost; unknown: ${unknownRequests.join(", ") || "none"}. ` +
            "Separate from API costs and not included in the API-equivalent total.",
  };

  // All-teacher estimate from tokens, priced like the teacher actually used.
  // Shown as a range: the high end prices every logged call's tokens at the
  // teacher's list price (including retries, repairs and any runaway student
  // calls); the low end assumes a one-pass Claude run.
  const teacherModel = mostCommonModel(teacherCalls) ?? config.models.directTeacher;
  const teacherPricing =
    config.pricing[teacherModel] ?? DEFAULT_CONFIG.pricing[teacherModel] ?? DEFAULT_CONFIG.pricing["claude-sonnet-5-5"]!;
  let studentTokensUsd = 0;
  let teacherTokensUsd = 0;
  for (const call of calls) {
    const usage = {
      inputTokens: call.inputTokens ?? 0,
      outputTokens: call.outputTokens ?? 0,
      cacheReadTokens: call.cacheReadTokens ?? 0,
      cacheWriteTokens: call.cacheWriteTokens ?? 0,
    };
    const priced = computeCost(teacherPricing, usage) ?? 0;
    if (call.role === "student") studentTokensUsd += priced;
    else teacherTokensUsd += priced;
  }
  studentTokensUsd = round8(studentTokensUsd);
  teacherTokensUsd = round8(teacherTokensUsd);
  const allTeacherHighUsd = round8(studentTokensUsd + teacherTokensUsd);

  // Low end: the logged student input tokens at the teacher's list price,
  // output counted once (the final migrated .ts files' token count) and only
  // the teacher's covering-set + recipe work (the calls before the first
  // student call that touch the covering targets or recipe.md).
  let lowInputUsd = 0;
  for (const call of studentCalls) {
    lowInputUsd +=
      computeCost(teacherPricing, {
        inputTokens: call.inputTokens ?? 0,
        outputTokens: 0,
        cacheReadTokens: call.cacheReadTokens ?? 0,
        cacheWriteTokens: call.cacheWriteTokens ?? 0,
      }) ?? 0;
  }
  lowInputUsd = round8(lowInputUsd);
  let lowFinalOutputTokens = 0;
  let lowFinalOutputFiles = 0;
  let lowOutputFallbackTokens = 0;
  for (const rec of studentRecords) {
    if (rec.status !== "passed" && rec.status !== "repaired") continue;
    const targetAbs = path.join(repoRoot, ...rec.target.split("/"));
    if (fs.existsSync(targetAbs)) {
      lowFinalOutputTokens += estimateTokens(fs.readFileSync(targetAbs, "utf8"));
      lowFinalOutputFiles += 1;
    } else {
      // Target not readable: fall back to the logged output for this file's calls.
      for (const call of studentCalls) {
        if ((call.file ?? call.files?.[0]) === rec.target) lowOutputFallbackTokens += call.outputTokens ?? 0;
      }
    }
  }
  if (lowOutputFallbackTokens > 0) {
    lowFinalOutputTokens += lowOutputFallbackTokens;
    notes.push(
      `${lowOutputFallbackTokens} output token(s) in the low-end all-teacher estimate come from the call log because ` +
        "some migrated files were not readable at report time.",
    );
  }
  const lowFinalOutputUsd = round8(
    computeCost(teacherPricing, {
      inputTokens: 0,
      outputTokens: lowFinalOutputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }) ?? 0,
  );
  const coveringTargetSet = new Set(Object.values(state.coveringTargets));
  const firstStudentTs = calls.find((c) => c.role === "student")?.timestamp;
  let lowTeacherSetupUsd = 0;
  let lowTeacherSetupCalls = 0;
  for (const call of teacherCalls) {
    const callFiles = call.files ?? (call.file !== undefined ? [call.file] : []);
    const isRecipeCall = callFiles.includes(".lithify/recipe.md");
    const isCoveringCall = callFiles.length > 0 && callFiles.every((f) => coveringTargetSet.has(f));
    if (!isRecipeCall && !isCoveringCall) continue;
    if (firstStudentTs !== undefined && call.timestamp >= firstStudentTs) continue;
    lowTeacherSetupUsd += call.costUsd ?? 0;
    lowTeacherSetupCalls += 1;
  }
  lowTeacherSetupUsd = round8(lowTeacherSetupUsd);
  const allTeacherLowUsd = round8(lowInputUsd + lowFinalOutputUsd + lowTeacherSetupUsd);

  // Share of student output tokens in the largest student calls (context for
  // why the high end is high).
  const studentOutputs = studentCalls.map((c) => c.outputTokens ?? 0).sort((a, b) => b - a);
  const studentOutputTotal = studentOutputs.reduce((s, n) => s + n, 0);
  const topOutputs = studentOutputs.slice(0, 5).reduce((s, n) => s + n, 0);
  const topShare = studentOutputTotal > 0 ? topOutputs / studentOutputTotal : 0;

  const priceStr = (n: number) => `$${n.toFixed(2)}/M`;
  const allTeacherMethod =
    `Every call in calls.jsonl (student and teacher) is priced at the teacher model used in this run ` +
    `(${teacherModel}) API list price: input ${priceStr(teacherPricing.inputPerMillion)}, ` +
    `cached read ${priceStr(teacherPricing.cachedReadPerMillion ?? 0)}, ` +
    `cache write ${priceStr(teacherPricing.cacheWritePerMillion ?? 0)}, output ${priceStr(teacherPricing.outputPerMillion)}, ` +
    `using the recorded token counts (student calls: ${studentCalls.reduce((s, c) => s + (c.inputTokens ?? 0), 0)} input, ` +
    `${studentCalls.reduce((s, c) => s + (c.cacheReadTokens ?? 0), 0)} cached read, ` +
    `${studentCalls.reduce((s, c) => s + (c.outputTokens ?? 0), 0)} output; teacher calls: ` +
    `${teacherCalls.reduce((s, c) => s + (c.inputTokens ?? 0), 0)} input, ` +
    `${teacherCalls.reduce((s, c) => s + (c.outputTokens ?? 0), 0)} output). It assumes Claude would produce the same ` +
    "token counts for the same work, including retries, repairs and any unusually long student outputs" +
    (topShare >= 0.25
      ? ` (the 5 largest student calls alone are ${(topShare * 100).toFixed(1)}% of student output tokens)`
      : "") +
    "; it excludes interactive-session overhead and calls that failed with no usage recorded.";
  const allTeacherLowMethod =
    `Claude does the same work in one pass. Input is the logged student input ` +
    `(${studentCalls.reduce((s, c) => s + (c.inputTokens ?? 0), 0)} input + ` +
    `${studentCalls.reduce((s, c) => s + (c.cacheReadTokens ?? 0), 0)} cached read + ` +
    `${studentCalls.reduce((s, c) => s + (c.cacheWriteTokens ?? 0), 0)} cache write tokens) at the teacher list price; ` +
    `output is counted once — the token count of the final migrated .ts files (${lowFinalOutputTokens} tokens across ` +
    `${lowFinalOutputFiles} file(s), ~4 chars per token) instead of the ` +
    `${studentCalls.reduce((s, c) => s + (c.outputTokens ?? 0), 0)} output tokens the open models actually produced; ` +
    `plus the teacher's covering-set and recipe work (${lowTeacherSetupCalls} call(s) before the first student call, ` +
    `$${lowTeacherSetupUsd.toFixed(4)}). It assumes Claude needs no retries or repairs after the covering set and ` +
    "excludes interactive-session overhead.";
  const comparison =
    `All-Claude estimate (list prices, estimate only): $${allTeacherLowUsd.toFixed(4)} (low) to ` +
    `$${allTeacherHighUsd.toFixed(4)} (high). Lithify API-equivalent total: $${lithifyApiEquivalentUsd.toFixed(4)}. ` +
    `Known interactive Claude session costs: $${sessionCosts.knownUsd.toFixed(2)} (${sessionCosts.complete ? "complete" : "incomplete"})` +
    (sessionCosts.knownUsd > teacherEstimateUsd
      ? ` — already higher than the $${teacherEstimateUsd.toFixed(4)} teacher estimate.`
      : ".");

  // ---- Recipe -------------------------------------------------------------
  const recipeVersions = listRecipeVersions(lithifyDir);
  const recipePath = path.join(lithifyDir, "recipe.md");
  const currentRecipeText = fs.existsSync(recipePath) ? fs.readFileSync(recipePath, "utf8") : "";
  const currentVersion = recipeVersions.length > 0 ? recipeVersions[recipeVersions.length - 1]!.version : 0;
  const recipe = {
    currentVersion,
    ruleCount: existingRules(currentRecipeText).length,
    tokenEstimate: estimateTokens(currentRecipeText),
    versions: recipeVersions,
    rulesAdded: ruleDecisions.filter((d) => d.outcome === "added"),
    otherDecisions: ruleDecisions.filter((d) => d.outcome !== "added"),
  };

  // ---- Batches ------------------------------------------------------------
  const batches: BatchSummary[] = (state.plan?.batches ?? []).map((batch) => {
    const records = batch.files.map((f) => state.files[f]).filter((r): r is FileRecord => r !== undefined);
    const firstTry = records.filter(isFirstTry).length;
    const onRetry = records.filter((r) => r.status === "passed" && !isFirstTry(r)).length;
    return {
      index: batch.index,
      depth: batch.depth,
      files: batch.files.length,
      firstTry,
      passedOnRetry: onRetry,
      repaired: records.filter((r) => r.status === "repaired").length,
      needsHuman: records.filter((r) => r.status === "needs-human").length,
      pending: records.filter((r) => r.status === "pending").length,
      failed: records.filter((r) => r.status === "failed").length,
      firstTryRate: batch.files.length === 0 ? 0 : Math.round((firstTry / batch.files.length) * 1000) / 1000,
      test:
        batch.test === undefined
          ? undefined
          : {
              verdict: batch.test.verdict,
              passed: batch.test.passed,
              failed: batch.test.failed,
              exitCode: batch.test.exitCode,
            },
    };
  });

  // ---- Runtime equivalence ------------------------------------------------
  const runtimeValues = Object.values(runtimeChecks);
  const runtime = {
    identical: runtimeValues.filter((r) => r.status === "runtime identical").length,
    changed: runtimeValues.filter((r) => r.status === "runtime changed").length,
    total: runtimeValues.length,
  };

  // ---- Per-file detail ----------------------------------------------------
  const modelsByFile = new Map<string, Set<string>>();
  for (const a of attempts) {
    if (a.model === null) continue;
    const set = modelsByFile.get(a.file) ?? new Set<string>();
    set.add(a.model);
    modelsByFile.set(a.file, set);
  }
  const filesDetail: FileSummary[] = [
    ...coveringFrom.map((from) => ({
      from,
      target: state.coveringTargets[from]!,
      status: "passed" as FileRecord["status"],
      batch: null,
      covering: true,
      firstTry: false,
      passedOnRetry: false,
      repairedByTeacher: true,
      attempts: 1,
      repairRounds: 0,
      recipeVersion: 1,
      models: [],
      reasons: [],
    })),
    ...studentRecords
      .slice()
      .sort((a, b) => (a.batch - b.batch) || a.from.localeCompare(b.from))
      .map((r) => ({
        from: r.from,
        target: r.target,
        status: r.status,
        batch: r.batch,
        covering: false,
        firstTry: isFirstTry(r),
        passedOnRetry: r.status === "passed" && !isFirstTry(r),
        repairedByTeacher: r.status === "repaired",
        attempts: r.attempts,
        repairRounds: r.repairRounds ?? 0,
        recipeVersion: r.recipeVersion ?? null,
        models: [...(modelsByFile.get(r.from) ?? new Set<string>())].sort(),
        reasons: r.reasons.slice(0, 5),
      })),
  ];

  return {
    schemaVersion: 1,
    generatedAt: (options.now ?? new Date()).toISOString(),
    repo: {
      name: path.basename(repoRoot),
      branch: state.branch,
      baseBranch: state.baseBranch,
      baseCommit: state.baseCommit,
      startedAt: state.startedAt,
      teacherMode: state.options.teacherMode,
      provider: state.options.provider,
    },
    files: {
      total: totalFiles,
      covering: coveringCount,
      student: studentCount,
      passedFirstTry,
      passedOnRetry,
      repaired,
      needsHuman,
      pending,
      failed,
      firstTryRateStudent: studentCount === 0 ? 0 : Math.round((passedFirstTry / studentCount) * 1000) / 1000,
      firstTryRateAll: totalFiles === 0 ? 0 : Math.round((passedFirstTry / totalFiles) * 1000) / 1000,
    },
    escapeHatches: { count: escapeHatchCount, strictnessScore: strictnessScoreValue, filesScanned },
    typeWorkarounds: {
      kind: "as never",
      count: workaroundCount,
      files: workaroundByFile,
    },
    tests,
    calls: { total: calls.length, byModel, tokens },
    costs: {
      studentApi: {
        usd: studentApiUsd,
        calls: studentCalls.length,
        unpricedCalls: studentCalls.filter((c) => c.costUsd === null || c.costUsd === undefined).length,
        note: "Actual API charges for student calls (usage.cost or config prices, as logged in calls.jsonl).",
      },
      teacherEstimate: {
        usd: teacherEstimateUsd,
        calls: teacherEstimateCalls.length,
        note:
          "Teacher work done in handoff mode, priced at API list prices from estimated tokens; " +
          "an estimate, never a real API charge.",
      },
      teacherApi: {
        usd: teacherApiUsd,
        calls: teacherApiCalls.length,
        note: "Actual API charges for teacher calls (none in handoff mode).",
      },
      lithifyApiEquivalent: {
        usd: lithifyApiEquivalentUsd,
        note: "Student API cost + teacher API cost + teacher list-price estimate. Excludes user-entered session costs.",
      },
      sessionCosts,
      allTeacherEstimate: {
        lowUsd: allTeacherLowUsd,
        highUsd: allTeacherHighUsd,
        usd: allTeacherHighUsd,
        teacherModel,
        pricing: teacherPricing,
        method: allTeacherMethod,
        lowMethod: allTeacherLowMethod,
        label: "estimate",
        comparison,
        studentTokensUsd,
        teacherTokensUsd,
        lowInputUsd,
        lowFinalOutputTokens,
        lowFinalOutputUsd,
        lowFinalOutputFiles,
        lowTeacherSetupUsd,
        lowTeacherSetupCalls,
      },
    },
    recipe,
    batches,
    runtime,
    files_detail: filesDetail,
    notes,
  };
}

function sumCost(calls: ReadonlyArray<{ costUsd: number | null | undefined }>): number {
  return calls.reduce((sum, c) => sum + (typeof c.costUsd === "number" ? c.costUsd : 0), 0);
}

function round8(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

function mostCommonModel(calls: readonly CallLogEntry[]): string | undefined {
  const counts = new Map<string, number>();
  for (const c of calls) counts.set(c.model, (counts.get(c.model) ?? 0) + 1);
  let best: string | undefined;
  let bestCount = 0;
  for (const [model, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== undefined && model < best)) {
      best = model;
      bestCount = count;
    }
  }
  return best;
}

function listTeacherRequests(lithifyDir: string): string[] {
  const dir = path.join(lithifyDir, "teacher");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .map((name) => /^request-(\d+)\.md$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[1]!)
    .sort();
}

function listRecipeVersions(
  lithifyDir: string,
): Array<{ version: number; path: string; tokenEstimate: number; ruleCount: number }> {
  if (!fs.existsSync(lithifyDir)) return [];
  return fs
    .readdirSync(lithifyDir)
    .map((name) => /^recipe\.v(\d+)\.md$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => {
      const version = Number(m[1]);
      const file = path.join(lithifyDir, `recipe.v${version}.md`);
      const text = fs.readFileSync(file, "utf8");
      return {
        version,
        path: `.lithify/recipe.v${version}.md`,
        tokenEstimate: estimateTokens(text),
        ruleCount: existingRules(text).length,
      };
    })
    .sort((a, b) => a.version - b.version);
}

function safeTargetConfig(repoRoot: string): LithifyConfig {
  try {
    return loadTargetConfig(repoRoot);
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

// ---- Markdown rendering ----------------------------------------------------

function usd(value: number, digits = 4): string {
  return `$${value.toFixed(digits)}`;
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

/** Render LITHIFY_REPORT.md from a Report. */
export function renderReportMarkdown(report: Report): string {
  const lines: string[] = [];
  const f = report.files;
  const c = report.costs;
  lines.push(`# Lithify report — ${report.repo.name}`);
  lines.push("");
  lines.push(
    `Branch \`${report.repo.branch}\` from \`${report.repo.baseBranch}\` @ \`${report.repo.baseCommit.slice(0, 8)}\` · ` +
      `provider \`${report.repo.provider}\` · teacher \`${report.repo.teacherMode}\` · started ${report.repo.startedAt}`,
  );
  lines.push("");
  lines.push("## Outcomes");
  lines.push("");
  lines.push("| Measure | Value |");
  lines.push("|---|---|");
  lines.push(`| Files | ${f.total} (${f.covering} covering set + ${f.student} student) |`);
  lines.push(`| Passed first try | ${f.passedFirstTry} of ${f.student} (${pct(f.firstTryRateStudent)}) |`);
  lines.push(`| Passed on retry | ${f.passedOnRetry} |`);
  lines.push(`| Repaired by teacher | ${f.repaired} |`);
  lines.push(`| Needs human | ${f.needsHuman} |`);
  if (f.pending > 0 || f.failed > 0) lines.push(`| Pending / failed | ${f.pending} / ${f.failed} |`);
  lines.push(`| Escape hatches | ${report.escapeHatches.count} (strictness score ${report.escapeHatches.strictnessScore}) |`);
  lines.push(`| \`as never\` type workarounds | ${report.typeWorkarounds.count} in ${report.typeWorkarounds.files.length} file(s) |`);
  if (report.tests.baseline !== null) {
    lines.push(
      `| Tests before migration | ${report.tests.baseline.passed ?? "?"} passing, ${report.tests.baseline.failed ?? "?"} failing (exit ${report.tests.baseline.exitCode ?? "?"}) |`,
    );
  }
  if (report.tests.final !== null) {
    lines.push(
      `| Tests after migration | ${report.tests.final.passed ?? "?"} passing, ${report.tests.final.failed ?? "?"} failing (exit ${report.tests.final.exitCode ?? "?"}, ${report.tests.final.verdict}) |`,
    );
  }
  lines.push(
    `| Runtime equivalence | ${report.runtime.identical} identical, ${report.runtime.changed} changed (${report.runtime.total} checked) |`,
  );
  lines.push("");

  lines.push("## Cost");
  lines.push("");
  lines.push("| Cost | USD | Note |");
  lines.push("|---|---|---|");
  lines.push(`| Student API (open models) | ${usd(c.studentApi.usd)} | ${c.studentApi.calls} calls; ${c.studentApi.note} |`);
  lines.push(`| Teacher estimate (Claude, handoff) | ${usd(c.teacherEstimate.usd)} | ${c.teacherEstimate.calls} calls; ${c.teacherEstimate.note} |`);
  if (c.teacherApi.calls > 0) {
    lines.push(`| Teacher API (Claude) | ${usd(c.teacherApi.usd)} | ${c.teacherApi.calls} calls; ${c.teacherApi.note} |`);
  }
  const sessionNote =
    c.sessionCosts.entries.length > 0 && c.sessionCosts.knownUsd > c.teacherEstimate.usd
      ? ` Known interactive Claude session costs (${usd(c.sessionCosts.knownUsd, 2)}, ${
          c.sessionCosts.complete ? "complete" : "incomplete"
        }) are higher than the ${usd(c.teacherEstimate.usd)} estimate.`
      : "";
  lines.push(
    `| **Lithify API-equivalent total** | **${usd(c.lithifyApiEquivalent.usd)}** | ${c.lithifyApiEquivalent.note} ${sessionNote.trim()} |`,
  );
  lines.push(
    `| All-teacher estimate (range) | **${usd(c.allTeacherEstimate.lowUsd)} – ${usd(c.allTeacherEstimate.highUsd)}** | ` +
      "**Estimate range**, not a bill. Low: a one-pass Claude run (output counted once, from the final .ts files). " +
      "High: every logged call's tokens at the teacher's list price. See below. |",
  );
  lines.push("");
  lines.push("### How the all-teacher range is computed");
  lines.push("");
  lines.push(`- **Low (${usd(c.allTeacherEstimate.lowUsd)}):** ${c.allTeacherEstimate.lowMethod}`);
  lines.push(`- **High (${usd(c.allTeacherEstimate.highUsd)}):** ${c.allTeacherEstimate.method}`);
  lines.push("");
  lines.push(`**Comparison (like for like, API list prices):** ${c.allTeacherEstimate.comparison}`);
  lines.push("");
  lines.push("### User-entered Claude session costs (separate)");
  lines.push("");
  if (c.sessionCosts.entries.length === 0) {
    lines.push(c.sessionCosts.note);
  } else {
    lines.push("| Teacher request(s) | Entered USD |");
    lines.push("|---|---|");
    for (const entry of c.sessionCosts.entries) {
      lines.push(
        `| ${entry.requests.join(", ")}${entry.note !== undefined ? ` (${entry.note})` : ""} | ${usd(entry.usd, 2)} |`,
      );
    }
    lines.push("");
    lines.push(`Known subtotal: ${usd(c.sessionCosts.knownUsd, 2)}. ${c.sessionCosts.note}`);
    lines.push("");
    lines.push(
      `Status: **${c.sessionCosts.complete ? "complete" : "INCOMPLETE"}** — ` +
        `known requests: ${c.sessionCosts.knownRequests.join(", ") || "none"}; ` +
        `unknown requests: ${c.sessionCosts.unknownRequests.join(", ") || "none"}.`,
    );
  }
  lines.push("");

  lines.push("## Calls by model");
  lines.push("");
  lines.push("| Role | Model | Class | Calls | Input tokens | Output tokens | Cached read | Cost USD | Cost source |");
  lines.push("|---|---|---|---:|---:|---:|---:|---:|---|");
  for (const m of report.calls.byModel) {
    lines.push(
      `| ${m.role} | \`${m.model}\` | ${m.modelClass} | ${m.calls} | ${m.inputTokens} | ${m.outputTokens} | ` +
        `${m.cacheReadTokens} | ${usd(m.costUsd)} | ${m.costSources.join(", ")} |`,
    );
  }
  lines.push("");
  lines.push(
    `Total tokens: ${report.calls.tokens.inputTokens} input, ${report.calls.tokens.outputTokens} output, ` +
      `${report.calls.tokens.cacheReadTokens} cached read, ${report.calls.tokens.cacheWriteTokens} cache write.`,
  );
  lines.push("");

  lines.push("## First-try pass rate per batch");
  lines.push("");
  lines.push("| Batch | Depth | Files | First try | On retry | Repaired | Needs human | First-try rate | Test |");
  lines.push("|---:|---:|---:|---:|---:|---:|---:|---:|---|");
  for (const b of report.batches) {
    const test = b.test === undefined ? "—" : `${b.test.verdict} (${b.test.passed ?? "?"} passing)`;
    lines.push(
      `| ${b.index + 1} | ${b.depth} | ${b.files} | ${b.firstTry} | ${b.passedOnRetry} | ${b.repaired} | ${b.needsHuman} | ${pct(b.firstTryRate)} | ${test} |`,
    );
  }
  lines.push("");

  lines.push("## Recipe and learned rules");
  lines.push("");
  lines.push(
    `Current recipe: v${report.recipe.currentVersion}, ${report.recipe.ruleCount} rules, ~${report.recipe.tokenEstimate} tokens. ` +
      `Versions: ${report.recipe.versions.map((v) => `v${v.version} (${v.ruleCount} rules, ~${v.tokenEstimate} tok)`).join(", ") || "none"}.`,
  );
  lines.push("");
  if (report.recipe.rulesAdded.length > 0) {
    lines.push("| Version | Rule | Taught by (file whose repair passed) | Reason |");
    lines.push("|---:|---|---|---|");
    for (const r of report.recipe.rulesAdded) {
      lines.push(
        `| v${r.version ?? "?"} | ${escapeCell(r.rule)} | ${r.taughtBy.map((t) => `\`${t}\``).join(", ")} | ${escapeCell(r.reason)} |`,
      );
    }
    lines.push("");
  }
  if (report.recipe.otherDecisions.length > 0) {
    lines.push("Other rule decisions:");
    for (const d of report.recipe.otherDecisions) {
      lines.push(`- ${d.outcome}: ${d.rule} — ${d.reason}`);
    }
    lines.push("");
  }

  if (report.typeWorkarounds.count > 0) {
    lines.push("## `as never` type workarounds");
    lines.push("");
    const distinctLines = report.typeWorkarounds.files.reduce(
      (sum, f) => sum + new Set(f.occurrences.map((o) => o.line)).size,
      0,
    );
    lines.push(
      `Detected with the TypeScript AST in the migrated files: ${report.typeWorkarounds.count} occurrence(s) on ` +
        `${distinctLines} line(s) in ${report.typeWorkarounds.files.length} file(s). ` +
        "These are reported as type workarounds, not escape hatches.",
    );
    lines.push("");
    for (const file of report.typeWorkarounds.files) {
      const linesText = [...new Set(file.occurrences.map((o) => o.line))].join(", ");
      lines.push(`- \`${file.file}\` (${file.count}): line(s) ${linesText}`);
    }
    lines.push("");
  }

  if (report.notes.length > 0) {
    lines.push("## Notes");
    lines.push("");
    for (const note of report.notes) lines.push(`- ${note}`);
    lines.push("");
  }
  lines.push(`_Generated by Lithify at ${report.generatedAt} from the run logs._`);
  lines.push("");
  return lines.join("\n");
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export interface WriteReportResult {
  reportJsonPath: string;
  reportMarkdownPath: string;
  report: Report;
}

/** Write report.json and LITHIFY_REPORT.md. With `outDir`, both go there;
 *  otherwise report.json goes to `.lithify/` and LITHIFY_REPORT.md to the repo root. */
export function writeReport(options: ReportOptions & { outDir?: string }): WriteReportResult {
  const { repoRoot, lithifyDir } = resolveRunPaths(options.repoRoot);
  const report = buildReport({ ...options, repoRoot });
  const outDir = options.outDir !== undefined ? path.resolve(options.outDir) : undefined;
  const reportJsonPath = outDir !== undefined ? path.join(outDir, "report.json") : path.join(lithifyDir, "report.json");
  const reportMarkdownPath =
    outDir !== undefined ? path.join(outDir, "LITHIFY_REPORT.md") : path.join(repoRoot, "LITHIFY_REPORT.md");
  fs.mkdirSync(path.dirname(reportJsonPath), { recursive: true });
  fs.mkdirSync(path.dirname(reportMarkdownPath), { recursive: true });
  fs.writeFileSync(reportJsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  fs.writeFileSync(reportMarkdownPath, renderReportMarkdown(report), "utf8");
  return { reportJsonPath, reportMarkdownPath, report };
}

export { DEFAULT_CONFIG as REPORT_DEFAULT_CONFIG };
