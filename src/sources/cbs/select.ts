/**
 * User input → server-side selections, resolved locally against cached code lists: codes, titles, prefixes,
 * geo levels, hierarchy groups, period expressions; defaults for unspecified dimensions; measures.
 */
import { inputError } from "../../core/errors.ts";
import { pushTo } from "../../lib/multimap.ts";
import { LEVEL_PREFIX } from "./tables.ts";
import type { Code, CodeList, Dim, Group, Measure, Meta, Sel } from "./types.ts";
import { base, inOtherProvince, nameKey, norm, slug, splitList } from "../../lib/text.ts";

/** Level name (singular from LEVEL_PREFIX, plural and other region types as aliases) → code prefix. */
const LEVEL: ReadonlyMap<string, string> = new Map(Object.entries({
  ...LEVEL_PREFIX,
  nederland: "NL",
  land: "NL",
  landsdelen: "LD",
  provincies: "PV",
  gemeenten: "GM",
  wijken: "WK",
  buurten: "BU",
  woonplaatsen: "WP",
  landbouwgebied: "LG",
  ggd: "GG",
  veiligheidsregio: "VR",
  arbeidsmarktregio: "AM",
  "politie-eenheid": "RE",
  jeugdzorgregio: "JZ",
  "regio-indeling": "",
}));
/** Geo level preference when a name matches several codes: "Utrecht" → the gemeente, not the provincie. */
const GEO_PREF = ["GM", "PV", "NL", "LD", "WP", "CR", "WK", "BU"];
const ALL = /^(\*|alle|all)$/i;
const PREFIX = /^[A-Z]{2}\d*\*$/;
const LATEST = /^(laatste|latest|last)(?::(\d+))?([jmkq])?$/i;
const PERIOD_KIND: Readonly<Record<string, string>> = { j: "JJ", m: "MM", k: "KW", q: "KW" };
const YEAR_CODE = /JJ00$/;
const BARE_YEAR = /^\d{4}$/;
const QUOTED = /^["']|["']$/g;
const TOTAL_TITLE = /^(totaal|total)\b/i;
const BOTH_TITLE = /^(mannen en vrouwen|men and women|alle |all )/i;
const NL_CODE = /^NL0[01]$/;
const T_CODE = /^T\d{6}$/;

/** Geo level name → code prefix (`gemeenten` → `GM`); undefined when not a level. */
export function levelPrefix(s: string): string | undefined {
  return LEVEL.get(norm(s));
}

export function isGeo(d: Dim): boolean {
  return d.kind.startsWith("Geo");
}

/** Time dimension; some tables (83502NED) type Perioden as a plain Dimension. */
export function isTime(d: Dim): boolean {
  return d.kind === "TimeDimension" || d.id === "Perioden";
}

const FREQ_NAME: Readonly<Record<string, string>> = { JJ: "years", MM: "months", KW: "quarters" };

/** "years 1995JJ00 … 2025JJ00, months 2024MM01 … 2025MM10": first and last code per frequency, in table order. */
function available(ids: readonly string[]): string {
  const span = new Map<string, [string, string]>();
  for (const k of ids) {
    const f = FREQ_NAME[k.slice(4, 6)] ?? "other";
    const s = span.get(f);
    if (s) s[1] = k;
    else span.set(f, [k, k]);
  }
  if (!span.size) return "none";
  const parts: string[] = [];
  for (const [f, [a, b]] of span) parts.push(a === b ? `${f} ${a}` : `${f} ${a} … ${b}`);
  return parts.join(", ");
}

/** A time dimension's codes in table order, indexed once per period expression. */
interface PeriodIndex {
  ids: readonly string[];
  known: ReadonlySet<string>;
  /** The JJ00 (year) codes. */
  years: readonly string[];
}

/** Expand period expressions against a time dimension's codes (in table order). */
export function resolvePeriods(codes: Code[], expr: string): string[] {
  const ids = codes.map((c) => c.id);
  const ix: PeriodIndex = { ids, known: new Set(ids), years: ids.filter((k) => YEAR_CODE.test(k)) };
  const out = new Set<string>();
  for (const raw of expr.split(",")) {
    const part = raw.trim();
    if (part) for (const k of periodPart(ix, part)) out.add(k);
  }
  return [...out];
}

const PART_YEAR = /^(\d{4})(MM|KW)(\d\d)$/;

/** "laatste" means the last whole year where a table has years: what months or quarters after it exist, if any. */
export function newerThanLatest(codes: readonly Code[]): string | undefined {
  const year = codes.filter((c) => YEAR_CODE.test(c.id)).at(-1)?.id.slice(0, 4);
  if (!year) return undefined;
  const m = codes.map((c) => c.id.match(PART_YEAR)).filter((x) => x !== null && (x[1] as string) > year).at(-1);
  if (!m) return undefined;
  const [, y, kind, n] = m as unknown as [string, string, string, string];
  return kind === "MM" ? `newer: ${y}-${n} (laatste:1m)` : `newer: ${y}Q${Number(n)} (laatste:1k)`;
}

/** One item of a period expression → codes: `laatste[:N[jmkq]]`, a range `a..b`, one period, or a code prefix. */
function periodPart(ix: PeriodIndex, part: string): readonly string[] {
  const m = part.match(LATEST);
  if (m) return latestPeriods(ix, part, m);
  if (part.includes("..")) return rangePeriods(ix, part);
  const c = toPeriodCode(ix.known, ix.ids, part, false);
  if (c) return [knownPeriod(ix, part, c)];
  return prefixPeriods(ix, part);
}

/** laatste:5 = last 5 years (or last codes if the table has no years); laatste:12m months, laatste:4k quarters. */
function latestPeriods(ix: PeriodIndex, part: string, m: RegExpMatchArray): readonly string[] {
  const n = Number(m[2] ?? 1);
  if (n < 1) throw inputError(`period ${part}: N must be at least 1`, "Use laatste (the newest period) or laatste:5 (the last 5).");
  const kind = PERIOD_KIND[(m[3] ?? "").toLowerCase()];
  const pick = kind ? ix.ids.filter((k) => k.slice(4, 6) === kind) : ix.years.length ? ix.years : ix.ids;
  return pick.slice(-n);
}

/** `a..b` (either end may be open): the codes between the endpoints, of the endpoints' frequency. */
function rangePeriods(ix: PeriodIndex, part: string): string[] {
  const [sa = "", sb = ""] = part.split("..").map((s) => s.trim());
  const ia = rangeEnd(ix, sa, false);
  const ib = rangeEnd(ix, sb, true);
  if (ia > ib) throw inputError(`period range ${part}: no periods in the table between these endpoints`, `Available periods: ${available(ix.ids)}.`);
  // the frequency of the endpoints: a year range in a table with years and months gives years only
  const kind = ((sa ? ix.ids[ia] : sb ? ix.ids[ib] : undefined) ?? "").slice(4, 6);
  const out: string[] = [];
  for (const k of ix.ids.slice(ia, ib + 1)) if (!kind || k.slice(4, 6) === kind) out.push(k);
  return out;
}

/** A month/quarter spelled out (2024-03, 2024Q1) that the table lacks: an empty result would look like "no data". */
function knownPeriod(ix: PeriodIndex, part: string, code: string): string {
  if (!ix.known.has(code)) throw inputError(`period ${part} (${code}) not in table`, `Available periods: ${available(ix.ids)}.`);
  return code;
}

/** Every code starting with `part`, e.g. 2025 in a monthly-only table. */
function prefixPeriods(ix: PeriodIndex, part: string): string[] {
  const out = ix.ids.filter((k) => k.startsWith(part));
  if (!out.length) throw inputError(`period ${part} not in table`, `Available periods: ${available(ix.ids)}.`);
  return out;
}

/**
 * Index of a range endpoint in the (chronologically sorted) codes. Empty = open end. A bare year without a JJ00 code
 * spans that year's codes (first for the start, last for the end); an endpoint outside the table is clamped, so
 * `2015..2030` gives what the table has and `1990..1995` before the first period gives an empty range.
 */
function rangeEnd(ix: PeriodIndex, s: string, isEnd: boolean): number {
  if (!s) return isEnd ? ix.ids.length - 1 : 0;
  const year = BARE_YEAR.test(s) && !ix.known.has(`${s}JJ00`) ? s : undefined;
  const code = year ? undefined : toPeriodCode(ix.known, ix.ids, s, true);
  const i = code ? ix.ids.indexOf(code) : -1;
  if (i >= 0) return i;
  const key = code ?? (year as string);
  return isEnd ? lastAtOrBefore(ix.ids, key, year) : firstAtOrAfter(ix.ids, key);
}

/** Index of the last code at or before the end `key` (a bare year: every code of that year); -1 when none. */
function lastAtOrBefore(ids: readonly string[], key: string, year: string | undefined): number {
  let j = -1;
  for (let k = 0; k < ids.length; k++) if ((ids[k] as string) <= key || (year && (ids[k] as string).startsWith(year))) j = k;
  return j;
}

/** Index of the first code at or after the start `key`; ids.length when none. */
function firstAtOrAfter(ids: readonly string[], key: string): number {
  for (let k = 0; k < ids.length; k++) if ((ids[k] as string) >= key) return k;
  return ids.length;
}

/** 2024 → 2024JJ00, 2024-03 → 2024MM03, 2024Q1/2024-K1 → 2024KW01; codes pass through. `loose` for range endpoints. */
export function toPeriodCode(known: ReadonlySet<string>, ids: readonly string[], s: string, loose: boolean): string | undefined {
  if (!s) return undefined;
  const up = s.toUpperCase();
  if (known.has(up)) return up;
  let m = up.match(/^(\d{4})$/);
  if (m) {
    const year = m[1] as string;
    const c = `${year}JJ00`;
    if (known.has(c)) return c;
    if (loose) return ids.find((k) => k.startsWith(year)); // once per range endpoint
    return undefined;
  }
  m = up.match(/^(\d{4})-?M?(\d{1,2})$/);
  if (m) return `${m[1]}MM${(m[2] as string).padStart(2, "0")}`;
  m = up.match(/^(\d{4})-?(?:Q|K|KW)(\d)$/);
  if (m) return `${m[1]}KW0${m[2]}`;
  return loose ? up : undefined;
}

/**
 * Resolve user input for one dimension into a server-side selection.
 * Accepts, comma-separated: codes, titles (unique fragment), `*`/`alle`, `GM*` prefixes, geo levels (`gemeenten`,
 * `buurten`), `@group` (title or id: `@Utrecht (PV)`, `@GMPV26`), and for time dimensions `2024`, `2020..2024`,
 * `laatste:5`, `2024-03`, `2024Q1`.
 */
export function resolveSel(dim: Dim, cl: CodeList, input: string): Sel {
  const raw = input.trim();
  if (ALL.test(raw)) return { wide: true };
  if (isTime(dim)) return { codes: resolvePeriods(cl.codes, raw) };
  let wide = false;
  const codes = new Set<string>();
  const prefix: string[] = [];
  const index = codeIndex(cl.codes);
  for (const part of splitList(raw)) {
    const up = part.toUpperCase();
    if (PREFIX.test(up)) {
      prefix.push(up.slice(0, -1));
      continue;
    }
    const lvl = isGeo(dim) ? levelPrefix(part) : undefined;
    if (lvl) {
      prefix.push(lvl);
      continue;
    }
    if (part.startsWith("@")) {
      for (const c of groupCodes(cl, part.slice(1))) codes.add(c);
      wide = true;
      continue;
    }
    codes.add(matchIndexed(dim, index, part));
  }
  const sel: Sel = { codes: codes.size ? [...codes] : undefined, prefix: prefix.length ? prefix : undefined };
  if (wide || prefix.length) sel.wide = true;
  return sel;
}

/** Codes in a hierarchy group and all its descendant groups. */
export function groupCodes(cl: CodeList, q: string): string[] {
  const g = findGroup(cl.groups, q);
  // descendants: children per parent, then one walk
  const ids = descendants(childGroups(cl.groups), g.id);
  const out: string[] = [];
  for (const c of cl.codes) if (c.group && ids.has(c.group)) out.push(c.id);
  if (!out.length) throw inputError(`group ${g.id} (${g.title}) has no codes`);
  return out;
}

/** Of titles with one `nameKey`: those as typed (`n`, normalised) when there are any. */
function asTyped<T extends { title: string }>(alike: readonly T[], n: string): readonly T[] {
  const typed = alike.filter((x) => norm(x.title) === n);
  return typed.length ? typed : alike;
}

/** A group by id or exact title, else the first whose title contains `q`; an exact title of several groups throws. */
function findGroup(groups: readonly Group[], q: string): Group {
  const name = q.replace(QUOTED, "");
  const n = norm(name);
  const key = nameKey(name);
  const byId = new Map<string, Group>();
  for (const g of groups) byId.set(g.id.toLowerCase(), g);
  const byTitle = asTyped(groups.filter((x) => nameKey(x.title) === key), n);
  // the same title can label several groups ("Utrecht (PV)" under COROP per provincie and gemeenten per provincie)
  if (!byId.has(n) && byTitle.length > 1) {
    const options = byTitle.map((x) => `@${x.id} (in ${(x.parent && byId.get(x.parent.toLowerCase())?.title) ?? "top"})`);
    throw inputError(`group "${q}" is ambiguous`, `Use the group id: ${options.join(", ")}.`);
  }
  const g = byId.get(n) ?? byTitle[0] ?? groups.find((x) => norm(x.title).includes(n));
  if (!g) {
    const some = groups.slice(0, 30).map((x) => `${x.id}=${x.title}`);
    throw inputError(`no group "${q}"`, some.length ? `Groups: ${some.join(", ")}.` : "This dimension has no groups; list codes with cbs_codes.");
  }
  return g;
}

/** Child group ids per parent group id. */
export function childGroups(groups: readonly Group[]): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const x of groups) if (x.parent) pushTo(children, x.parent, x.id);
  return children;
}

/** `root` and every group below it, in one walk (an id is visited once, so a cycle in the hierarchy ends). */
export function descendants(children: ReadonlyMap<string, readonly string[]>, root: string): Set<string> {
  const ids = new Set([root]);
  const stack = [root];
  while (stack.length) {
    const id = stack.pop() as string;
    for (const c of children.get(id) ?? [])
      if (!ids.has(c)) {
        ids.add(c);
        stack.push(c);
      }
  }
  return ids;
}

function geoRank(c: Code): number {
  const i = GEO_PREF.indexOf(c.id.slice(0, 2));
  return i < 0 ? 99 : i;
}

/** Lookup tables over one code list; build once per selection. `byTitle` is built on the first id miss. */
interface CodeIndex {
  codes: readonly Code[];
  /** Upper-case id → id, the first code in list order wins. */
  byId: Map<string, string>;
  /** `nameKey` of the title → codes in list order; built lazily by `titleIndex`. */
  byTitle?: Map<string, readonly Code[]>;
}

/** Index the ids now; titles are normalized only when a query is not an id. */
function codeIndex(codes: readonly Code[]): CodeIndex {
  const byId = new Map<string, string>();
  for (const c of codes) {
    const up = c.id.toUpperCase();
    if (!byId.has(up)) byId.set(up, c.id);
  }
  return { codes, byId };
}

function titleIndex(ix: CodeIndex): Map<string, readonly Code[]> {
  if (!ix.byTitle) {
    const byTitle = new Map<string, Code[]>(); // built mutable, shared read-only
    for (const c of ix.codes) pushTo(byTitle, nameKey(c.title), c);
    ix.byTitle = byTitle;
  }
  return ix.byTitle;
}

/** One code for a code or name; ambiguous names throw a ToolInputError listing the candidates. */
export function matchCode(dim: Dim, codes: readonly Code[], q: string): string {
  return matchIndexed(dim, codeIndex(codes), q);
}

/** `matchCode` over a prebuilt index. */
function matchIndexed(dim: Dim, ix: CodeIndex, q: string): string {
  const hit = ix.byId.get(q.toUpperCase().trim());
  if (hit !== undefined) return hit;
  const codes = ix.codes;
  const n = norm(q);
  const exact = asTyped(titleIndex(ix).get(nameKey(q)) ?? [], n);
  if (exact.length === 1 && !exact[0]?.opgeheven) return (exact[0] as Code).id;
  const cands = preferCurrent(nameCandidates(codes, q, n, exact));
  if (cands.length === 1) return (cands[0] as Code).id;
  if (cands.length > 1) return pickCandidate(dim, cands, q, n);
  throw inputError(`"${q}" not found in ${dim.id}`, `Search the code list with cbs_codes (dimension ${dim.id}, search "${q.split(" ")[0]}").`);
}

/** Codes whose title is `q`; when none (or only abolished ones), base names; when still none, title fragments. */
function nameCandidates(codes: readonly Code[], q: string, n: string, exact: readonly Code[]): readonly Code[] {
  let cands = exact;
  // "Zeeland" is an abolished gemeente (GM0877) and "Zeeland (PV)": look at the base names too. Not for a name with its
  // suffix: "Hengelo (Gld.)", abolished, is not "Hengelo (O.)"
  if (!cands.length || (!n.endsWith(")") && cands.every((c) => c.opgeheven))) {
    const bq = base(q);
    const more = codes.filter((c) => base(c.title) === bq && !inOtherProvince(q, c.title));
    if (more.length) cands = more;
  }
  if (!cands.length) cands = codes.filter((c) => norm(c.title).includes(n));
  return cands;
}

/** A current region wins over abolished ones with the same name; an abolished one alone still matches (history). */
export function preferCurrent(cands: readonly Code[]): readonly Code[] {
  if (cands.length <= 1) return cands;
  const current = cands.filter((c) => !c.opgeheven);
  return current.length ? current : cands;
}

/**
 * Several candidates for one name: in a geo dimension the best level wins ("Utrecht" → gemeente over provincie,
 * the shortest title among that level); elsewhere a shortest title that starts with the name and is unique in
 * length. Otherwise a ToolInputError listing the candidates.
 */
function pickCandidate(dim: Dim, cands: readonly Code[], q: string, n: string): string {
  const geo = isGeo(dim);
  if (geo) {
    const best = [...cands].sort((a, b) => geoRank(a) - geoRank(b) || a.title.length - b.title.length);
    if (geoRank(best[0] as Code) < geoRank(best[1] as Code)) return (best[0] as Code).id;
  }
  const shortest = [...cands].sort((a, b) => a.title.length - b.title.length);
  const [s0, s1] = shortest as [Code, Code];
  if (!geo && norm(s0.title).startsWith(n) && s0.title.length < s1.title.length) return s0.id;
  const options = cands.slice(0, 12).map((c) => `${c.id}=${c.title}`);
  throw inputError(`"${q}" is ambiguous in ${dim.id}`, `Candidates: ${options.join("; ")}${cands.length > 12 ? "; …" : ""}. Pass a code instead.`);
}

/** Default selection for an unspecified dimension: its total code, latest period, or NL. */
export function defaultCode(meta: Pick<Meta, "defaults">, dim: Dim, cl: CodeList): string | undefined {
  if (isTime(dim)) return resolvePeriods(cl.codes, "laatste")[0];
  const d = meta.defaults?.[dim.id];
  if (d?.length === 1) return d[0];
  if (cl.codes.length === 1) return cl.codes[0]?.id;
  const tot = cl.codes.find((c) => TOTAL_TITLE.test(c.title) || BOTH_TITLE.test(c.title));
  if (tot) return tot.id;
  if (isGeo(dim)) return cl.codes.find((c) => NL_CODE.test(c.id))?.id;
  return cl.codes.find((c) => T_CODE.test(c.id) && !c.group)?.id;
}

/** Measures by id, column key, or title fragment; `*` or nothing = all. */
export function resolveMeasures(meta: Meta, input?: string): Measure[] {
  if (!input || ALL.test(input.trim())) return meta.measures;
  const ix = indexMeasures(meta.measures);
  const out = new Map<string, Measure>();
  for (const part of splitList(input)) for (const m of measuresFor(ix, part, meta.id)) out.set(m.id, m);
  return [...out.values()];
}

interface MeasureIndex {
  /** Lower-case id and column key → measure. */
  byKey: Map<string, Measure>;
  /** Normalized title → measure. */
  byTitle: Map<string, Measure>;
  /** Normalized "group title" per measure, for fragment matches. */
  haystack: { m: Measure; text: string }[];
}

/** Index once: id/key/title → measure. */
function indexMeasures(measures: readonly Measure[]): MeasureIndex {
  const ix: MeasureIndex = { byKey: new Map(), byTitle: new Map(), haystack: [] };
  for (const m of measures) {
    // first measure in table order wins, as with a linear find
    const id = m.id.toLowerCase();
    const title = norm(m.title);
    if (!ix.byKey.has(id)) ix.byKey.set(id, m);
    if (!ix.byKey.has(m.key)) ix.byKey.set(m.key, m);
    if (!ix.byTitle.has(title)) ix.byTitle.set(title, m);
    ix.haystack.push({ m, text: norm(`${m.group ?? ""} ${m.title}`) });
  }
  return ix;
}

/** One list item: the measure with that id, key or title, else every measure whose group+title or key contains it. */
function measuresFor(ix: MeasureIndex, part: string, tableId: string): Measure[] {
  const n = norm(part);
  const hit = ix.byKey.get(n) ?? ix.byTitle.get(n);
  if (hit) return [hit];
  const s = slug(part);
  const out: Measure[] = [];
  for (const { m, text } of ix.haystack) if (text.includes(n) || (s && m.key.includes(s))) out.push(m);
  if (!out.length) throw inputError(`no measure matches "${part}" in ${tableId}`, `List measures with cbs_codes (table ${tableId}, dimension Measure).`);
  return out;
}

/** v3 keys are right-padded to the dimension's fixed width. */
export function pad(code: string, width?: number): string {
  return width ? code.padEnd(width) : code;
}
