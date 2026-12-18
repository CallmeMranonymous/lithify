import fs from "node:fs";
import path from "node:path";
import type { CheckService, DiagnosticInfo } from "../check/checker.ts";
import { compareRuntime } from "../check/runtimeEquivalence.ts";
import type { RuntimeCheck } from "../check/runtimeEquivalence.ts";
import type { FailInfo } from "../providers/handoff.ts";
import { checkIntegrity } from "./integrity.ts";

/** Lithify's own diagnostic codes for non-compiler failures. */
export const LITHIFY_DIAG = {
  missingDeclarations: 9002,
  editFailed: 9003,
  noFileBlock: 9004,
  runtimeChanged: 9005,
  truncated: 9006,
  modelError: 9007,
  projectCheck: 9008,
} as const;

/** Lines of runtime diff shown in a diagnostic / repair request. */
const RUNTIME_DIFF_LINES = 40;

/** Position-based identity of a diagnostic (message text can change when a
 *  dependency's types change, so it is not part of the key). */
export function diagnosticKey(d: DiagnosticInfo): string {
  return `${d.file}|${d.line}|${d.column}|${d.code}`;
}

/**
 * Diagnostics the importers of `from` already have BEFORE it is migrated.
 * Recorded once per file; after migration, only importer diagnostics that
 * are not in this baseline are blamed on the migrated file.
 */
export function importerBaseline(checker: CheckService, from: string): string[] {
  const result = checker.checkFiles([from]);
  return result.diagnostics
    .filter((d) => d.file !== from && d.file !== "(config)" && d.code < 9000)
    .map(diagnosticKey)
    .sort();
}

export interface EvaluationResult {
  /** undefined = the migrated file passes every check. */
  fail: FailInfo | undefined;
  runtime: RuntimeCheck | undefined;
}

/**
 * Every check a model-written file must pass, for teacher and student output
 * alike:
 *
 * 1. Integrity: all exports and top-level declarations of the original.
 * 2. Compiler: zero errors IN THE FILE ITSELF, and zero NEW errors in files
 *    that import it (its new types must not break them). Errors an importer
 *    already had are that importer's, never blamed on this file.
 * 3. Escape hatches: none.
 * 4. Runtime: types stripped must match the original, allowing only
 *    PropTypes removal and require/module.exports → import/export.
 */
export function evaluateMigration(params: {
  checker: CheckService;
  absRoot: string;
  from: string;
  target: string;
  originalText: string;
  baseline: readonly string[];
}): EvaluationResult {
  const { checker, absRoot, from, target, originalText } = params;
  const targetAbs = path.join(absRoot, ...target.split("/"));
  if (!fs.existsSync(targetAbs)) {
    return {
      fail: {
        diagnostics: [diag(target, LITHIFY_DIAG.noFileBlock, `${target} was not produced.`)],
        escapeHatches: [],
        missingExports: [],
        missingDeclarations: [],
      },
      runtime: undefined,
    };
  }
  const content = fs.readFileSync(targetAbs, "utf8");

  const integrity = checkIntegrity(from, originalText, target, content);
  const check = checker.checkFiles([target]);
  const baseline = new Set(params.baseline);
  const own = check.diagnostics.filter((d) => d.file === target || d.file === "(config)");
  const blamed = check.diagnostics
    .filter((d) => d.file !== target && d.file !== "(config)")
    .filter((d) => !baseline.has(diagnosticKey(d)))
    .map((d) => ({ ...d, message: `[breaks importer ${d.file}] ${d.message}` }));
  const runtime = compareRuntime(from, originalText, target, content);

  const diagnostics: DiagnosticInfo[] = [];
  if (!integrity.ok) {
    const parts: string[] = [];
    if (integrity.missingExports.length > 0) parts.push(`exports ${integrity.missingExports.join(", ")}`);
    if (integrity.missingDeclarations.length > 0) {
      parts.push(`top-level declarations ${integrity.missingDeclarations.join(", ")}`);
    }
    diagnostics.push(diag(target, LITHIFY_DIAG.missingDeclarations, `Missing compared with the original: ${parts.join("; ")}.`));
  }
  if (runtime.status === "runtime changed") {
    diagnostics.push(
      diag(
        target,
        LITHIFY_DIAG.runtimeChanged,
        "Runtime behaviour changed compared with the original (types stripped); only PropTypes removal and require/module.exports → import/export are allowed.",
      ),
    );
  }
  diagnostics.push(...own, ...blamed);

  const escapeHatches = check.escapeHatches.map((h) => ({ kind: h.kind, line: h.line, column: h.column, text: h.text }));
  if (diagnostics.length === 0 && escapeHatches.length === 0) {
    return { fail: undefined, runtime };
  }
  return {
    fail: {
      diagnostics,
      escapeHatches,
      missingExports: integrity.missingExports,
      missingDeclarations: integrity.missingDeclarations,
      ...(runtime.status === "runtime changed" ? { runtimeDiff: runtime.diff.slice(0, RUNTIME_DIFF_LINES) } : {}),
    },
    runtime,
  };
}

export function diag(file: string, code: number, message: string): DiagnosticInfo {
  return { file, line: 0, column: 0, code, message };
}
