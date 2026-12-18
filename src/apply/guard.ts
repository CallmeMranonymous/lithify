import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * A file on disk changed since Lithify saved its original (or since Lithify
 * wrote it). Nothing is written or deleted when this is thrown.
 */
export class DriftError extends Error {
  override name = "DriftError";
  constructor(readonly problems: string[]) {
    super(
      "Stopped: files changed outside Lithify since the request was written. Nothing was changed.\n" +
        problems.map((p) => `  - ${p}`).join("\n") +
        "\nRestore those files (or delete .lithify/ and start the step again).",
    );
  }
}

export interface PlannedWrite {
  /** Original JS path (deleted after the target is written). */
  from: string;
  /** Target TS path. */
  target: string;
}

export interface RollbackResult {
  restored: string[];
  removed: string[];
  /** Files left alone because they changed outside Lithify. */
  skipped: string[];
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Guards every write and delete in the target repo:
 *
 * - An original JS file is only deleted if it still equals the saved original.
 * - A target file is only overwritten (or read for edits) if it equals what
 *   Lithify last wrote; a target that already existed is never clobbered.
 * - `verify` checks a whole set of planned writes first, so a drift anywhere
 *   means nothing is changed at all.
 * - `rollback` restores originals and removes generated files — but leaves
 *   any file that changed outside Lithify untouched.
 */
export class FileGuard {
  private readonly absRoot: string;
  private readonly written: Record<string, string>;

  constructor(
    repoRoot: string,
    private readonly originals: Readonly<Record<string, string>>,
    written: Readonly<Record<string, string>> = {},
  ) {
    this.absRoot = path.resolve(repoRoot);
    this.written = { ...written };
  }

  /** target -> sha256 of the content Lithify wrote (persisted in run state). */
  writtenHashes(): Record<string, string> {
    return { ...this.written };
  }

  /** Throws DriftError if any planned write would clobber an outside change. */
  verify(planned: readonly PlannedWrite[]): void {
    const problems: string[] = [];
    for (const { from, target } of planned) {
      const fromAbs = this.abs(from);
      const original = this.originals[from];
      if (original !== undefined && fs.existsSync(fromAbs)) {
        if (fs.readFileSync(fromAbs, "utf8") !== original) {
          problems.push(`${from} changed since its original was saved`);
        }
      }
      problems.push(...this.targetProblems(target));
    }
    if (problems.length > 0) throw new DriftError(problems);
  }

  /** Like readTarget, but returns undefined for a target that was never
   *  produced (absent, and never written by Lithify). */
  readTargetIfProduced(target: string): string | undefined {
    if (!fs.existsSync(this.abs(target)) && this.written[target] === undefined) return undefined;
    return this.readTarget(target);
  }

  /** Read a target Lithify wrote earlier, refusing if it changed since. */
  readTarget(target: string): string {
    const problems = this.targetProblems(target);
    if (problems.length > 0) throw new DriftError(problems);
    return fs.readFileSync(this.abs(target), "utf8");
  }

  /** Write a target and delete its original. Call `verify` first. */
  write(from: string, target: string, content: string): void {
    const targetAbs = this.abs(target);
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    fs.writeFileSync(targetAbs, content, "utf8");
    this.written[target] = sha256(content);
    const fromAbs = this.abs(from);
    if (from !== target && fs.existsSync(fromAbs)) fs.rmSync(fromAbs);
  }

  rollback(): RollbackResult {
    const result: RollbackResult = { restored: [], removed: [], skipped: [] };
    for (const [target, hash] of Object.entries(this.written)) {
      const targetAbs = this.abs(target);
      if (!fs.existsSync(targetAbs)) continue;
      if (sha256(fs.readFileSync(targetAbs, "utf8")) === hash) {
        fs.rmSync(targetAbs);
        result.removed.push(target);
      } else {
        result.skipped.push(`${target} (edited outside Lithify; left in place)`);
      }
    }
    for (const [from, original] of Object.entries(this.originals)) {
      const fromAbs = this.abs(from);
      if (!fs.existsSync(fromAbs)) {
        fs.mkdirSync(path.dirname(fromAbs), { recursive: true });
        fs.writeFileSync(fromAbs, original, "utf8");
        result.restored.push(from);
      } else if (fs.readFileSync(fromAbs, "utf8") !== original) {
        result.skipped.push(`${from} (changed outside Lithify; left in place)`);
      }
    }
    for (const key of Object.keys(this.written)) delete this.written[key];
    return result;
  }

  private targetProblems(target: string): string[] {
    const targetAbs = this.abs(target);
    if (!fs.existsSync(targetAbs)) {
      return this.written[target] !== undefined ? [`${target} was deleted after Lithify wrote it`] : [];
    }
    const expected = this.written[target];
    if (expected === undefined) {
      return [`${target} already exists and was not written by Lithify`];
    }
    if (sha256(fs.readFileSync(targetAbs, "utf8")) !== expected) {
      return [`${target} was edited after Lithify wrote it`];
    }
    return [];
  }

  private abs(rel: string): string {
    return path.join(this.absRoot, ...rel.split("/"));
  }
}
