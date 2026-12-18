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
import { batchRepairSystemPrompt, batchRepairUserPrompt } from "../prompts/batchRepair.ts";
import type { BatchRepairInput } from "../prompts/batchRepair.ts";
import { currentRecipe, learnRules } from "../recipe/learn.ts";
import { recordRuntimeChecks } from "../recipe/recipe.ts";
import { appendAttempt, readCandidate, saveCandidate } from "../pipeline/state.ts";
import type { FileRecord, PipelineState } from "../pipeline/state.ts";

/** Teacher repair rounds per file before it is marked needs-human. */
export const MAX_REPAIR_ROUNDS = 2;

export interface RepairContext {
  absRoot: string;
  state: PipelineState;
  teacher: TeacherChannel;
  checker: CheckService;
  config: LithifyConfig;
  save: () => void;
  progress: (message: string) => void;
}

export interface RepairSummary {
  repaired: string[];
  needsHuman: string[];
  rulesAdded: number;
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
  const summary: RepairSummary = { repaired: [], needsHuman: [], rulesAdded: 0 };
  const maxRounds = Math.max(1, ctx.config.maxRepairAttempts ?? MAX_REPAIR_ROUNDS);
  for (;;) {
    const group = froms
      .map((from) => ctx.state.files[from]!)
      .filter((rec) => rec.status === "failed" && (rec.repairRounds ?? 0) < maxRounds);
    if (group.length === 0) break;

    const inputs = group.map((rec) => repairInput(ctx.absRoot, rec));
    const request = repairRequest(inputs);
    ctx.progress(`Teacher repair: ${group.length} file(s) in one request (round ${(group[0]!.repairRounds ?? 0) + 1}).`);
    ctx.save();
    let reply: TeacherReply;
    try {
      reply = await ctx.teacher.ask(request); // may stop or wait for a handoff
    } catch (err) {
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
    for (const [i, rec] of group.entries()) {
      const input = inputs[i]!;
      const round = (rec.repairRounds ?? 0) + 1;
      rec.initialReasons ??= [...rec.reasons];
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
        groupSize: group.length,
        ...(reply.requestId !== undefined ? { requestId: reply.requestId } : {}),
      });
    }

    const learned = learnRules(ctx.absRoot, reply.ruleProposals, passedHere, ctx.config);
    const added = learned.decisions.filter((d) => d.outcome === "added").length;
    summary.rulesAdded += added;
    if (learned.newVersion !== undefined) {
      ctx.progress(`Recipe v${learned.newVersion}: ${added} rule(s) learned from repairs.`);
    }
    ctx.save();
  }
  return summary;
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
  };
}

function repairRequest(inputs: readonly BatchRepairInput[]): TeacherRequest {
  const system = batchRepairSystemPrompt();
  const user = batchRepairUserPrompt(inputs);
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
    rec.reasons = [];
    rec.recipeVersion = recipeVersion;
    rec.originalB64 = bytes;
    rec.writtenHash = contentHash(content);
    delete rec.fail;
    delete rec.unusable;
    delete rec.candidateFile;
    if (evaluation.runtime !== undefined) recordRuntimeChecks(path.join(absRoot, ".lithify"), [evaluation.runtime]);
    return "repaired";
  }
  guard.rollback([rec.from]); // back to the original JS, byte for byte
  rec.fail = evaluation.fail;
  rec.candidateFile = saveCandidate(absRoot, rec.target, content);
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
