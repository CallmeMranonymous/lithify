/**
 * Classify a reported model as open or closed. Labels always come from the
 * response's `model` field — if a student call through Nexus Auto reports a
 * Claude or GPT model, it is counted as closed, never assumed open.
 */
export type ModelClass = "open" | "closed";

const CLOSED_MODEL_PREFIXES: readonly RegExp[] = [
  /^claude[-_]/i,
  /^claude$/i,
  /^gpt[-_]/i,
  /^gpt$/i,
  /^chatgpt/i,
  /^o[134](\b|[-_])/i,
];

export function classifyModel(modelId: string): ModelClass {
  return CLOSED_MODEL_PREFIXES.some((re) => re.test(modelId)) ? "closed" : "open";
}
