/**
 * Every property and navigation name an OData query refers to, with the entity it is looked up on. Pure and
 * source-agnostic: the caller supplies the schema through a `NavResolver`. Used to check queries against a `$metadata`
 * document; the parser does not validate OData syntax, it only finds names.
 */
export interface NameRef {
  entity: string;
  name: string;
  option: "$select" | "$filter" | "$orderby" | "$expand" | "$apply" | "path";
}

/** Target entity of the navigation property `name` on `entity`, or undefined when `name` is not a navigation. */
export type NavResolver = (entity: string, name: string) => string | undefined;

type OptionName = NameRef["option"];

interface Ctx {
  nav: NavResolver;
  out: NameRef[];
}

/** Lambda variables in scope; a variable over an unknown navigation maps to undefined (its paths are not checked). */
type Vars = ReadonlyMap<string, string | undefined>;

interface Cursor {
  s: string;
  i: number;
}

const KEYWORDS = new Set(["and", "or", "not", "eq", "ne", "gt", "ge", "lt", "le", "in", "has", "add", "sub", "mul", "div", "mod", "null", "true", "false", "asc", "desc"]);

const SEG = String.raw`\$?[A-Za-z_]\w*(?:\.\w+)*`;
const PATH = new RegExp(`${SEG}(?:/${SEG})*`, "y");
const GUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/y;
/** Numbers and (date)times, `2026-12-01T00:00:00+01:00` included. */
const NUMBER = /\d[\w:.+-]*/y;
const LAMBDA_VAR = /(\w+)\s*:/y;
const SPACE = /\s*/y;

/** Sticky match at `i`: reusing one regex is safe because lastIndex is set before every exec. */
function matchAt(re: RegExp, s: string, i: number): string | undefined {
  re.lastIndex = i;
  return re.exec(s)?.[0];
}

/** Split on `sep` outside parentheses and single-quoted literals (`''` toggles twice, so it stays inside). */
function splitTop(s: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === sep && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

/** `name(inner)` → [name, inner]; without parentheses inner is empty. */
function splitCall(item: string): [string, string] {
  const open = item.indexOf("(");
  if (open < 0) return [item.trim(), ""];
  const close = item.lastIndexOf(")");
  return [item.slice(0, open).trim(), item.slice(open + 1, close < open ? item.length : close)];
}

/** Path segments that can be names: `$count`, `$ref`, `*` and empties are not. */
function nameSegments(path: string): string[] {
  return path.split("/").map((p) => p.trim()).filter((p) => p !== "" && p !== "*" && !p.startsWith("$"));
}

/** Report each segment on its entity; returns the entity the last one navigates to (undefined for a property or an unknown name). */
function emitPath(ctx: Ctx, entity: string | undefined, segs: string[], option: OptionName): string | undefined {
  let cur = entity;
  for (const name of segs) {
    if (cur === undefined) return undefined;
    ctx.out.push({ entity: cur, name, option });
    cur = ctx.nav(cur, name);
  }
  return cur;
}

/** A path in an expression: starts at a lambda variable's entity when its first segment is one, else at the root. */
function emitScoped(ctx: Ctx, root: string, vars: Vars, segs: string[], option: OptionName): string | undefined {
  const first = segs[0];
  if (first !== undefined && vars.has(first)) return emitPath(ctx, vars.get(first), segs.slice(1), option);
  return emitPath(ctx, root, segs, option);
}

function skipString(st: Cursor): void {
  st.i++;
  while (st.i < st.s.length) {
    if (st.s[st.i] !== "'") st.i++;
    else if (st.s[st.i + 1] === "'") st.i += 2;
    else break;
  }
  st.i++;
}

/** After `any(` / `all(`: optional `var:` binding, then the body up to the matching `)`. */
function scanLambda(st: Cursor, ctx: Ctx, root: string, vars: Vars, option: OptionName, target: string | undefined): void {
  st.i += matchAt(SPACE, st.s, st.i)?.length ?? 0;
  const bound = matchAt(LAMBDA_VAR, st.s, st.i);
  let inner = vars;
  if (bound !== undefined) {
    inner = new Map(vars).set(bound.slice(0, bound.indexOf(":")).trim(), target);
    st.i += bound.length;
  }
  scanExpr(st, ctx, root, inner, option, true);
}

/** One identifier or path in a filter-like expression. */
function scanPath(st: Cursor, ctx: Ctx, root: string, vars: Vars, option: OptionName): void {
  const text = matchAt(PATH, st.s, st.i);
  if (text === undefined) {
    st.i++;
    return;
  }
  st.i += text.length;
  const next = st.s[st.i];
  const segs = text.split("/");
  const last = segs[segs.length - 1] as string;
  const isVar = vars.has(segs[0] as string);
  if (next === "'" || text.includes(".")) return; // typed literal prefix (`duration'P1D'`) or a qualified name
  if (segs.length === 1 && (KEYWORDS.has(last) || (next === "(" && !isVar))) return; // operator or function name
  if (segs.length > 1 && (last === "any" || last === "all") && next === "(") {
    const target = emitScoped(ctx, root, vars, nameSegments(segs.slice(0, -1).join("/")), option);
    st.i++;
    scanLambda(st, ctx, root, vars, option, target);
    return;
  }
  emitScoped(ctx, root, vars, nameSegments(text), option);
}

/** Scan a filter-like expression; `nested` stops after the `)` that closes it. One pass, no backtracking. */
function scanExpr(st: Cursor, ctx: Ctx, root: string, vars: Vars, option: OptionName, nested: boolean): void {
  while (st.i < st.s.length) {
    const c = st.s[st.i] as string;
    if (c === "'") skipString(st);
    else if (c === "(") {
      st.i++;
      scanExpr(st, ctx, root, vars, option, true);
    } else if (c === ")") {
      st.i++;
      if (nested) return;
    } else if (matchAt(GUID, st.s, st.i) !== undefined) st.i += 36;
    else if (c >= "0" && c <= "9") st.i += matchAt(NUMBER, st.s, st.i)?.length ?? 1;
    else if (c === "$" || c === "_" || /[A-Za-z]/.test(c)) scanPath(st, ctx, root, vars, option);
    else st.i++;
  }
}

function scanText(ctx: Ctx, entity: string, text: string, option: OptionName): void {
  scanExpr({ s: text, i: 0 }, ctx, entity, new Map([["$it", entity]]), option, false);
}

function selectRefs(ctx: Ctx, entity: string, value: string): void {
  for (const item of splitTop(value, ",")) emitPath(ctx, entity, nameSegments(item), "$select");
}

function expandRefs(ctx: Ctx, entity: string, value: string): void {
  for (const item of splitTop(value, ",")) {
    const [path, inner] = splitCall(item);
    const target = emitPath(ctx, entity, nameSegments(path), "$expand");
    if (target === undefined || inner.trim() === "") continue;
    for (const opt of splitTop(inner, ";")) {
      const eq = opt.indexOf("=");
      if (eq > 0) optionRefs(ctx, target, opt.slice(0, eq).trim(), opt.slice(eq + 1));
    }
  }
}

/** `aggregate(Prop with sum as total, $count as n)`: the property part of each item; aliases follow `as`. */
function aggregateRefs(ctx: Ctx, entity: string, args: string): void {
  for (const item of splitTop(args, ",")) {
    const cut = item.search(/\s(?:with|as)\s/);
    scanText(ctx, entity, cut < 0 ? item : item.slice(0, cut), "$apply");
  }
}

/** One `$apply` transformation; false for those that change the shape of the rows (later names are aliases). */
function transformRefs(ctx: Ctx, entity: string, transform: string): boolean {
  const [name, args] = splitCall(transform);
  if (name === "filter") scanText(ctx, entity, args, "$apply");
  else if (name === "aggregate") aggregateRefs(ctx, entity, args);
  else if (name === "groupby") {
    const [group = "", ...rest] = splitTop(args, ",");
    const props = group.trim().replace(/^\(/, "").replace(/\)$/, "");
    for (const p of splitTop(props, ",")) emitPath(ctx, entity, nameSegments(p), "$apply");
    for (const t of rest) transformRefs(ctx, entity, t);
  }
  return name !== "groupby" && name !== "aggregate";
}

/** True when the transformations regroup the rows, so the other options refer to the output (aliases) and are left alone. */
function applyRefs(ctx: Ctx, entity: string, value: string): boolean {
  for (const t of splitTop(value, "/")) if (!transformRefs(ctx, entity, t)) return true;
  return false;
}

function optionRefs(ctx: Ctx, entity: string, key: string, value: string): void {
  if (key === "$select") selectRefs(ctx, entity, value);
  else if (key === "$expand") expandRefs(ctx, entity, value);
  else if (key === "$filter" || key === "$orderby") scanText(ctx, entity, value, key);
}

/** All property and navigation names in `options` (`$select`, `$filter`, `$orderby`, `$expand`, `$apply`), each on the entity it is looked up on. */
export function odataNameRefs(entity: string, options: Record<string, string | undefined>, nav: NavResolver): NameRef[] {
  const ctx: Ctx = { nav, out: [] };
  const apply = options.$apply;
  const regrouped = apply !== undefined && applyRefs(ctx, entity, apply);
  for (const key in options) {
    const value = options[key];
    // `$orderby=n desc` after a groupby/aggregate orders by an alias, not by a property of the entity
    if (value !== undefined && !(regrouped && key !== "$expand")) optionRefs(ctx, entity, key, value);
  }
  return ctx.out;
}
