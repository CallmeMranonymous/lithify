import fs from "node:fs";
import path from "node:path";
import { applyEdits } from "../apply/edits.ts";
import { LITHIFY_DIAG, diag, evaluateMigration, importerBaseline } from "../apply/evaluate.ts";
import { FileGuard, contentHash } from "../apply/guard.ts";
import { originalDeclarationText } from "../apply/integrity.ts";
import type { CheckService, DiagnosticInfo } from "../check/checker.ts";
import type { LithifyConfig } from "../config.ts";
import { CostLimitError, HttpError, UsageLimitError } from "../providers/http.ts";
import type { FailInfo } from "../providers/handoff.ts";
import { classifyModel } from "../providers/models.ts";
import { PipelineStopped } from "../pipeline/errors.ts";
import { scaledMaxTokens } from "../providers/teacher.ts";
import type { TeacherChannel, TeacherReply, TeacherRequest } from "../providers/teacher.ts";
import { TeacherHandoffInterrupt, clearPendingRequest } from "../providers/handoff.ts";
import { batchRepairSystemPrompt, batchRepairUserPrompt } from "../prompts/batchRepair.ts";
import type { BatchRepairInput } from "../prompts/batchRepair.ts";
import { currentRecipe, learnRules } from "../recipe/learn.ts";
import { recordRuntimeChecks } from "../recipe/recipe.ts";
import { migratedImports } from "../apply/migratedImports.ts";
import type { PipelineLiveEvent } from "../ui/events.ts";
import { appendAttempt, readCandidate, saveCandidate } from "../pipeline/state.ts";
import type { FileRecord, PipelineState } from "../pipeline/state.ts";

/** Teacher repair rounds per file before it is marked needs-human. */
export const MAX_REPAIR_ROUNDS = 2;
/** At most this many files share one repair request. */
export const MAX_REPAIR_FILES_PER_REQUEST = 8;
/** Soft size cap for one repair request (~60 KB); a single larger file goes alone. */
export const MAX_REPAIR_REQUEST_BYTES = 60 * 1024;

export interface RepairContext {
  absRoot: string;
  state: PipelineState;
  teacher: TeacherChannel;
  checker: CheckService;
  config: LithifyConfig;
  save: () => void;
  progress: (message: string) => void;
  /** Resume: recheck saved failed candidates before any repair request. */
  recheckCandidates?: boolean;
  /** Live UI hook. */
  onEvent?: (event: PipelineLiveEvent) => void;
}

export interface RepairSummary {
  repaired: string[];
  needsHuman: string[];
  rulesAdded: number;
  /** Saved failed versions accepted on recheck (no model call). */
  rechecked: string[];
  /** Of those, the ones that were the student's unmodified first reply. */
  recheckedFirstTry: string[];
}

/**
 * BRIEF.md §6: repair failed files with the teacher, grouped.
 *
 * Each round sends ALL still-failing files in ONE request (API or handoff):
 * the original JS, the exact errors, and the student's failed version to fix
 * with edits — or, when that version is unusable (cut off, missing code),
 * a request for the whole file. Every result goes through all the usual
 * checks. After MAX_REPAIR_ROUNDS a file is needs-human with its original JS
 * restored. Rules proposed in a reply are learned only if a repair from that
 * reply passed.
 *
 * Resumable at every step: the request is rebuilt from saved state (so a
 * handoff response replays by id), and round counters only move after a
 * reply has been processed.
 */
export async function repairFailedFiles(ctx: RepairContext, froms: readonly string[]): Promise<RepairSummary> {
  const summary: RepairSummary = {
    repaired: [],
    needsHuman: [],
    rulesAdded: 0,
    rechecked: [],
    recheckedFirstTry: [],
  };
  if (ctx.recheckCandidates === true) {
    const rechecked = recheckSavedCandidates(ctx, froms);
    summary.rechecked.push(...rechecked.accepted);
    summary.recheckedFirstTry.push(...rechecked.firstTry);
  }
  const maxRounds = Math.max(1, ctx.config.maxRepairAttempts ?? MAX_REPAIR_ROUNDS);
  for (;;) {
    const group = froms
      .map((from) => ctx.state.files[from]!)
      .filter((rec) => rec.status === "failed" && (rec.repairRounds ?? 0) < maxRounds);
    if (group.length === 0) {
      // Nothing is waiting for the teacher any more (e.g. every failed
      // candidate was accepted on recheck): drop a stale pending request.
      clearPendingRequest(ctx.absRoot);
      break;
    }

    const chunks = splitRepairGroups(ctx.absRoot, group);
    for (const [chunkIndex, chunk] of chunks.entries()) {
      const inputs = chunk.inputs;
      const recipe = currentRecipe(ctx.absRoot);
      const request = repairRequest(inputs, recipe.text);
      ctx.progress(
        `Teacher repair: ${chunk.records.length} file(s) in request ${chunkIndex + 1}/${chunks.length} ` +
          `(round ${(chunk.records[0]!.repairRounds ?? 0) + 1}, recipe v${recipe.version}).`,
      );
      ctx.save();
      let reply: TeacherReply;
      try {
        reply = await ctx.teacher.ask(request); // may stop or wait for a handoff
      } catch (err) {
        if (err instanceof TeacherHandoffInterrupt) {
          if (err.replaced !== undefined) {
            ctx.progress(
              `Pending teacher request ${err.replaced.requestId} (${err.replaced.requestFile}) no longer matches ` +
                `the current state; replaced it with ${err.pending.requestId} (${err.pending.requestFile}).`,
            );
          }
          throw err;
        }
        if (err instanceof UsageLimitError) throw new PipelineStopped(err.message, "usage-limit");
        if (err instanceof CostLimitError) throw new PipelineStopped(err.message, "cost-limit");
        if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
          throw new PipelineStopped(`Authentication failed (${err.status}).`, "auth");
        }
        throw err;
      }

      // Synchronous from here: apply, check, record, learn, save once.
      const recipeVersion = currentRecipe(ctx.absRoot).version;
      const passedHere: string[] = [];
      for (const [i, rec] of chunk.records.entries()) {
        const input = inputs[i]!;
        const round = (rec.repairRounds ?? 0) + 1;
        rec.initialReasons ??= [...rec.reasons];
        ctx.onEvent?.({
          type: "teacher_start",
          file: rec.from,
          target: rec.target,
          round,
          model: reply.modelUsed,
          modelClass: classifyModel(reply.modelUsed),
          costDeltaUsd: 0,
        });
        const result = applyRepair(ctx, rec, input, reply, recipeVersion);
        rec.repairRounds = round;
        if (result === "repaired") {
          passedHere.push(rec.target);
          summary.repaired.push(rec.from);
        } else if (round >= maxRounds) {
          rec.status = "needs-human";
          const original = rec.initialReasons[0] ?? "failed";
          const latest = rec.fail?.diagnostics[0]?.message;
          rec.reasons = [
            `repairs exhausted after ${round} rounds: ${original}`,
            ...rec.initialReasons.slice(1, 3),
            ...(latest !== undefined && latest !== original ? [`last repair: ${latest}`] : []),
          ];
          summary.needsHuman.push(rec.from);
        }
        ctx.progress(
          `Done ${rec.from} -> ${rec.target}: ${
            rec.status === "repaired" ? "repaired" : rec.status === "needs-human" ? "needs-human" : "failed"
          } (teacher ${reply.modelUsed})`,
        );
        ctx.onEvent?.({
          type: "teacher_result",
          file: rec.from,
          target: rec.target,
          round,
          result: rec.status === "repaired" ? "repaired" : rec.status === "needs-human" ? "needs-human" : "failed",
          model: reply.modelUsed,
          modelClass: classifyModel(reply.modelUsed),
          costUsd: i === 0 ? reply.costUsd : null,
          costDeltaUsd: i === 0 ? reply.costUsd ?? 0 : 0,
          reasons: rec.reasons,
          ...(reply.requestId !== undefined ? { requestId: reply.requestId } : {}),
        });
        appendAttempt(ctx.absRoot, {
          timestamp: new Date().toISOString(),
          file: rec.from,
          target: rec.target,
          batch: rec.batch,
          attempt: round,
          role: "teacher",
          model: reply.modelUsed,
          modelClass: classifyModel(reply.modelUsed),
          costUsd: reply.costUsd,
          costSource: reply.costSource,
          latencyMs: 0,
          result: rec.status === "repaired" ? "repaired" : rec.status === "needs-human" ? "needs-human" : "failed",
          reasons: rec.reasons,
          recipeVersion,
          round,
          mode: input.mode,
          groupSize: chunk.records.length,
          ...(reply.requestId !== undefined ? { requestId: reply.requestId } : {}),
        });
      }

      const learned = learnRules(ctx.absRoot, reply.ruleProposals, passedHere, ctx.config);
      for (const d of learned.decisions) {
        if (d.outcome !== "added") continue;
        ctx.onEvent?.({
          type: "rule_learned",
          rule: d.rule,
          ...(d.version !== undefined ? { version: d.version } : {}),
          taughtBy: d.taughtBy,
          ...(d.taughtBy[0] !== undefined ? { file: d.taughtBy[0] } : {}),
          costDeltaUsd: 0,
        });
      }
      const added = learned.decisions.filter((d) => d.outcome === "added").length;
      summary.rulesAdded += added;
      if (learned.newVersion !== undefined) {
        ctx.progress(`Recipe v${learned.newVersion}: ${added} rule(s) learned from repairs.`);
      }
      ctx.save();
    }
  }
  return summary;
}

/**
 * On resume, before any repair request: re-evaluate saved failed versions
 * from .lithify/candidates with the current checks. A version that now
 * passes is accepted without a model call. It counts as first-try only when
 * it is the student's unmodified first reply; otherwise it is a repair.
 */
function recheckSavedCandidates(
  ctx: RepairContext,
  froms: readonly string[],
): { accepted: string[]; firstTry: string[]; failed: string[] } {
  const result = { accepted: [] as string[], firstTry: [] as string[], failed: [] as string[] };
  for (const from of froms) {
    const rec = ctx.state.files[from];
    if (rec === undefined || rec.status !== "failed" || rec.candidateFile === undefined) continue;
    const candidateFile = rec.candidateFile;
    const candidate = readCandidate(ctx.absRoot, candidateFile);
    if (candidate === undefined) continue;
    const fromAbs = path.join(ctx.absRoot, ...rec.from.split("/"));
    if (!fs.existsSync(fromAbs)) continue;
    const original = fs.readFileSync(fromAbs, "utf8");
    const bytes = fs.readFileSync(fromAbs).toString("base64");
    const firstTry = rec.candidateFirstTry ?? (rec.attempts === 1 && (rec.repairRounds ?? 0) === 0);
    const at = new Date().toISOString();
    const guard = new FileGuard(ctx.absRoot, { [rec.from]: original }, {}, { [rec.from]: bytes });
    const baseline = importerBaseline(ctx.checker, rec.from);
    guard.verify([{ from: rec.from, target: rec.target }]);
    guard.write(rec.from, rec.target, candidate);
    const evaluation = evaluateMigration({
      checker: ctx.checker,
      absRoot: ctx.absRoot,
      from: rec.from,
      target: rec.target,
      originalText: original,
      baseline,
    });
    if (evaluation.fail === undefined) {
      const recipeVersion = currentRecipe(ctx.absRoot).version;
      rec.status = firstTry ? "passed" : "repaired";
      rec.firstTry = firstTry;
      rec.reasons = [];
      rec.recipeVersion = recipeVersion;
      rec.originalB64 = bytes;
      rec.writtenHash = contentHash(candidate);
      delete rec.fail;
      delete rec.unusable;
      delete rec.candidateFile;
      rec.rechecked = { at, accepted: true, firstTry, candidate: candidateFile };
      result.accepted.push(rec.from);
      if (firstTry) result.firstTry.push(rec.from);
      if (evaluation.runtime !== undefined) recordRuntimeChecks(path.join(ctx.absRoot, ".lithify"), [evaluation.runtime]);
      appendAttempt(ctx.absRoot, {
        timestamp: at,
        file: rec.from,
        target: rec.target,
        batch: rec.batch,
        attempt: rec.attempts,
        role: "recheck",
        model: null,
        modelClass: null,
        costUsd: null,
        costSource: null,
        latencyMs: 0,
        result: firstTry ? "passed" : "repaired",
        reasons: [],
        recipeVersion,
        firstTry,
        rechecked: true,
      });
      ctx.progress(
        `Rechecked saved version of ${rec.from}: now passes; accepted without a model call ` +
          `(${firstTry ? "first-try" : "not first-try"}).`,
      );
    } else {
      guard.rollback([rec.from]);
      rec.rechecked = { at, accepted: false, firstTry: false, candidate: candidateFile };
      rec.fail = evaluation.fail;
      const unusable = unusableReason(evaluation.fail, candidate);
      if (unusable !== undefined) rec.unusable = unusable;
      else delete rec.unusable;
      rec.reasons = [
        ...evaluation.fail.diagnostics.slice(0, 8).map(describe),
        ...evaluation.fail.escapeHatches.map((h) => `escape hatch ${h.kind} at line ${h.line}: ${h.text}`),
      ];
      result.failed.push(rec.from);
      appendAttempt(ctx.absRoot, {
        timestamp: at,
        file: rec.from,
        target: rec.target,
        batch: rec.batch,
        attempt: rec.attempts,
        role: "recheck",
        model: null,
        modelClass: null,
        costUsd: null,
        costSource: null,
        latencyMs: 0,
        result: "failed",
        reasons: rec.reasons,
        recipeVersion: currentRecipe(ctx.absRoot).version,
        rechecked: true,
      });
      ctx.progress(`Rechecked saved version of ${rec.from}: still fails the current checks.`);
    }
    ctx.save();
  }
  return result;
}

/** Split failed files into repair requests: at most 8 files and ~60 KB each.
 *  A single larger file gets a request of its own. */
export function splitRepairGroups(
  absRoot: string,
  records: readonly FileRecord[],
): Array<{ records: FileRecord[]; inputs: BatchRepairInput[] }> {
  const system = batchRepairSystemPrompt();
  const recipe = currentRecipe(absRoot).text;
  const chunks: Array<{ records: FileRecord[]; inputs: BatchRepairInput[] }> = [];
  let current: { records: FileRecord[]; inputs: BatchRepairInput[] } = { records: [], inputs: [] };
  for (const rec of records) {
    const input = repairInput(absRoot, rec);
    // The failed version is shown in full unless that alone would push a
    // single-file request over the size limit.
    if (
      input.mode === "edit" &&
      input.failedVersion !== undefined &&
      Buffer.byteLength(`${system}\n${batchRepairUserPrompt([input], recipe)}`, "utf8") > MAX_REPAIR_REQUEST_BYTES
    ) {
      input.failedVersionView = "regions";
    }
    const nextInputs = [...current.inputs, input];
    const bytes = Buffer.byteLength(`${system}\n${batchRepairUserPrompt(nextInputs, recipe)}`, "utf8");
    const tooMany = nextInputs.length > MAX_REPAIR_FILES_PER_REQUEST;
    const tooLarge = current.inputs.length > 0 && bytes > MAX_REPAIR_REQUEST_BYTES;
    if (tooMany || tooLarge) {
      chunks.push(current);
      current = { records: [], inputs: [] };
    }
    current.records.push(rec);
    current.inputs.push(input);
  }
  if (current.records.length > 0) chunks.push(current);
  return chunks;
}

function repairInput(absRoot: string, rec: FileRecord): BatchRepairInput {
  const fromAbs = path.join(absRoot, ...rec.from.split("/"));
  const original = fs.existsSync(fromAbs) ? fs.readFileSync(fromAbs, "utf8") : "";
  const candidate = readCandidate(absRoot, rec.candidateFile);
  // Milestone 5 records carry only text reasons: show those as errors.
  const fail: FailInfo = rec.fail ?? {
    diagnostics: rec.reasons.map((r) => diag(rec.target, 9000, r)),
    escapeHatches: [],
    missingExports: [],
    missingDeclarations: [],
  };
  const unusable = candidate === undefined ? (rec.unusable ?? "no usable student output was saved") : rec.unusable;
  const missing = [...fail.missingExports, ...fail.missingDeclarations];
  return {
    target: rec.target,
    from: rec.from,
    original,
    mode: unusable === undefined ? "edit" : "whole-file",
    ...(unusable !== undefined ? { unusableReason: unusable } : {}),
    ...(unusable === undefined && candidate !== undefined ? { failedVersion: candidate } : {}),
    diagnostics: fail.diagnostics,
    escapeHatches: fail.escapeHatches,
    missingExports: fail.missingExports,
    missingDeclarations: fail.missingDeclarations,
    originalDeclarations: originalDeclarationText(rec.from, original, missing),
    ...(fail.runtimeDiff !== undefined ? { runtimeDiff: fail.runtimeDiff } : {}),
    imports: migratedImports(absRoot, rec.from, original),
  };
}

function repairRequest(inputs: readonly BatchRepairInput[], recipe: string): TeacherRequest {
  const system = batchRepairSystemPrompt();
  const user = batchRepairUserPrompt(inputs, recipe);
  return {
    kind: "batch-repair",
    system,
    user,
    maxTokens: scaledMaxTokens(system + user),
    files: inputs.map((i) => i.target),
  };
}

/** Apply one file's part of a repair reply and run every check. */
function applyRepair(
  ctx: RepairContext,
  rec: FileRecord,
  input: BatchRepairInput,
  reply: TeacherReply,
  recipeVersion: number,
): "repaired" | "failed" {
  const { absRoot, checker } = ctx;
  const block = reply.files.find((f) => f.path === rec.target);
  const edits = reply.edits.filter((e) => e.path === rec.target);
  let content: string | undefined;
  const problems: DiagnosticInfo[] = [];

  if (input.mode === "edit" && edits.length > 0 && input.failedVersion !== undefined) {
    const result = applyEdits(new Map([[rec.target, input.failedVersion]]), edits);
    if (result.ok) content = result.contents.get(rec.target);
    else for (const e of result.errors) problems.push(diag(rec.target, LITHIFY_DIAG.editFailed, `${e.message}; the edits were not applied.`));
  } else if (block !== undefined) {
    // Whole file (asked for, or offered instead of edits).
    content = block.content;
  } else {
    problems.push(
      diag(
        rec.target,
        LITHIFY_DIAG.noFileBlock,
        input.mode === "edit"
          ? `The reply had no <lithify-edit path="${rec.target}"> edits.`
          : `The reply had no <lithify-file path="${rec.target}"> block.`,
      ),
    );
  }

  if (content === undefined) {
    rec.fail = { ...(rec.fail ?? emptyFail()), diagnostics: [...problems, ...(rec.fail?.diagnostics ?? []).filter((d) => d.code !== LITHIFY_DIAG.editFailed && d.code !== LITHIFY_DIAG.noFileBlock)] };
    rec.reasons = rec.fail.diagnostics.slice(0, 8).map(describe);
    return "failed";
  }

  const fromAbs = path.join(absRoot, ...rec.from.split("/"));
  const bytes = fs.readFileSync(fromAbs).toString("base64");
  const guard = new FileGuard(absRoot, { [rec.from]: input.original }, {}, { [rec.from]: bytes });
  const baseline = importerBaseline(checker, rec.from);
  guard.verify([{ from: rec.from, target: rec.target }]); // DriftError stops the run, nothing changed
  guard.write(rec.from, rec.target, content);
  const evaluation = evaluateMigration({ checker, absRoot, from: rec.from, target: rec.target, originalText: input.original, baseline });

  if (evaluation.fail === undefined) {
    rec.status = "repaired";
    rec.firstTry = false;
    rec.reasons = [];
    rec.recipeVersion = recipeVersion;
    rec.originalB64 = bytes;
    rec.writtenHash = contentHash(content);
    delete rec.fail;
    delete rec.unusable;
    delete rec.candidateFile;
    delete rec.candidateFirstTry;
    if (evaluation.runtime !== undefined) recordRuntimeChecks(path.join(absRoot, ".lithify"), [evaluation.runtime]);
    return "repaired";
  }
  guard.rollback([rec.from]); // back to the original JS, byte for byte
  rec.fail = evaluation.fail;
  rec.candidateFile = saveCandidate(absRoot, rec.target, content);
  rec.candidateFirstTry = false;
  const unusable = unusableReason(evaluation.fail, content);
  if (unusable !== undefined) rec.unusable = unusable;
  else delete rec.unusable;
  rec.reasons = [...evaluation.fail.diagnostics.slice(0, 8).map(describe), ...evaluation.fail.escapeHatches.map((h) => `escape hatch ${h.kind} at line ${h.line}: ${h.text}`)];
  return "failed";
}

/** A failed version is unusable as an edit base when code is missing, it
 *  does not parse (likely cut off), or it is empty. */
export function unusableReason(fail: FailInfo | undefined, content: string | undefined): string | undefined {
  if (content === undefined || content.trim() === "") return "the student's reply was empty";
  if (fail === undefined) return undefined;
  const missing = [...fail.missingExports, ...fail.missingDeclarations];
  if (missing.length > 0) return `missing code: ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? ", …" : ""}`;
  if (fail.diagnostics.some((d) => d.code >= 1000 && d.code < 2000)) return "syntax errors (cut off or malformed)";
  return undefined;
}

function emptyFail(): FailInfo {
  return { diagnostics: [], escapeHatches: [], missingExports: [], missingDeclarations: [] };
}

function describe(d: DiagnosticInfo): string {
  return `${d.file}${d.line > 0 ? `:${d.line}` : ""} TS${d.code}: ${d.message}`;
}
