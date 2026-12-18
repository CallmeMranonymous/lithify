import type { SearchReplaceEdit } from "../apply/edits.ts";
import { estimateTokens } from "./cost.ts";
import type { ModelProvider, ModelRole } from "./types.ts";
import { parseRuleProposals, parseTeacherBlocks, stripCodeFence } from "./teacherResponse.ts";
import type { TeacherFileBlock } from "./teacherResponse.ts";

export type TeacherRequestKind =
  | "covering-set" // all covering-set migrations in one request (full files)
  | "covering-repair" // all still-failing covering files in one request (edits)
  | "recipe" // the recipe itself (plain-text reply)
  | "batch-repair"; // all failed files of a batch + proposed rules (edits)

export interface TeacherRequest {
  kind: TeacherRequestKind;
  system: string;
  user: string;
  maxTokens: number;
  /** Target paths this request produces or edits (logged in calls.jsonl). */
  files?: readonly string[];
}

export interface TeacherReply {
  /** The body text (the recipe, for recipe requests). */
  text: string;
  files: TeacherFileBlock[];
  edits: SearchReplaceEdit[];
  rules: string[];
  /** Rules with the file that taught them (when the teacher named it). */
  ruleProposals: Array<{ rule: string; file?: string }>;
  modelUsed: string;
  /** Cost of the whole (grouped) request: real for API, estimated for handoff. */
  costUsd: number | null;
  costSource: string | null;
  /** Request id (handoff) for the attempt log. */
  requestId?: string;
}

/**
 * How the pipeline asks the teacher. Grouped by design: one request for all
 * covering-set files, one for the recipe, one per batch for all failed files
 * — so a handoff person is interrupted as rarely as possible.
 */
export interface TeacherChannel {
  readonly mode: "api" | "handoff";
  ask(request: TeacherRequest): Promise<TeacherReply>;
}

/** Room for reasoning tokens, on top of the expected visible output. */
export const REASONING_ALLOWANCE_TOKENS = 8_192;
/** Open student models can spend far more on hidden reasoning; give them more
 *  headroom so long files are not cut off before the visible answer. */
export const STUDENT_REASONING_ALLOWANCE_TOKENS = 16_384;
export const MIN_MAX_TOKENS = 4_096;
export const MAX_MAX_TOKENS = 64_000;

/**
 * maxTokens scaled to the request: the visible output is expected to be up to
 * ~1.5x the input (migrated files are the input plus types), plus a reasoning
 * allowance (larger for students), clamped to sane bounds. A reply cut off at
 * this limit is never written (see TruncatedResponseError).
 */
export function scaledMaxTokens(promptText: string, role: ModelRole = "teacher"): number {
  const input = estimateTokens(promptText);
  const allowance = role === "student" ? STUDENT_REASONING_ALLOWANCE_TOKENS : REASONING_ALLOWANCE_TOKENS;
  const wanted = Math.ceil(input * 1.5) + allowance;
  return Math.min(MAX_MAX_TOKENS, Math.max(MIN_MAX_TOKENS, wanted));
}

/** Teacher through the configured model provider (normal API mode). */
export function createApiTeacherChannel(provider: ModelProvider): TeacherChannel {
  return {
    mode: "api",
    async ask(request: TeacherRequest): Promise<TeacherReply> {
      const response = await provider.complete({
        role: "teacher",
        system: request.system,
        messages: [{ role: "user", content: request.user }],
        maxTokens: request.maxTokens,
        ...(request.files !== undefined ? { files: request.files } : {}),
      });
      const { files, edits, rules } = parseTeacherBlocks(response.text);
      // Leniency for a single-file migration: a bare file body without blocks.
      if (
        request.kind === "covering-set" &&
        files.length === 0 &&
        request.files !== undefined &&
        request.files.length === 1
      ) {
        files.push({ path: request.files[0]!, content: stripCodeFence(response.text) + "\n" });
      }
      return {
        text: stripCodeFence(response.text),
        files,
        edits,
        rules,
        ruleProposals: parseRuleProposals(response.text),
        modelUsed: response.modelUsed,
        costUsd: response.costUsd,
        costSource: response.costSource ?? null,
      };
    },
  };
}
