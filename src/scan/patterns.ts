import path from "node:path";
import ts from "typescript";
import { PATTERN_KEYS } from "./types.ts";
import type { PatternKey } from "./types.ts";

const REACT_HOOKS: ReadonlySet<string> = new Set([
  "useState",
  "useEffect",
  "useMemo",
  "useCallback",
  "useRef",
  "useReducer",
  "useContext",
  "useLayoutEffect",
  "useInsertionEffect",
  "useTransition",
  "useDeferredValue",
  "useId",
  "useImperativeHandle",
  "useSyncExternalStore",
  "useActionState",
  "useOptimistic",
]);

const EMITTER_METHODS: ReadonlySet<string> = new Set(["emit", "on", "once", "off", "addListener", "removeListener"]);

export interface SourceAnalysis {
  patterns: PatternKey[];
  /** Import specifiers exactly as written (relative and package). */
  specifiers: string[];
}

/** ScriptKind from a file extension — .jsx must parse as JSX. */
export function scriptKindFor(fileName: string): ts.ScriptKind {
  switch (path.posix.extname(fileName).toLowerCase()) {
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".cjs":
    case ".js":
    case ".mjs":
    default:
      return ts.ScriptKind.JS;
  }
}

/**
 * Detect Lithify's lightweight patterns and collect import specifiers from a
 * single file using the TypeScript compiler's AST (no regexes).
 */
export function analyzeSource(fileName: string, source: string): SourceAnalysis {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(fileName),
  );

  const found = new Set<PatternKey>();
  const specifiers = new Set<string>();

  const addSpecifier = (node: ts.Node | undefined): void => {
    if (node !== undefined && ts.isStringLiteralLike(node)) {
      specifiers.add(node.text);
    }
  };

  const visit = (node: ts.Node): void => {
    switch (node.kind) {
      case ts.SyntaxKind.JsxElement:
      case ts.SyntaxKind.JsxSelfClosingElement:
      case ts.SyntaxKind.JsxFragment:
        found.add("react-component");
        break;
      case ts.SyntaxKind.ClassDeclaration:
      case ts.SyntaxKind.ClassExpression: {
        found.add("class");
        const cls = node as ts.ClassDeclaration | ts.ClassExpression;
        for (const clause of cls.heritageClauses ?? []) {
          for (const type of clause.types) {
            const base = type.expression.getText(sourceFile);
            if (/(^|\.)EventEmitter$/.test(base)) found.add("event-emitter");
            if (/(^|\.)Component$/.test(base)) found.add("react-component");
          }
        }
        break;
      }
      case ts.SyntaxKind.ImportDeclaration: {
        const decl = node as ts.ImportDeclaration;
        addSpecifier(decl.moduleSpecifier);
        const pkg = ts.isStringLiteralLike(decl.moduleSpecifier) ? decl.moduleSpecifier.text : "";
        if (pkg === "prop-types") found.add("prop-types");
        if (pkg === "events" || pkg === "node:events") found.add("event-emitter");
        break;
      }
      case ts.SyntaxKind.ExportDeclaration: {
        const decl = node as ts.ExportDeclaration;
        addSpecifier(decl.moduleSpecifier);
        if (decl.exportClause !== undefined && ts.isNamedExports(decl.exportClause)) {
          if (decl.exportClause.elements.length > 0) found.add("named-export");
        }
        break;
      }
      case ts.SyntaxKind.ExportAssignment:
        found.add("default-export");
        break;
      case ts.SyntaxKind.CallExpression: {
        const call = node as ts.CallExpression;
        const callee = call.expression;
        if (callee.kind === ts.SyntaxKind.ImportKeyword) {
          addSpecifier(call.arguments[0]);
        } else if (ts.isIdentifier(callee)) {
          const name = callee.text;
          if (name === "fetch") found.add("fetch");
          if (name === "require") {
            found.add("cjs-require");
            addSpecifier(call.arguments[0]);
          }
          if (REACT_HOOKS.has(name)) found.add("react-hook");
        } else if (ts.isPropertyAccessExpression(callee)) {
          const member = callee.name.text;
          const object = callee.expression;
          if (ts.isIdentifier(object)) {
            if (object.text === "JSON" && member === "parse") found.add("json-parse");
            if (object.text === "axios") found.add("fetch");
            if (object.text === "PropTypes") found.add("prop-types");
            if (object.text === "Object" && (member === "assign" || member === "keys" || member === "values" || member === "entries")) {
              // Plain Object static calls are not patterns; listed here for clarity.
            }
          }
          if (member === "json" && call.arguments.length === 0) found.add("json-parse");
          if (EMITTER_METHODS.has(member)) found.add("event-emitter");
        }
        break;
      }
      case ts.SyntaxKind.PropertyAccessExpression: {
        const access = node as ts.PropertyAccessExpression;
        if (ts.isIdentifier(access.expression)) {
          const object = access.expression.text;
          if (object === "PropTypes") found.add("prop-types");
          if (object === "axios") found.add("fetch");
          if (access.name.text === "propTypes") found.add("prop-types");
          if (object === "module" && access.name.text === "exports") found.add("default-export");
          if (object === "exports") found.add("named-export");
        }
        break;
      }
      case ts.SyntaxKind.ComputedPropertyName: {
        const computed = node as ts.ComputedPropertyName;
        if (!ts.isStringLiteralLike(computed.expression) && !ts.isNumericLiteral(computed.expression)) {
          found.add("dynamic-object-key");
        }
        break;
      }
      case ts.SyntaxKind.ElementAccessExpression: {
        const access = node as ts.ElementAccessExpression;
        const isAssignmentTarget =
          access.parent !== undefined &&
          ts.isBinaryExpression(access.parent) &&
          access.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          access.parent.left === access;
        const key = access.argumentExpression;
        const isStaticKey = ts.isStringLiteralLike(key) || ts.isNumericLiteral(key);
        if (isAssignmentTarget && !isStaticKey) found.add("dynamic-object-key");
        break;
      }
      case ts.SyntaxKind.BinaryExpression: {
        const binary = node as ts.BinaryExpression;
        if (binary.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(binary.left)) {
          const left = binary.left;
          if (ts.isIdentifier(left.expression) && left.expression.text === "module" && left.name.text === "exports") {
            found.add("default-export");
          }
        }
        break;
      }
      default:
        break;
    }

    // `export function foo` / `export const x` → named-export;
    // `export default function` → default-export.
    const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    if (modifiers !== undefined && modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
        found.add("default-export");
      } else {
        found.add("named-export");
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return {
    patterns: PATTERN_KEYS.filter((key) => found.has(key)),
    specifiers: [...specifiers],
  };
}
