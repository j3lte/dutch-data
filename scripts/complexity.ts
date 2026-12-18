// Cyclomatic complexity gate: every function in src/ and scripts/ stays at or below MAX (AGENTS.md).
//
//   bun run check:complexity              fail when a function exceeds the limit
//   bun run check:complexity --top 20     also list the 20 most complex functions
//   bun run check:complexity --max 10     try a stricter limit
//
// CCN = 1 + one per decision: if, ?:, for/for-in/for-of, while, do, case (not default), catch, &&, ||, ??
// (and &&=, ||=, ??=). Optional chaining does not count: it guards a value, it is not a branch of logic.
// A nested function is measured on its own and does not add to its parent.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
// `typescript` is TypeScript 6 on purpose: the last release with the classic compiler API (TypeScript 7, which
// type-checks as `typescript-native`, exposes its parser only under `typescript/unstable/*`).
import ts from "typescript";

const DEFAULT_MAX = 15;
const ROOTS = ["src", "scripts"];
const ROOT_DIR = join(import.meta.dirname, "..");

export interface FunctionComplexity {
  file: string;
  line: number;
  name: string;
  ccn: number;
}

const DECISION_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

const DECISION_NODES = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.CatchClause,
]);

function isFunction(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function isDecision(node: ts.Node): boolean {
  if (DECISION_NODES.has(node.kind)) return true;
  return ts.isBinaryExpression(node) && DECISION_OPERATORS.has(node.operatorToken.kind);
}

/** Decisions inside `fn`, not counting nested functions (they are measured separately). */
function decisions(fn: ts.FunctionLikeDeclaration): number {
  let n = 0;
  function visit(node: ts.Node): void {
    if (node !== fn && isFunction(node)) return;
    if (isDecision(node)) n++;
    ts.forEachChild(node, visit);
  }
  visit(fn);
  return n;
}

function propertyName(name: ts.PropertyName, sf: ts.SourceFile): string {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : name.getText(sf);
}

/** `name: "tk_votes"` in the object literal that holds a `handler: …` property: names tool handlers. */
function toolName(obj: ts.ObjectLiteralExpression): string | undefined {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && propertyName(p.name, obj.getSourceFile()) === "name" && ts.isStringLiteral(p.initializer)) {
      return p.initializer.text;
    }
  }
  return undefined;
}

/** `Effect.fn("core.f")(function* …)`: the span name, so the generator is reported by the name traces show. */
function effectFnName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (!ts.isCallExpression(callee) || !ts.isPropertyAccessExpression(callee.expression)) return undefined;
  if (callee.expression.getText() !== "Effect.fn") return undefined;
  const first = callee.arguments[0];
  return first && ts.isStringLiteral(first) ? first.text : undefined;
}

function functionName(fn: ts.FunctionLikeDeclaration, sf: ts.SourceFile): string {
  if (fn.name) return propertyName(fn.name as ts.PropertyName, sf);
  if (ts.isConstructorDeclaration(fn)) return "constructor";
  const parent = fn.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isPropertyAssignment(parent)) {
    const prop = propertyName(parent.name, sf);
    const tool = ts.isObjectLiteralExpression(parent.parent) ? toolName(parent.parent) : undefined;
    return tool ? `${tool}.${prop}` : prop;
  }
  if (ts.isCallExpression(parent) && parent.arguments[0] === fn) {
    const span = effectFnName(parent);
    if (span) return span;
  }
  if (ts.isCallExpression(parent)) return `(callback of ${parent.expression.getText(sf).slice(0, 40)})`;
  return "(anonymous)";
}

export function measureSource(file: string, text: string): FunctionComplexity[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: FunctionComplexity[] = [];
  function visit(node: ts.Node): void {
    if (isFunction(node) && node.body) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      out.push({ file, line, name: functionName(node, sf), ccn: 1 + decisions(node) });
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return out;
}

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, acc);
    else if (/\.(ts|mts)$/.test(entry) && !entry.endsWith(".d.ts")) acc.push(path);
  }
  return acc;
}

function numberFlag(args: string[], flag: string): number | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const n = Number(args[i + 1]);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} needs a positive integer`);
  return n;
}

function main(args: string[]): number {
  const max = numberFlag(args, "--max") ?? DEFAULT_MAX;
  const top = numberFlag(args, "--top") ?? 0;
  const all: FunctionComplexity[] = [];
  for (const root of ROOTS) {
    for (const path of sourceFiles(join(ROOT_DIR, root))) {
      all.push(...measureSource(relative(ROOT_DIR, path), readFileSync(path, "utf8")));
    }
  }
  all.sort((a, b) => b.ccn - a.ccn);
  const over = all.filter((f) => f.ccn > max);
  const show = top > 0 ? all.slice(0, Math.max(top, over.length)) : over;
  for (const f of show) console.log(`${String(f.ccn).padStart(3)}  ${f.file}:${f.line}  ${f.name}`);
  const files = new Set(all.map((f) => f.file)).size;
  console.log(`${all.length} functions in ${files} files; ${over.length} above CCN ${max}.`);
  return over.length > 0 ? 1 : 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
