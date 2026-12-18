import type { ModelProvider } from "./types.ts";
import { parseTeacherBlocks, stripCodeFence } from "./teacherResponse.ts";
import type { TeacherFileBlock } from "./teacherResponse.ts";

export type TeacherRequestKind =
  | "covering-set" // all covering-set migrations in one request
  | "covering-repair" // all still-failing covering files in one request
  | "recipe" // the recipe itself (plain-text reply)
  | "batch-repair"; // all failed files of a batch + proposed rules (milestone 6)

export interface TeacherRequest {
  kind: TeacherRequestKind;
  system: string;
  user: string;
  maxTokens: number;
  /** Migration targets the response should contain, when file-based. */
  expectedFiles?: readonly string[];
}

export interface TeacherReply {
  /** The body text (the recipe, for recipe requests). */
  text: string;
  files: TeacherFileBlock[];
  rules: string[];
  modelUsed: string;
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
      });
      const { files, rules } = parseTeacherBlocks(response.text);
      // Leniency for single-file requests: a bare file body without blocks.
      if (
        files.length === 0 &&
        rules.length === 0 &&
        request.expectedFiles !== undefined &&
        request.expectedFiles.length === 1
      ) {
        const content = stripCodeFence(response.text);
        files.push({ path: request.expectedFiles[0]!, content });
      }
      return { text: stripCodeFence(response.text), files, rules, modelUsed: response.modelUsed };
    },
  };
}
