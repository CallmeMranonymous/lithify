import ts from "typescript";

export type RuntimeStatus = "runtime identical" | "runtime changed";

/** The only differences the behaviour check tolerates. */
export type AllowedChange = "PropTypes removed" | "module syntax converted";

export interface RuntimeCheck {
  from: string;
  to: string;
  status: RuntimeStatus;
  /** Tolerated differences that were normalised away (when identical). */
  allowedChanges: AllowedChange[];
  /** Changed lines of the normalised code: "- " original, "+ " migrated. */
  diff: string[];
}

/**
 * Behaviour check: strip types from the migrated file with
 * ts.transpileModule, normalise both versions and compare them with the
 * original. "runtime changed" is a failure — the only tolerated differences
 * are:
 *
 * - PropTypes removal (prop-types imports, `X.propTypes = …`, declarations
 *   built from PropTypes);
 * - module syntax: require/module.exports/exports.x converted to
 *   import/export (the imported module specifiers and exported names must
 *   still match).
 *
 * Everything else — including `defaultProps` removal or an added guard — is
 * a runtime change.
 */
export function compareRuntime(
  fromPath: string,
  originalSource: string,
  toPath: string,
  migratedSource: string,
): RuntimeCheck {
  const before = normalize(fromPath, originalSource);
  const after = normalize(toPath, migratedSource);

  const diff: string[] = [];
  if (before.code !== after.code) diff.push(...lineDiff(before.code, after.code));
  diff.push(...setDiff("imports", before.imports, after.imports));
  diff.push(...setDiff("exports", before.exports, after.exports));

  if (diff.length > 0) {
    return { from: fromPath, to: toPath, status: "runtime changed", allowedChanges: [], diff };
  }
  const allowedChanges: AllowedChange[] = [];
  if (before.propTypesRemoved > after.propTypesRemoved) allowedChanges.push("PropTypes removed");
  if (before.moduleForms !== after.moduleForms) allowedChanges.push("module syntax converted");
  return { from: fromPath, to: toPath, status: "runtime identical", allowedChanges, diff: [] };
}

export interface NormalizedModule {
  /** Canonical code without types, comments, module syntax or PropTypes. */
  code: string;
  /** Imported module specifiers (extension-less), sorted. */
  imports: string[];
  /** Exported names, sorted. */
  exports: string[];
  /** Number of PropTypes statements removed. */
  propTypesRemoved: number;
  /** Which module forms appeared: "cjs", "esm", "cjs+esm" or "none". */
  moduleForms: string;
}

export function normalize(fileName: string, source: string): NormalizedModule {
  const stripped = ts.transpileModule(source, {
    fileName,
    reportDiagnostics: false,
    compilerOptions: {
      // Type-only class fields (`x: number;`) are erased, as Babel's
      // TypeScript preset and tsc (without define semantics) do: declaring a
      // field's type is not a runtime change.
      target: ts.ScriptTarget.ES2022,
      useDefineForClassFields: false,
      module: ts.ModuleKind.Preserve,
      jsx: ts.JsxEmit.Preserve,
      removeComments: true,
      allowJs: true,
      isolatedModules: true,
      verbatimModuleSyntax: false,
    },
  }).outputText;

  const sf = ts.createSourceFile("normalized.jsx", stripped, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
  const info = { imports: new Set<string>(), exports: new Set<string>(), propTypesRemoved: 0, cjs: false, esm: false };
  const result = ts.transform(sf, [moduleAndPropTypes(info), canonicalFormatting, unwrapParens, dropEmptyExports]);
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const code = printer.printFile(result.transformed[0]!);
  result.dispose();

  return {
    code,
    imports: [...info.imports].sort(),
    exports: [...info.exports].sort(),
    propTypesRemoved: info.propTypesRemoved,
    moduleForms: info.cjs && info.esm ? "cjs+esm" : info.cjs ? "cjs" : info.esm ? "esm" : "none",
  };
}

interface ModuleInfo {
  imports: Set<string>;
  exports: Set<string>;
  propTypesRemoved: number;
  cjs: boolean;
  esm: boolean;
}

const DEFAULT_EXPORT = "__lithify_default";

/**
 * Top-level normalisation, applied identically to both sides:
 * imports/requires are removed (specifiers recorded); export syntax is
 * removed (names recorded; default exports become `const __lithify_default =
 * …`); PropTypes code is removed.
 */
function moduleAndPropTypes(info: ModuleInfo): ts.TransformerFactory<ts.SourceFile> {
  return (context) => (sf) => {
    const f = context.factory;
    const propTypesBindings = new Set<string>();
    const out: ts.Statement[] = [];

    const usesPropTypes = (node: ts.Node): boolean => {
      let found = false;
      const visit = (n: ts.Node): void => {
        if (found) return;
        if (ts.isIdentifier(n) && propTypesBindings.has(n.text)) found = true;
        else ts.forEachChild(n, visit);
      };
      visit(node);
      return found;
    };
    const defaultConst = (expr: ts.Expression): ts.Statement =>
      f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList(
          [f.createVariableDeclaration(DEFAULT_EXPORT, undefined, undefined, expr)],
          ts.NodeFlags.Const,
        ),
      );

    for (const stmt of sf.statements) {
      // import … from "m" / import "m"
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        info.esm = true;
        const spec = stmt.moduleSpecifier.text;
        if (spec === "prop-types") {
          collectImportNames(stmt, propTypesBindings);
          info.propTypesRemoved += 1;
          continue;
        }
        info.imports.add(normalizeSpecifier(spec));
        continue;
      }
      // import x = require("m")
      if (ts.isImportEqualsDeclaration(stmt) && ts.isExternalModuleReference(stmt.moduleReference)) {
        info.cjs = true;
        const expr = stmt.moduleReference.expression;
        if (ts.isStringLiteral(expr)) recordRequire(expr.text, stmt.name.text, info, propTypesBindings);
        continue;
      }
      // const x = require("m") / const { a } = require("m") / require("m").y
      if (ts.isVariableStatement(stmt)) {
        const kept: ts.VariableDeclaration[] = [];
        let changed = false;
        for (const decl of stmt.declarationList.declarations) {
          const spec = decl.initializer !== undefined ? requireSpecifier(decl.initializer) : undefined;
          if (spec !== undefined) {
            info.cjs = true;
            changed = true;
            const names: string[] = [];
            collectBindingNames(decl.name, names);
            for (const name of names) recordRequire(spec, name, info, propTypesBindings);
            if (spec === "prop-types") info.propTypesRemoved += 1;
            continue;
          }
          if (decl.initializer !== undefined && usesPropTypes(decl.initializer)) {
            // PropTypes declarations (exported or not) may be removed.
            info.propTypesRemoved += 1;
            changed = true;
            continue;
          }
          kept.push(decl);
        }
        const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
        if (isExported) {
          info.esm = true;
          for (const decl of kept) {
            const names: string[] = [];
            collectBindingNames(decl.name, names);
            for (const name of names) info.exports.add(name);
          }
        }
        if (kept.length === 0) continue;
        if (changed || isExported) {
          out.push(
            f.createVariableStatement(
              withoutExportModifiers(stmt),
              f.updateVariableDeclarationList(stmt.declarationList, kept),
            ),
          );
        } else {
          out.push(stmt);
        }
        continue;
      }
      // export function / export class / export default function
      if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        info.esm = true;
        const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);
        if (isDefault) info.exports.add("default");
        if (stmt.name !== undefined && !isDefault) info.exports.add(stmt.name.text);
        const modifiers = withoutExportModifiers(stmt);
        if (stmt.name === undefined) {
          // export default function () {} → const default = function () {}
          out.push(
            defaultConst(
              ts.isFunctionDeclaration(stmt)
                ? f.createFunctionExpression(modifiers?.filter(ts.isModifier), stmt.asteriskToken, undefined, stmt.typeParameters, stmt.parameters, stmt.type, stmt.body ?? f.createBlock([]))
                : f.createClassExpression(modifiers, undefined, stmt.typeParameters, stmt.heritageClauses, stmt.members),
            ),
          );
          continue;
        }
        out.push(
          ts.isFunctionDeclaration(stmt)
            ? f.updateFunctionDeclaration(stmt, modifiers?.filter(ts.isModifier), stmt.asteriskToken, stmt.name, stmt.typeParameters, stmt.parameters, stmt.type, stmt.body)
            : f.updateClassDeclaration(stmt, modifiers, stmt.name, stmt.typeParameters, stmt.heritageClauses, stmt.members),
        );
        if (isDefault) out.push(defaultConst(f.createIdentifier(stmt.name.text)));
        continue;
      }
      // export { a, b as c } / export { x } from "m" / export * from "m"
      if (ts.isExportDeclaration(stmt)) {
        info.esm = true;
        if (stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)) {
          info.imports.add(normalizeSpecifier(stmt.moduleSpecifier.text));
        }
        const clause = stmt.exportClause;
        if (clause === undefined) info.exports.add(`*`);
        else if (ts.isNamespaceExport(clause)) info.exports.add(clause.name.text);
        else for (const el of clause.elements) info.exports.add(el.name.text);
        continue;
      }
      // export default expr / export = expr
      if (ts.isExportAssignment(stmt)) {
        if (stmt.isExportEquals === true) {
          info.cjs = true;
          out.push(...cjsExportStatements(stmt.expression, info, defaultConst));
        } else {
          info.esm = true;
          info.exports.add("default");
          out.push(defaultConst(stmt.expression));
        }
        continue;
      }
      if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression)) {
        const { left, right, operatorToken } = stmt.expression;
        if (operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          // X.propTypes = …
          if (ts.isPropertyAccessExpression(left) && left.name.text === "propTypes") {
            info.propTypesRemoved += 1;
            continue;
          }
          // module.exports = …
          if (isModuleExports(left)) {
            info.cjs = true;
            out.push(...cjsExportStatements(right, info, defaultConst));
            continue;
          }
          // exports.x = … / module.exports.x = …
          if (
            ts.isPropertyAccessExpression(left) &&
            ((ts.isIdentifier(left.expression) && left.expression.text === "exports") || isModuleExports(left.expression))
          ) {
            info.cjs = true;
            const name = left.name.text;
            info.exports.add(name);
            if (!(ts.isIdentifier(right) && right.text === name)) {
              out.push(
                f.createVariableStatement(
                  undefined,
                  f.createVariableDeclarationList([f.createVariableDeclaration(name, undefined, undefined, right)], ts.NodeFlags.Const),
                ),
              );
            }
            continue;
          }
        }
      }
      out.push(stmt);
    }
    return f.updateSourceFile(sf, out);
  };
}

/** `module.exports = { a, b }` exports a and b (when every property is a
 *  same-named identifier); anything else is the default export. */
function cjsExportStatements(
  value: ts.Expression,
  info: ModuleInfo,
  defaultConst: (expr: ts.Expression) => ts.Statement,
): ts.Statement[] {
  if (
    ts.isObjectLiteralExpression(value) &&
    value.properties.every(
      (p) =>
        ts.isShorthandPropertyAssignment(p) ||
        (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ts.isIdentifier(p.initializer) && p.initializer.text === p.name.text),
    )
  ) {
    for (const p of value.properties) {
      if (p.name !== undefined && ts.isIdentifier(p.name)) info.exports.add(p.name.text);
    }
    return [];
  }
  info.exports.add("default");
  return [defaultConst(value)];
}

function recordRequire(spec: string, _name: string, info: ModuleInfo, propTypesBindings: Set<string>): void {
  if (spec === "prop-types") {
    propTypesBindings.add(_name);
    return;
  }
  info.imports.add(normalizeSpecifier(spec));
}

function requireSpecifier(node: ts.Expression): string | undefined {
  let expr: ts.Expression = node;
  for (;;) {
    if (ts.isCallExpression(expr)) {
      if (ts.isIdentifier(expr.expression) && expr.expression.text === "require") {
        const arg = expr.arguments[0];
        return arg !== undefined && ts.isStringLiteral(arg) ? arg.text : undefined;
      }
      expr = expr.expression;
    } else if (ts.isPropertyAccessExpression(expr) || ts.isParenthesizedExpression(expr)) {
      expr = expr.expression;
    } else {
      return undefined;
    }
  }
}

function collectImportNames(stmt: ts.ImportDeclaration, into: Set<string>): void {
  const clause = stmt.importClause;
  if (clause === undefined) return;
  if (clause.name !== undefined) into.add(clause.name.text);
  const bindings = clause.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) into.add(bindings.name.text);
  else for (const el of bindings.elements) into.add(el.name.text);
}

function collectBindingNames(name: ts.BindingName, into: string[]): void {
  if (ts.isIdentifier(name)) {
    into.push(name.text);
    return;
  }
  for (const el of name.elements) {
    if (!ts.isOmittedExpression(el)) collectBindingNames(el.name, into);
  }
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
}

function withoutExportModifiers(node: ts.Node): ts.ModifierLike[] | undefined {
  if (!ts.canHaveModifiers(node)) return undefined;
  const kept = (ts.getModifiers(node) ?? []).filter(
    (m) => m.kind !== ts.SyntaxKind.ExportKeyword && m.kind !== ts.SyntaxKind.DefaultKeyword,
  );
  return kept.length > 0 ? kept : undefined;
}

function isModuleExports(node: ts.Node): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "module" &&
    node.name.text === "exports"
  );
}

/** "./x.js", "./x.ts", "./x" are the same module for comparison. */
function normalizeSpecifier(spec: string): string {
  return spec.replace(/\.(m|c)?(j|t)sx?$/, "");
}

/**
 * Differences that are only spelling, not behaviour:
 *
 * - string literals with the same value (`'a'` vs `"a"`, `"\u0061"` vs `"a"`,
 *   a substitution-free template literal vs a quoted string);
 * - numeric / bigint literals with the same value (`1e3` vs `1000`,
 *   `0x10` vs `16`, `1_000` vs `1000`);
 * - arrow functions with one bare parameter (`x => y` vs `(x) => y`);
 * - trailing commas in lists.
 *
 * Regex literals are deliberately left untouched: a dropped flag or an
 * altered character is a real runtime change and must still fail.
 */
const canonicalFormatting: ts.TransformerFactory<ts.SourceFile> = (context) => {
  const f = context.factory;

  const clearTrailingCommas = (node: ts.Node): void => {
    for (const key of Object.keys(node)) {
      if (key === "parent") continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        if ("hasTrailingComma" in value) {
          (value as unknown as { hasTrailingComma: boolean }).hasTrailingComma = false;
        }
        for (const item of value) {
          if (isAstNode(item)) clearTrailingCommas(item);
        }
      } else if (isAstNode(value)) {
        clearTrailingCommas(value);
      }
    }
  };

  const visit = (node: ts.Node): ts.Node => {
    if (ts.isStringLiteral(node)) {
      return f.createStringLiteral(node.text);
    }
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      const tagged = node.parent !== undefined && ts.isTaggedTemplateExpression(node.parent);
      return tagged ? node : f.createStringLiteral(node.text);
    }
    if (ts.isNumericLiteral(node)) {
      const raw = node.text.replace(/_/g, "");
      const value = Number(raw);
      if (Number.isFinite(value) || value === Infinity) {
        return f.createNumericLiteral(value === Infinity ? "1e400" : String(value));
      }
      return node;
    }
    if (ts.isBigIntLiteral(node)) {
      try {
        const raw = node.text.replace(/_/g, "").replace(/n$/, "");
        return f.createBigIntLiteral(`${BigInt(raw).toString()}n`);
      } catch {
        return node;
      }
    }
    if (ts.isArrowFunction(node) && node.parameters.length === 1) {
      const p = node.parameters[0]!;
      if (
        ts.isIdentifier(p.name) &&
        p.type === undefined &&
        p.initializer === undefined &&
        p.questionToken === undefined &&
        p.dotDotDotToken === undefined &&
        (p.modifiers === undefined || p.modifiers.length === 0)
      ) {
        // A fresh parameter node has no source position, so the printer
        // always emits the parentheses.
        const param = f.createParameterDeclaration(undefined, undefined, p.name.text, undefined, undefined, undefined);
        const body = ts.visitNode(node.body, visit) as ts.ConciseBody;
        return f.updateArrowFunction(node, node.modifiers, node.typeParameters, [param], node.type, node.equalsGreaterThanToken, body);
      }
    }
    return ts.visitEachChild(node, visit, context);
  };

  return (sf) => {
    clearTrailingCommas(sf);
    return ts.visitNode(sf, visit) as ts.SourceFile;
  };
};

function isAstNode(value: unknown): value is ts.Node {
  return typeof value === "object" && value !== null && typeof (value as { kind?: unknown }).kind === "number";
}

/** Remove parentheses everywhere; the factory's update functions put back
 *  only the ones precedence requires, so `(x as T)` and `x` print the same. */
const unwrapParens: ts.TransformerFactory<ts.SourceFile> = (context) => {
  const visit = (node: ts.Node): ts.Node => {
    if (ts.isParenthesizedExpression(node)) {
      return ts.visitNode(node.expression, visit) as ts.Expression;
    }
    return ts.visitEachChild(node, visit, context);
  };
  return (sf) => ts.visitNode(sf, visit) as ts.SourceFile;
};

/** transpileModule can add `export {}` to keep a file a module. */
const dropEmptyExports: ts.TransformerFactory<ts.SourceFile> = (context) => (sf) =>
  context.factory.updateSourceFile(
    sf,
    sf.statements.filter(
      (s) =>
        !(
          ts.isExportDeclaration(s) &&
          s.moduleSpecifier === undefined &&
          s.exportClause !== undefined &&
          ts.isNamedExports(s.exportClause) &&
          s.exportClause.elements.length === 0
        ),
    ),
  );

function setDiff(label: string, before: readonly string[], after: readonly string[]): string[] {
  const a = new Set(before);
  const b = new Set(after);
  return [
    ...[...a].filter((x) => !b.has(x)).map((x) => `- ${label}: ${x}`),
    ...[...b].filter((x) => !a.has(x)).map((x) => `+ ${label}: ${x}`),
  ];
}

/** Minimal LCS line diff: only changed lines, "- " / "+ " prefixed. */
export function lineDiff(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > 4_000_000) {
    return [...a.map((l) => `- ${l}`), ...b.map((l) => `+ ${l}`)];
  }
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push(`- ${a[i]}`);
      i++;
    } else {
      out.push(`+ ${b[j]}`);
      j++;
    }
  }
  while (i < a.length) out.push(`- ${a[i++]}`);
  while (j < b.length) out.push(`+ ${b[j++]}`);
  return out;
}
