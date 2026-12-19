import path from "node:path";
import ts from "typescript";

export type EscapeHatchKind =
  | "any"
  | "as-any"
  | "as-unknown-as"
  | "ts-ignore"
  | "ts-expect-error"
  | "ts-nocheck"
  | "declare-module";

export interface EscapeHatch {
  kind: EscapeHatchKind;
  /** 1-based line. */
  line: number;
  /** 1-based column. */
  column: number;
  /** Source text of the offending construct. */
  text: string;
}

/**
 * Find escape hatches with the compiler API — never with regexes on raw
 * source:
 *
 * - `any` as a type annotation / type argument (`AnyKeyword` AST nodes). The
 *   word "any" in a comment or a string literal is not a type node and never
 *   counts.
 * - Assertion chains, `x as T1 as T2 …`, `<T1><T2>x`, with any nesting of
 *   parentheses around the operands: a link typed `any` counts once as
 *   "as-any" (and no per-link "any" on top); a chain of two or more links
 *   through `unknown` counts once as "as-unknown-as".
 * - `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck` in comment trivia taken
 *   from the parsed AST's token positions. (A raw scanner is not used: it
 *   loses its place after a template substitution like `` `a ${b} c` `` and
 *   after backticks in JSX text.) Directives inside string or template
 *   literals are not comment trivia and never count.
 */
export function findEscapeHatches(fileName: string, source: string): EscapeHatch[] {
  const scriptKind = /\.(tsx|jsx)$/i.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind);
  const hatches: EscapeHatch[] = [];

  const position = (pos: number): { line: number; column: number } => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos);
    return { line: line + 1, column: character + 1 };
  };

  const add = (kind: EscapeHatchKind, pos: number, length: number): void => {
    hatches.push({
      kind,
      ...position(pos),
      text: source.slice(pos, pos + length).replace(/\s+/g, " "),
    });
  };

  const skipParens = (node: ts.Node): ts.Node => {
    let current = node;
    while (ts.isParenthesizedExpression(current)) current = current.expression;
    return current;
  };

  // `x as T` is an AsExpression; `<T>x` is a TypeAssertionExpression.
  // Both carry `.type` and `.expression` and chain the same way.
  type AssertionNode = ts.AsExpression | ts.TypeAssertion;
  const isAssertion = (node: ts.Node): node is AssertionNode =>
    ts.isAsExpression(node) || ts.isTypeAssertionExpression(node);

  /** The assertion this node is an operand of, if any, ignoring parentheses. */
  const enclosingAssertion = (node: ts.Node): AssertionNode | undefined => {
    let current: ts.Node | undefined = node.parent;
    while (current !== undefined && ts.isParenthesizedExpression(current)) current = current.parent;
    return current !== undefined && isAssertion(current) ? current : undefined;
  };

  /** Process one maximal assertion chain: `a as T1 as T2`, `<T1><T2>a`, with
   *  parentheses anywhere between the links. */
  const processAssertionChain = (head: AssertionNode): void => {
    const links: AssertionNode[] = [];
    let current: AssertionNode = head;
    for (;;) {
      links.push(current);
      const next = skipParens(current.expression);
      if (isAssertion(next)) current = next;
      else break;
    }

    const anyLinks = links.filter((l) => l.type.kind === ts.SyntaxKind.AnyKeyword);
    if (anyLinks.length > 0) {
      // `x as unknown as any` is one escape that lands on any: count the
      // any links, not the unknown stepping stones.
      for (const link of anyLinks) {
        add("as-any", link.getStart(sourceFile), link.getEnd() - link.getStart(sourceFile));
      }
    } else if (links.length >= 2) {
      for (const link of links) {
        if (link.type.kind === ts.SyntaxKind.UnknownKeyword) {
          add(
            "as-unknown-as",
            head.getStart(sourceFile),
            head.getEnd() - head.getStart(sourceFile),
          );
        }
      }
    }

    // Type arguments inside link types still count (`x as Foo<any>`).
    for (const link of links) {
      if (link.type.kind !== ts.SyntaxKind.AnyKeyword) visit(link.type);
    }
    // Only the innermost operand is a normal expression; inner AsExpressions
    // were handled as part of this chain.
    visit(skipParens(links[links.length - 1]!.expression));
  };

  const visit = (node: ts.Node): void => {
    // A bodyless `declare module "x";` (shorthand ambient module) makes every
    // import from "x" implicitly `any` — an escape hatch.
    if (ts.isModuleDeclaration(node) && node.body === undefined) {
      add("declare-module", node.getStart(sourceFile), node.getEnd() - node.getStart(sourceFile));
      return;
    }
    if (isAssertion(node)) {
      if (enclosingAssertion(node) === undefined) processAssertionChain(node);
      // Non-head links are handled by their chain's head.
      return;
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      add("any", node.getStart(sourceFile), node.getEnd() - node.getStart(sourceFile));
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  // Comment directives, collected from the parsed AST's token trivia — the
  // positions come from the parser, so template substitutions, backticks in
  // JSX text, strings and regex-looking text can never confuse the walk.
  const directives: ReadonlyArray<{ pattern: RegExp; kind: EscapeHatchKind }> = [
    { pattern: /@ts-ignore\b/g, kind: "ts-ignore" },
    { pattern: /@ts-expect-error\b/g, kind: "ts-expect-error" },
    { pattern: /@ts-nocheck\b/g, kind: "ts-nocheck" },
  ];
  const seenRanges = new Set<string>();
  const recordComment = (range: ts.CommentRange): void => {
    const id = `${range.pos}:${range.end}`;
    if (seenRanges.has(id)) return;
    seenRanges.add(id);
    const commentText = source.slice(range.pos, range.end);
    for (const { pattern, kind } of directives) {
      pattern.lastIndex = 0;
      for (let m = pattern.exec(commentText); m !== null; m = pattern.exec(commentText)) {
        add(kind, range.pos + m.index, m[0].length);
      }
    }
  };

  // Walk with getChildren (not forEachChild): getChildren yields every token
  // node — dot tokens, commas, parens, `else`, `/>`, JSX expression braces —
  // whose leading/trailing trivia can hold directives that forEachChild never
  // reaches.
  const walkTrivia = (node: ts.Node): void => {
    for (const range of ts.getLeadingCommentRanges(source, node.getFullStart()) ?? []) {
      recordComment(range);
    }
    for (const range of ts.getTrailingCommentRanges(source, node.getEnd()) ?? []) {
      recordComment(range);
    }
    for (const child of node.getChildren(sourceFile)) walkTrivia(child);
  };
  walkTrivia(sourceFile);

  return hatches.sort((a, b) => a.line - b.line || a.column - b.column);
}

/** A type workaround: type-checking is silenced with `as never` (often to
 *  make a value fit where the code's real types do not). Reported separately
 *  from escape hatches: it is not a pass/fail gate, but it is surfaced so it
 *  can be reviewed. */
export interface TypeWorkaround {
  kind: "as-never";
  /** 1-based line. */
  line: number;
  /** 1-based column. */
  column: number;
  /** Source text of the assertion. */
  text: string;
}

/**
 * Find `as never` / `<never>x` assertions with the compiler API. Detected and
 * reported as a type workaround, not as an escape hatch (a file with `as never`
 * can still pass the checker).
 */
export function findTypeWorkarounds(fileName: string, source: string): TypeWorkaround[] {
  const scriptKind = /\.(tsx|jsx)$/i.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind);
  const found: TypeWorkaround[] = [];
  const visit = (node: ts.Node): void => {
    const isAssertion = ts.isAsExpression(node) || ts.isTypeAssertionExpression(node);
    if (isAssertion && node.type.kind === ts.SyntaxKind.NeverKeyword) {
      const start = node.getStart(sourceFile);
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(start);
      found.push({
        kind: "as-never",
        line: line + 1,
        column: character + 1,
        text: source.slice(start, node.getEnd()).replace(/\s+/g, " "),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found.sort((a, b) => a.line - b.line || a.column - b.column);
}

/**
 * Strictness score per file, 0–100: 100 with no escape hatches, minus 25 per
 * hatch (floor 0). Zero hatches is the only passing score for the checker.
 */
export function strictnessScore(hatchCount: number): number {
  return hatchCount === 0 ? 100 : Math.max(0, 100 - 25 * hatchCount);
}
