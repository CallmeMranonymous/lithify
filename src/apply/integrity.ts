import path from "node:path";
import ts from "typescript";

/**
 * Structural integrity of a model-written file against the original: every
 * export and every top-level declaration of the original must still exist.
 * The one allowed removal is PropTypes code (declarations whose initializer
 * uses PropTypes), because the migration replaces PropTypes with types.
 *
 * Used for teacher replies (API and handoff) and, later, student output.
 */
export interface IntegrityResult {
  ok: boolean;
  missingExports: string[];
  missingDeclarations: string[];
}

interface Summary {
  exports: Set<string>;
  declarations: Set<string>;
  /** Top-level names whose declaration is PropTypes code (removable). */
  propTypesNames: Set<string>;
  /** name -> source text of the declaring statement (for repair prompts). */
  statementText: Map<string, string>;
}

export function checkIntegrity(
  originalPath: string,
  originalSource: string,
  newPath: string,
  newSource: string,
): IntegrityResult {
  const before = summarize(originalPath, originalSource);
  const after = summarize(newPath, newSource);

  const missingExports = [...before.exports]
    .filter((name) => !after.exports.has(name) && !before.propTypesNames.has(name))
    .sort();
  const missingDeclarations = [...before.declarations]
    .filter((name) => !after.declarations.has(name) && !before.propTypesNames.has(name))
    .sort();

  return {
    ok: missingExports.length === 0 && missingDeclarations.length === 0,
    missingExports,
    missingDeclarations,
  };
}

/** The original statements that declared the given names — shown to the
 *  teacher (as data) when they must be restored. */
export function originalDeclarationText(
  originalPath: string,
  originalSource: string,
  names: readonly string[],
): Array<{ name: string; text: string }> {
  const summary = summarize(originalPath, originalSource);
  const out: Array<{ name: string; text: string }> = [];
  const seen = new Set<string>();
  for (const name of names) {
    const text = summary.statementText.get(name);
    if (text !== undefined && !seen.has(text)) {
      seen.add(text);
      out.push({ name, text });
    }
  }
  return out;
}

function scriptKindOf(fileName: string): ts.ScriptKind {
  switch (path.extname(fileName).toLowerCase()) {
    case ".ts":
    case ".mts":
    case ".cts":
      return ts.ScriptKind.TS;
    case ".tsx":
      return ts.ScriptKind.TSX;
    default:
      // .js/.jsx/.mjs/.cjs: JSX kind also parses plain JavaScript.
      return ts.ScriptKind.JSX;
  }
}

function summarize(fileName: string, source: string): Summary {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const exports = new Set<string>();
  const declarations = new Set<string>();
  const propTypesNames = new Set<string>();
  const statementText = new Map<string, string>();

  // Local names bound to the prop-types package.
  const propTypesBindings = new Set<string>();
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === "prop-types" &&
      stmt.importClause !== undefined
    ) {
      const clause = stmt.importClause;
      if (clause.name !== undefined) propTypesBindings.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings !== undefined) {
        if (ts.isNamespaceImport(bindings)) propTypesBindings.add(bindings.name.text);
        else for (const el of bindings.elements) propTypesBindings.add(el.name.text);
      }
    }
  }
  const usesPropTypes = (node: ts.Node): boolean => {
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if (ts.isIdentifier(n) && propTypesBindings.has(n.text)) {
        found = true;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
  };

  const declare = (name: string, stmt: ts.Statement): void => {
    declarations.add(name);
    if (!statementText.has(name)) statementText.set(name, stmt.getText(sf));
  };

  for (const stmt of sf.statements) {
    const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) ?? [] : [];
    const isExported = modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    if (modifiers.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) continue;

    if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
      if (stmt.name !== undefined) declare(stmt.name.text, stmt);
      if (isExported) {
        const exportName = isDefault ? "default" : stmt.name?.text;
        if (exportName !== undefined) exports.add(exportName);
        if (isDefault) statementText.set("default", stmt.getText(sf));
      }
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        // `const x = require("…")` is an import (it may become `import x`),
        // not a declaration to preserve.
        if (decl.initializer !== undefined && isRequireCall(decl.initializer)) continue;
        const names = bindingNames(decl.name);
        const isPropTypes = decl.initializer !== undefined && usesPropTypes(decl.initializer);
        for (const name of names) {
          declare(name, stmt);
          if (isPropTypes) propTypesNames.add(name);
          if (isExported) exports.add(name);
        }
      }
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      const clause = stmt.exportClause;
      if (clause === undefined) {
        if (stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)) {
          exports.add(`* from ${stmt.moduleSpecifier.text}`);
        }
      } else if (ts.isNamespaceExport(clause)) {
        exports.add(clause.name.text);
      } else {
        for (const el of clause.elements) {
          if (!el.isTypeOnly) exports.add(el.name.text);
        }
      }
      continue;
    }

    if (ts.isExportAssignment(stmt)) {
      if (stmt.isExportEquals === true) {
        addCommonJsExports(stmt.expression, exports, statementText, stmt.getText(sf));
      } else {
        exports.add("default");
        statementText.set("default", stmt.getText(sf));
      }
      continue;
    }

    if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression)) {
      const { left, right, operatorToken } = stmt.expression;
      if (operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
      // module.exports = …
      if (isModuleExports(left)) {
        addCommonJsExports(right, exports, statementText, stmt.getText(sf));
        continue;
      }
      // exports.x = … / module.exports.x = …
      if (ts.isPropertyAccessExpression(left)) {
        const target = left.expression;
        if ((ts.isIdentifier(target) && target.text === "exports") || isModuleExports(target)) {
          exports.add(left.name.text);
          statementText.set(left.name.text, stmt.getText(sf));
        }
      }
    }
  }

  return { exports, declarations, propTypesNames, statementText };
}

/** `require("x")`, `require("x").y`, `require("x")()` … */
function isRequireCall(node: ts.Expression): boolean {
  let expr: ts.Expression = node;
  for (;;) {
    if (ts.isCallExpression(expr)) {
      if (ts.isIdentifier(expr.expression) && expr.expression.text === "require") return true;
      expr = expr.expression;
    } else if (ts.isPropertyAccessExpression(expr) || ts.isParenthesizedExpression(expr)) {
      expr = expr.expression;
    } else {
      return false;
    }
  }
}

function isModuleExports(node: ts.Node): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "module" &&
    node.name.text === "exports"
  );
}

/** `module.exports = { a, b }` / `export = { a, b }` export a and b; any
 *  other value is the module's default export. */
function addCommonJsExports(
  value: ts.Expression,
  exports: Set<string>,
  statementText: Map<string, string>,
  text: string,
): void {
  let expr = value;
  while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    expr = expr.expression;
  }
  if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      const name = prop.name !== undefined ? propertyNameText(prop.name) : undefined;
      if (name !== undefined) {
        exports.add(name);
        if (!statementText.has(name)) statementText.set(name, text);
      }
    }
    return;
  }
  exports.add("default");
  statementText.set("default", text);
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const out: string[] = [];
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue;
    out.push(...bindingNames(el.name));
  }
  return out;
}
