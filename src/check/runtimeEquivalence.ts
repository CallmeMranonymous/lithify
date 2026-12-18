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
 *   import/export.
 *
 * Module wiring is compared separately from the code: which module and
 * exported name each local binding comes from, which local (or re-exported
 * binding) each export name points to, `export *` sources, and the order in
 * which modules are loaded (side-effect imports included). Type-only imports
 * and exports are erased before the comparison, so adding them is fine.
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
  diff.push(...moduleDiff(before, after));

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
  /** Local binding → where it is imported from ("<module> <name>"). */
  bindings: Record<string, string>;
  /** Export name → what it points to ("local x" or "<module> <name>"). */
  exportTargets: Record<string, string>;
  /** Modules re-exported with `export * from`, sorted. */
  starExports: string[];
  /** Modules in the order they are first loaded. */
  loadOrder: string[];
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
  const info: ModuleInfo = {
    imports: new Set<string>(),
    exports: new Map<string, ExportTarget>(),
    bindings: new Map<string, BindingSource>(),
    stars: new Set<string>(),
    loads: [],
    propTypesRemoved: 0,
    cjs: false,
    esm: false,
  };
  const result = ts.transform(sf, [moduleAndPropTypes(info), canonicalFormatting, unwrapParens, dropEmptyExports]);
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const code = printer.printFile(result.transformed[0]!);
  result.dispose();

  const exportTargets: Record<string, string> = {};
  for (const name of [...info.exports.keys()].sort()) {
    exportTargets[name] = describeTarget(resolveTarget(info.exports.get(name)!, info.bindings));
  }
  const bindings: Record<string, string> = {};
  for (const name of [...info.bindings.keys()].sort()) bindings[name] = describeSource(info.bindings.get(name)!);
  const normalized: NormalizedModule = {
    code,
    imports: [...info.imports].sort(),
    exports: [...info.exports.keys()].sort(),
    bindings,
    exportTargets,
    starExports: [...info.stars].sort(),
    loadOrder: [...new Set(info.loads)],
    propTypesRemoved: info.propTypesRemoved,
    moduleForms: info.cjs && info.esm ? "cjs+esm" : info.cjs ? "cjs" : info.esm ? "esm" : "none",
  };
  wiringCache.set(normalized, { bindings: info.bindings, exports: resolvedExports(info) });
  return normalized;
}

function resolvedExports(info: ModuleInfo): Map<string, ExportTarget> {
  const out = new Map<string, ExportTarget>();
  for (const [name, target] of info.exports) out.set(name, resolveTarget(target, info.bindings));
  return out;
}

/**
 * Where a local binding comes from. `whole` marks a CommonJS
 * `const x = require("m")` (or `import x = require("m")`): the whole module
 * object, which an ESM conversion may spell as a default or namespace import.
 */
interface BindingSource {
  module: string;
  /** Imported name: "default", "*" (namespace), a named export, or a
   *  member path for destructured / property requires. */
  name: string;
  whole: boolean;
}

type ExportTarget = { kind: "local"; name: string } | { kind: "import"; source: BindingSource };

interface ModuleInfo {
  imports: Set<string>;
  /** Export name → target. */
  exports: Map<string, ExportTarget>;
  /** Local name → import source. */
  bindings: Map<string, BindingSource>;
  /** `export * from` modules. */
  stars: Set<string>;
  /** Module load order (with repeats; deduplicated later). */
  loads: string[];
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
        const module = normalizeSpecifier(spec);
        info.imports.add(module);
        info.loads.push(module);
        recordImportBindings(stmt, module, info);
        continue;
      }
      // import x = require("m")
      if (ts.isImportEqualsDeclaration(stmt) && ts.isExternalModuleReference(stmt.moduleReference)) {
        info.cjs = true;
        const expr = stmt.moduleReference.expression;
        if (ts.isStringLiteral(expr)) {
          recordRequire(expr.text, info, propTypesBindings, [[stmt.name.text, { name: "*", whole: true }]]);
        }
        continue;
      }
      // const x = require("m") / const { a } = require("m") / require("m").y
      if (ts.isVariableStatement(stmt)) {
        const kept: ts.VariableDeclaration[] = [];
        let changed = false;
        for (const decl of stmt.declarationList.declarations) {
          const req = decl.initializer !== undefined ? requireChain(decl.initializer) : undefined;
          if (req !== undefined) {
            info.cjs = true;
            changed = true;
            const names: Array<[string, { name: string; whole: boolean }]> = [];
            collectRequireBindings(decl.name, req.path, names);
            recordRequire(req.spec, info, propTypesBindings, names);
            if (req.spec === "prop-types") info.propTypesRemoved += 1;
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
            for (const name of names) info.exports.set(name, { kind: "local", name });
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
        if (isDefault) info.exports.set("default", { kind: "local", name: DEFAULT_EXPORT });
        if (stmt.name !== undefined && !isDefault) info.exports.set(stmt.name.text, { kind: "local", name: stmt.name.text });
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
        const from =
          stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)
            ? normalizeSpecifier(stmt.moduleSpecifier.text)
            : undefined;
        if (from !== undefined) {
          info.imports.add(from);
          info.loads.push(from);
        }
        const clause = stmt.exportClause;
        if (clause === undefined) {
          if (from !== undefined) info.stars.add(from);
        } else if (ts.isNamespaceExport(clause)) {
          if (from !== undefined) info.exports.set(clause.name.text, { kind: "import", source: { module: from, name: "*", whole: false } });
        } else {
          for (const el of clause.elements) {
            const inner = (el.propertyName ?? el.name).text;
            info.exports.set(
              el.name.text,
              from !== undefined
                ? { kind: "import", source: { module: from, name: inner, whole: false } }
                : { kind: "local", name: inner },
            );
          }
        }
        continue;
      }
      // export default expr / export = expr
      if (ts.isExportAssignment(stmt)) {
        if (stmt.isExportEquals === true) {
          info.cjs = true;
          out.push(...cjsExportStatements(stmt.expression, info, defaultConst));
        } else {
          info.esm = true;
          info.exports.set("default", { kind: "local", name: DEFAULT_EXPORT });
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
            info.exports.set(name, { kind: "local", name });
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
      // require("m"); — a side-effect require
      if (ts.isExpressionStatement(stmt)) {
        const req = requireChain(stmt.expression);
        if (req !== undefined && req.path.length === 0) {
          info.cjs = true;
          recordRequire(req.spec, info, propTypesBindings, []);
          continue;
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
      if (p.name !== undefined && ts.isIdentifier(p.name)) info.exports.set(p.name.text, { kind: "local", name: p.name.text });
    }
    return [];
  }
  info.exports.set("default", { kind: "local", name: DEFAULT_EXPORT });
  return [defaultConst(value)];
}

function recordRequire(
  spec: string,
  info: ModuleInfo,
  propTypesBindings: Set<string>,
  names: ReadonlyArray<[string, { name: string; whole: boolean }]>,
): void {
  if (spec === "prop-types") {
    for (const [local] of names) propTypesBindings.add(local);
    return;
  }
  const module = normalizeSpecifier(spec);
  info.imports.add(module);
  info.loads.push(module);
  for (const [local, from] of names) info.bindings.set(local, { module, ...from });
}

function recordImportBindings(stmt: ts.ImportDeclaration, module: string, info: ModuleInfo): void {
  const clause = stmt.importClause;
  if (clause === undefined || clause.isTypeOnly) return;
  if (clause.name !== undefined) info.bindings.set(clause.name.text, { module, name: "default", whole: false });
  const bindings = clause.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) {
    info.bindings.set(bindings.name.text, { module, name: "*", whole: false });
    return;
  }
  for (const el of bindings.elements) {
    if (el.isTypeOnly) continue;
    info.bindings.set(el.name.text, { module, name: (el.propertyName ?? el.name).text, whole: false });
  }
}

/** `require("m")`, optionally followed by property accesses / calls:
 *  the specifier and the member path after it ("()" for a call). */
function requireChain(node: ts.Expression): { spec: string; path: string[] } | undefined {
  const path: string[] = [];
  let expr: ts.Expression = node;
  for (;;) {
    if (ts.isCallExpression(expr)) {
      if (ts.isIdentifier(expr.expression) && expr.expression.text === "require") {
        const arg = expr.arguments[0];
        return arg !== undefined && ts.isStringLiteral(arg) ? { spec: arg.text, path: path.reverse() } : undefined;
      }
      path.push(`(${expr.arguments.map((a) => a.getText()).join(", ")})`);
      expr = expr.expression;
    } else if (ts.isPropertyAccessExpression(expr)) {
      path.push(expr.name.text);
      expr = expr.expression;
    } else if (ts.isParenthesizedExpression(expr)) {
      expr = expr.expression;
    } else {
      return undefined;
    }
  }
}

/** Locals bound by `<pattern> = require("m")<path>`, with the member path
 *  each one reads (destructuring included; defaults kept in the key). */
function collectRequireBindings(
  name: ts.BindingName,
  path: readonly string[],
  into: Array<[string, { name: string; whole: boolean }]>,
): void {
  if (ts.isIdentifier(name)) {
    into.push([name.text, path.length === 0 ? { name: "*", whole: true } : { name: path.join("."), whole: false }]);
    return;
  }
  name.elements.forEach((el, index) => {
    if (ts.isOmittedExpression(el)) return;
    let key: string;
    if (el.dotDotDotToken !== undefined) key = "...";
    else if (ts.isObjectBindingPattern(name)) {
      const prop = el.propertyName ?? el.name;
      key = ts.isIdentifier(prop) || ts.isStringLiteral(prop) || ts.isNumericLiteral(prop) ? prop.text : prop.getText();
    } else key = `[${index}]`;
    if (el.initializer !== undefined) key += `=${el.initializer.getText()}`;
    collectRequireBindings(el.name, [...path, key], into);
  });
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

/** An export that names an imported binding points at that import. */
function resolveTarget(target: ExportTarget, bindings: ReadonlyMap<string, BindingSource>): ExportTarget {
  if (target.kind === "local") {
    const source = bindings.get(target.name);
    if (source !== undefined) return { kind: "import", source };
  }
  return target;
}

function describeSource(source: BindingSource): string {
  return `${source.module} ${source.whole ? "(whole module)" : source.name}`;
}

function describeTarget(target: ExportTarget): string {
  return target.kind === "local" ? `local ${target.name === DEFAULT_EXPORT ? "(default expression)" : target.name}` : describeSource(target.source);
}

/** Same module and name. A CommonJS whole-module require matches a default
 *  or namespace import of the same module (the allowed conversion). */
function sameSource(a: BindingSource, b: BindingSource): boolean {
  if (a.module !== b.module) return false;
  if (a.name === b.name && a.whole === b.whole) return true;
  const wholeLike = (s: BindingSource) => s.whole || s.name === "default" || s.name === "*";
  return (a.whole || b.whole) && wholeLike(a) && wholeLike(b);
}

function sameTarget(a: ExportTarget, b: ExportTarget): boolean {
  if (a.kind === "local" && b.kind === "local") return a.name === b.name;
  if (a.kind === "import" && b.kind === "import") return sameSource(a.source, b.source);
  return false;
}

/**
 * Module wiring differences: import bindings (local → module + name),
 * export targets (export name → local or re-exported binding), `export *`
 * sources and module load order.
 */
function moduleDiff(before: NormalizedModule, after: NormalizedModule): string[] {
  const a = wiringOf(before);
  const b = wiringOf(after);
  const out: string[] = [];
  for (const local of [...new Set([...a.bindings.keys(), ...b.bindings.keys()])].sort()) {
    const x = a.bindings.get(local);
    const y = b.bindings.get(local);
    if (x !== undefined && y !== undefined && sameSource(x, y)) continue;
    if (x !== undefined) out.push(`- import ${local} from ${describeSource(x)}`);
    if (y !== undefined) out.push(`+ import ${local} from ${describeSource(y)}`);
  }
  for (const name of [...new Set([...a.exports.keys(), ...b.exports.keys()])].sort()) {
    const x = a.exports.get(name);
    const y = b.exports.get(name);
    if (x !== undefined && y !== undefined && sameTarget(x, y)) continue;
    if (x !== undefined) out.push(`- export ${name} = ${describeTarget(x)}`);
    if (y !== undefined) out.push(`+ export ${name} = ${describeTarget(y)}`);
  }
  out.push(...setDiff("export * from", before.starExports, after.starExports));
  const sameModules =
    before.loadOrder.length === after.loadOrder.length && before.loadOrder.every((m) => after.loadOrder.includes(m));
  if (sameModules && before.loadOrder.join("\n") !== after.loadOrder.join("\n")) {
    out.push(`- import order: ${before.loadOrder.join(", ")}`, `+ import order: ${after.loadOrder.join(", ")}`);
  }
  return out;
}

/** Rebuild structured wiring from a NormalizedModule (kept on the module so
 *  normalize() stays serialisable). */
const wiringCache = new WeakMap<NormalizedModule, { bindings: Map<string, BindingSource>; exports: Map<string, ExportTarget> }>();
function wiringOf(mod: NormalizedModule): { bindings: Map<string, BindingSource>; exports: Map<string, ExportTarget> } {
  const cached = wiringCache.get(mod);
  if (cached === undefined) throw new Error("internal: module wiring missing");
  return cached;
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
