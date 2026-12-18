import fs from "node:fs";
import path from "node:path";
import type { LithifyConfig } from "../config.ts";
import { estimateTokens } from "../providers/cost.ts";

/** A rule the teacher proposed in a repair reply. */
export interface RuleProposal {
  rule: string;
  /** The file whose repair taught it, when the teacher said so. */
  file?: string;
}

export type RuleOutcome = "added" | "duplicate" | "conflict" | "unverified" | "budget" | "empty";

export interface RuleDecision {
  rule: string;
  outcome: RuleOutcome;
  /** Files whose passing repair taught the rule. */
  taughtBy: string[];
  /** Recipe version the rule was added in (added rules only). */
  version?: number;
  reason: string;
  decidedAt: string;
}

export const RULES_LOG = path.join(".lithify", "recipe-rules.json");
const LEARNED_HEADING = "## Learned rules";

/** The newest recipe and its version number (recipe.vN.md). */
export function currentRecipe(absRoot: string): { text: string; version: number } {
  const lithifyDir = path.join(absRoot, ".lithify");
  let version = 0;
  if (fs.existsSync(lithifyDir)) {
    for (const entry of fs.readdirSync(lithifyDir)) {
      const match = /^recipe\.v(\d+)\.md$/.exec(entry);
      if (match) version = Math.max(version, Number(match[1]));
    }
  }
  const recipeFile = path.join(lithifyDir, "recipe.md");
  const text = fs.existsSync(recipeFile) ? fs.readFileSync(recipeFile, "utf8") : "";
  return { text, version };
}

/**
 * Learn rules from one repair reply:
 *
 * - only if a repair FROM THAT REPLY passed (a rule naming a file needs that
 *   file's repair to have passed; an unattributed rule is credited to every
 *   file that passed);
 * - duplicates of existing recipe rules (or of each other) are dropped;
 * - rules that conflict with the types-only rule (change logic, add guards,
 *   allow escape hatches …) are rejected;
 * - the recipe must stay within config.recipeTokenBudget.
 *
 * Added rules go under "## Learned rules" with the file that taught them, in
 * a new recipe version (recipe.vN.md + recipe.md). Every decision is logged
 * in .lithify/recipe-rules.json.
 */
export function learnRules(
  absRoot: string,
  proposals: readonly RuleProposal[],
  passedFiles: readonly string[],
  config: Pick<LithifyConfig, "recipeTokenBudget">,
  now: Date = new Date(),
): { decisions: RuleDecision[]; newVersion: number | undefined } {
  const { text, version } = currentRecipe(absRoot);
  const known = existingRules(text).map(normalizeRule);
  const decisions: RuleDecision[] = [];
  const toAdd: Array<{ rule: string; taughtBy: string[] }> = [];
  let draft = text;

  for (const proposal of proposals) {
    const rule = proposal.rule.replace(/\s+/g, " ").trim();
    const decide = (outcome: RuleOutcome, reason: string, taughtBy: string[] = []) =>
      decisions.push({ rule, outcome, taughtBy, reason, decidedAt: now.toISOString() });

    if (rule === "") {
      decide("empty", "empty rule");
      continue;
    }
    const taughtBy =
      proposal.file !== undefined
        ? matchingPassed(proposal.file, passedFiles)
        : [...passedFiles];
    if (taughtBy.length === 0) {
      decide(
        "unverified",
        proposal.file !== undefined
          ? `the repair of ${proposal.file} in this reply did not pass`
          : "no repair in this reply passed",
      );
      continue;
    }
    const conflict = conflictsWithTypesOnly(rule);
    if (conflict !== undefined) {
      decide("conflict", `conflicts with the types-only rule (${conflict})`, taughtBy);
      continue;
    }
    const normalized = normalizeRule(rule);
    if (known.some((k) => isDuplicate(k, normalized))) {
      decide("duplicate", "the recipe already has this rule", taughtBy);
      continue;
    }
    const candidate = appendLearnedRule(draft, rule, taughtBy, version + 1);
    if (estimateTokens(candidate) > config.recipeTokenBudget) {
      decide("budget", `would exceed the recipe token budget (${config.recipeTokenBudget})`, taughtBy);
      continue;
    }
    draft = candidate;
    known.push(normalized);
    toAdd.push({ rule, taughtBy });
    decisions.push({ rule, outcome: "added", taughtBy, version: version + 1, reason: "repair passed", decidedAt: now.toISOString() });
  }

  let newVersion: number | undefined;
  if (toAdd.length > 0) {
    newVersion = version + 1;
    const lithifyDir = path.join(absRoot, ".lithify");
    const out = draft.endsWith("\n") ? draft : `${draft}\n`;
    fs.writeFileSync(path.join(lithifyDir, `recipe.v${newVersion}.md`), out, "utf8");
    fs.writeFileSync(path.join(lithifyDir, "recipe.md"), out, "utf8");
  }
  if (decisions.length > 0) appendDecisions(absRoot, decisions);
  return { decisions, newVersion };
}

/**
 * On resume / continue, before any student call: rules last logged as
 * "conflict" are judged again with the current conflict check, but only
 * those whose teaching files still pass (`passedFiles`). Rules that now
 * pass are added in ONE new recipe version, under the same duplicate and
 * token-budget checks as learnRules; each new outcome ("added",
 * "duplicate", "budget") is logged. A rule that still conflicts gets no new
 * entry, and a rule is never added twice (a rule already in the recipe or
 * already logged as added is a duplicate).
 */
export function rejudgeConflicts(
  absRoot: string,
  passedFiles: readonly string[],
  config: Pick<LithifyConfig, "recipeTokenBudget">,
  now: Date = new Date(),
): { decisions: RuleDecision[]; newVersion: number | undefined } {
  const log = readRuleDecisions(absRoot);
  // The latest decision per rule decides whether it is still a conflict.
  const latest = new Map<string, RuleDecision>();
  const taught = new Map<string, Set<string>>();
  for (const d of log) {
    const key = normalizeRule(d.rule);
    latest.set(key, d);
    if (d.outcome === "conflict") {
      const files = taught.get(key) ?? new Set<string>();
      for (const f of d.taughtBy) files.add(f);
      taught.set(key, files);
    }
  }
  const everAdded = log.filter((d) => d.outcome === "added").map((d) => normalizeRule(d.rule));
  const passed = new Set(passedFiles);

  const { text, version } = currentRecipe(absRoot);
  const known = [...existingRules(text).map(normalizeRule), ...everAdded];
  const decisions: RuleDecision[] = [];
  let draft = text;
  let added = 0;
  for (const [key, last] of latest) {
    if (last.outcome !== "conflict") continue;
    const taughtBy = [...(taught.get(key) ?? [])].filter((f) => passed.has(f)).sort();
    if (taughtBy.length === 0) continue;
    if (conflictsWithTypesOnly(last.rule) !== undefined) continue;
    const decide = (outcome: RuleOutcome, reason: string, extra: Partial<RuleDecision> = {}) =>
      decisions.push({ rule: last.rule, outcome, taughtBy, reason, decidedAt: now.toISOString(), ...extra });
    if (known.some((k) => isDuplicate(k, key))) {
      decide("duplicate", "re-judged: no longer a conflict, but the recipe already has this rule");
      continue;
    }
    const candidate = appendLearnedRule(draft, last.rule, taughtBy, version + 1);
    if (estimateTokens(candidate) > config.recipeTokenBudget) {
      decide("budget", `re-judged: no longer a conflict, but would exceed the recipe token budget (${config.recipeTokenBudget})`);
      continue;
    }
    draft = candidate;
    known.push(key);
    added += 1;
    decide("added", "re-judged on resume: no longer conflicts with the types-only rule; its repair passed", {
      version: version + 1,
    });
  }

  let newVersion: number | undefined;
  if (added > 0) {
    newVersion = version + 1;
    const lithifyDir = path.join(absRoot, ".lithify");
    const out = draft.endsWith("\n") ? draft : `${draft}\n`;
    fs.writeFileSync(path.join(lithifyDir, `recipe.v${newVersion}.md`), out, "utf8");
    fs.writeFileSync(path.join(lithifyDir, "recipe.md"), out, "utf8");
  }
  if (decisions.length > 0) appendDecisions(absRoot, decisions);
  return { decisions, newVersion };
}

export function readRuleDecisions(absRoot: string): RuleDecision[] {
  const file = path.join(absRoot, RULES_LOG);
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, "utf8")) as RuleDecision[];
}

function appendDecisions(absRoot: string, decisions: readonly RuleDecision[]): void {
  const file = path.join(absRoot, RULES_LOG);
  const all = [...readRuleDecisions(absRoot), ...decisions];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(all, null, 2) + "\n", "utf8");
}

/** The passed file a proposal names: exact path, or the same module with
 *  another JS/TS extension (the teacher may write the original .js path). */
function matchingPassed(named: string, passedFiles: readonly string[]): string[] {
  if (passedFiles.includes(named)) return [named];
  const stem = (p: string) => p.replace(/\.(m|c)?[jt]sx?$/, "");
  const match = passedFiles.find((p) => stem(p) === stem(named));
  return match !== undefined ? [match] : [];
}

function appendLearnedRule(recipe: string, rule: string, taughtBy: readonly string[], version: number): string {
  const line = `- ${rule} _(learned from ${taughtBy.join(", ")}; recipe v${version})_`;
  const base = recipe.replace(/\s+$/, "");
  if (base.includes(LEARNED_HEADING)) return `${base}\n${line}\n`;
  return `${base}\n\n${LEARNED_HEADING}\n\n${line}\n`;
}

/** Rule lines in a recipe: numbered items and bullets. */
export function existingRules(recipe: string): string[] {
  const rules: string[] = [];
  for (const line of recipe.split(/\r?\n/)) {
    const match = /^\s*(?:\d+[.)]|[-*])\s+(.*\S)\s*$/.exec(line);
    if (match) rules.push(match[1]!);
  }
  return rules;
}

export function normalizeRule(rule: string): string {
  return rule
    .replace(/_\(learned from[^)]*\)_/gi, "")
    .toLowerCase()
    .replace(/[`'"*_.,;:!?()[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isDuplicate(a: string, b: string): boolean {
  if (a === b) return true;
  const wa = new Set(a.split(" ").filter((w) => w.length > 2));
  const wb = new Set(b.split(" ").filter((w) => w.length > 2));
  if (wa.size === 0 || wb.size === 0) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared += 1;
  return shared / (wa.size + wb.size - shared) >= 0.85;
}

/**
 * A rule conflicts with "only add types, keep runtime behaviour identical"
 * when it tells the student to change code or to use an escape hatch —
 * unless the instruction is negated ("never add runtime guards").
 */
export function conflictsWithTypesOnly(rule: string): string | undefined {
  const patterns: ReadonlyArray<[RegExp, string]> = [
    [/\b(?:refactor|rename|reorder|restructure|rewrite|simplif(?:y|ies)|optimi[sz]e)\b/i, "changes code structure"],
    [/\b(?:change|alter|modify) (?:the )?(?:logic|behaviou?r|runtime|semantics|implementation|control flow|function body)\b/i, "changes behaviour"],
    [/\badd (?:a |an |extra |new )?(?:runtime |null |undefined |input |type )?(?:guards?|checks?|validations?|defaults?|default values?|fallbacks?|throws?)\b/i, "adds runtime code"],
    [/\b(?:remove|delete|drop)\b[^.]*\b(?:code|statements?|branches|checks?|guards?)\b/i, "removes runtime code"],
    [/\bfix (?:the )?(?:bugs?|logic)\b/i, "changes behaviour"],
    [/\b(?:use|allow|prefer|cast(?: to| with)?|fall back to|add)\s+`?(?:any|as any|as unknown as|@ts-ignore|@ts-expect-error|@ts-nocheck)\b/i, "allows an escape hatch"],
  ];
  for (const [re, why] of patterns) {
    const global = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    for (const match of rule.matchAll(global)) {
      if (!isNegated(rule, match.index)) return why;
    }
  }
  return undefined;
}

const NEGATION = /\b(?:not|never|no|nor|neither|don't|doesn't|mustn't|shouldn't|can't|cannot|won't|avoid|without|instead of|rather than)\b/i;

/**
 * Whether the instruction at `index` is governed by a negation earlier in
 * the same clause: "never retype, normalise or \"simplify\" them" negates
 * every item of the list. A negation does not reach into a later clause:
 * clauses end at `;`, `:`, a sentence end (not "e.g." / "i.e."), or a
 * contrast/sequence word ("but", "then", "instead", "however", …).
 */
export function isNegated(rule: string, index: number): boolean {
  return NEGATION.test(rule.slice(clauseStart(rule, index), index));
}

function clauseStart(rule: string, index: number): number {
  const before = rule.slice(0, index);
  let start = 0;
  const boundaries =
    /[;:!?]|\.(?=\s+[A-Z]|\s*$)|\b(?:but|then|instead(?!\s+of\b)|however|otherwise|rather(?!\s+than\b)|whereas|except)\b/gi;
  for (const m of before.matchAll(boundaries)) {
    if (m[0] === ".") {
      // Abbreviations are not sentence ends.
      const word = /(?:^|[\s(])((?:[a-z]\.)*[a-z]+)$/i.exec(before.slice(0, m.index))?.[1]?.toLowerCase() ?? "";
      if (["e.g", "i.e", "etc", "vs", "cf"].includes(word)) continue;
    }
    start = m.index + m[0].length;
  }
  return start;
}
