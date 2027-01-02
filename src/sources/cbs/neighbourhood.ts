/**
 * Kerncijfers wijken en buurten: one table per year (86358NED 2026, 86165NED 2025, 85984NED 2024, …), each with
 * that year's indeling. Newer tables start with population only; income, WOZ, housing and uitkeringen follow 1–2
 * years later, so a profile is filled from up to two older tables (matched by measure title) and every column
 * carries the table year it comes from.
 */
import { Effect } from "effect";
import { fromPure, inputError, isTooLarge, ToolInputError, UpstreamError } from "../../core/errors.ts";
import { MAX_VALUES } from "../../core/value-limit.ts";
import { latestTable } from "./catalog.ts";
import { SOURCE_ID } from "./http.ts";
import { getCodes, getMeta, type MetaError, type MetaServices } from "./meta.ts";
import { buildQuery, MAX_ROWS, planWithin, run } from "./query.ts";
import { geoSel } from "./regions.ts";
import { isGeo, matchCode, resolveMeasures } from "./select.ts";
import type { CatEntry, Dim, Measure, Meta, Result } from "./types.ts";
import { norm, splitList } from "../../lib/text.ts";
import { KWB } from "./tables.ts";
import { addNote, vastCode } from "./util.ts";

const YEAR_SUFFIX = /\d{4}$/;
const WIJK_BUURT = /^(WK|BU)/;

/** Profile measures (titles differ slightly between years). */
const WB_PROFILE =
  /^(aantal inwoners|mannen|vrouwen|0 tot 15 jaar|15 tot 25 jaar|25 tot 45 jaar|45 tot 65 jaar|65 jaar of ouder|65 jaar tot 80 jaar|80 jaar of ouder|nederland|europa \(exclusief nederland\)|buiten europa|huishoudens totaal|gemiddelde huishoudensgrootte|bevolkingsdichtheid|woningvoorraad|gemiddelde woz-waarde van woningen|koopwoningen|huurwoningen totaal|gemiddeld inkomen per inwoner|gemiddeld gestandaardiseerd inkomen van huishoudens|gem\. gestandaardiseerd inkomen|personen per soort uitkering; bijstand|huishoudens met kinderen|oppervlakte land|mate van stedelijkheid|gemeentenaam|soort regio)$/;
const BORN_GROUP = /geboren (in|buiten) nederland/i;

function wbProfile(meta: Meta): Measure[] {
  return meta.measures.filter((m) => WB_PROFILE.test(norm(m.title)) && !BORN_GROUP.test(m.group ?? ""));
}

function yearOfTable(t: CatEntry): string {
  return t.title.match(YEAR_SUFFIX)?.[0] ?? "";
}

function geoDim(meta: Meta): Dim {
  const g = meta.dims.find(isGeo);
  if (!g) throw new UpstreamError({ source: SOURCE_ID, status: 0, message: `${meta.id} has no geo dimension`, reason: "refused" });
  return g;
}

type Kwb<A> = Effect.Effect<A, MetaError, MetaServices>;
type KwbFn<A> = Effect.fn.Return<A, MetaError, MetaServices>;

/** Table of `back` years before `year`, or undefined. */
function olderTable(year: string, back: number): Kwb<CatEntry | undefined> {
  return Effect.orElseSucceed(latestTable(KWB, String(Number(year) - back)), () => undefined);
}

function isEmpty(r: Result): boolean {
  const keys = Object.keys(r.kolommen);
  for (const row of r.rijen) for (const k of keys) if (row[k] != null) return false;
  return true;
}

export interface NeighbourhoodInput {
  areas?: string | undefined;
  within?: string | undefined;
  level?: "gemeente" | "wijk" | "buurt" | undefined;
  measures?: string | undefined;
  rankBy?: string | undefined;
  top?: number | undefined;
  ascending?: boolean | undefined;
  year?: string | undefined;
  /** Result rows before refusing (default MAX_ROWS). */
  maxRows?: number | undefined;
}

export type NeighbourhoodResult = Result & { jaar: string; aangevuld?: string };

/** Profile of wijken/buurten by name or code, or a listing/ranking of the wijken/buurten of a gemeente. */
export const neighbourhood = Effect.fn("cbs.neighbourhood")(function* (input: NeighbourhoodInput): KwbFn<NeighbourhoodResult> {
  const t = yield* latestTable(KWB, input.year);
  const meta = yield* getMeta(t.id);
  const g = yield* fromPure(() => geoDim(meta));
  const sel = yield* areaSel(meta, g, input);
  const opts = yield* fromPure(() => rankOptions(input));
  const profile = !input.measures && !input.rankBy;
  const maxRows = input.maxRows ?? MAX_ROWS;
  if (input.measures && !input.rankBy && !input.year) return yield* askedMeasures({ t, sel, ms: input.measures, opts, maxRows }, meta);
  const kq: KwbQuery = { t, sel, ms: measureSpec(meta, input), opts, maxRows };
  const q = yield* buildQuery(t.id, { [g.id]: sel }, kq.ms, opts);
  const first = yield* run(q, yield* planWithin(q, maxRows));
  // rankings: if the newest table has no values yet, use the most recent table that has
  const { r, jaar, note } = !profile && isEmpty(first) && !input.year ? yield* olderWithValues(kq, first) : { r: first, jaar: yearOfTable(t), note: undefined };
  const out = withYear(r, jaar, note);
  if (profile && r.rijen.length && !input.year) addFilled(out, yield* fillFromOlder(out, g.id, jaar, missingProfile));
  return out;
});

function addFilled(out: NeighbourhoodResult, filled: readonly string[]): void {
  if (filled.length) out.aangevuld = `newest table lacks some measures; filled ${filled.join(", ")} — see kolommen[].jaar`;
}

/** The asked measures a table has; a name it doesn't know is left out. */
function knownMeasures(meta: Meta, parts: readonly string[]): Measure[] {
  return parts.flatMap((p) => {
    try {
      return resolveMeasures(meta, p);
    } catch (e) {
      if (e instanceof ToolInputError) return [];
      throw e;
    }
  });
}

/** Explicit `measures`: what the newest table lacks or has no values for comes from the older tables. */
const askedMeasures = Effect.fn("cbs.askedMeasures")(function* (kq: KwbQuery, meta: Meta): KwbFn<NeighbourhoodResult> {
  const parts = splitList(kq.ms);
  const here = knownMeasures(meta, parts);
  // nothing of it in the newest table: an older one gives the rows (or the newest one's error stands)
  if (!here.length) return yield* fromOlderOnly(kq, meta, parts);
  const g = yield* fromPure(() => geoDim(meta));
  const q = yield* buildQuery(kq.t.id, { [g.id]: kq.sel }, here.map((m) => m.id).join(","), kq.opts);
  const r = yield* run(q, yield* planWithin(q, kq.maxRows));
  const jaar = yearOfTable(kq.t);
  const out = withYear(r, jaar, undefined);
  const found = new Set<string>(parts.filter((p) => knownMeasures(meta, [p]).length));
  const wanted: Wanted = (pm, have) => {
    for (const p of parts) if (knownMeasures(pm, [p]).length) found.add(p);
    return knownMeasures(pm, parts).filter((m) => !have.has(norm(m.title)));
  };
  // every asked name answered with values: the older tables' metadata would cost requests for nothing
  const have = presentTitles(r);
  const complete = parts.every((p) => found.has(p)) && here.every((m) => have.has(norm(m.title)));
  if (r.rijen.length && !complete) addFilled(out, yield* fillFromOlder(out, g.id, jaar, wanted, () => parts.every((p) => found.has(p))));
  for (const p of parts) if (!found.has(p)) yield* fromPure(() => resolveMeasures(meta, p));
  return out;
});

/** No asked measure is in the newest table: the newest older table that has them all, or as many as it can. */
const fromOlderOnly = Effect.fn("cbs.fromOlderOnly")(function* (kq: KwbQuery, meta: Meta, parts: readonly string[]): KwbFn<NeighbourhoodResult> {
  const jaar = yearOfTable(kq.t);
  let empty: NeighbourhoodResult | undefined;
  for (let back = 1; back <= 2; back++) {
    const pt = yield* olderTable(jaar, back);
    if (!pt) break;
    const pm = yield* getMeta(pt.id);
    if (!parts.every((p) => knownMeasures(pm, [p]).length)) continue;
    const r = yield* olderResult(pt, kq);
    if (!r) continue;
    const out = withYear(r, yearOfTable(pt), `${kq.t.id} (${jaar}) lacks these measures; used ${pt.id}`);
    if (!isEmpty(r)) return out;
    empty ??= out;
  }
  if (empty) return empty;
  // no table has them: the newest one's error
  yield* fromPure(() => resolveMeasures(meta, kq.ms));
  return yield* inputError(`no measure matches "${kq.ms}" in ${kq.t.id}`, `List measures with cbs_codes (table ${kq.t.id}, dimension Measure).`);
});

/** The areas named (scoped to the `within` gemeente when given), or the wijken/buurten of `within` (or a `level`). */
const areaSel = Effect.fn("cbs.areaSel")(function* (meta: Meta, g: Dim, input: NeighbourhoodInput): KwbFn<string> {
  if (input.areas?.trim()) return input.within ? yield* areasWithin(meta, g, input.areas, input.within) : input.areas;
  const gs = yield* geoSel(meta, { level: input.level ?? (input.within ? "wijk" : undefined), within: input.within });
  if (!gs) return yield* inputError("name the areas, or give `within` (a gemeente) to list its wijken or buurten", 'E.g. {"areas": "Jordaan"} or {"within": "Utrecht", "level": "buurt"}.');
  return gs;
});

/** Names inside one gemeente: "Centrum" within Utrecht → the codes of that gemeente's wijken/buurten. */
function areasWithin(meta: Meta, g: Dim, areas: string, within: string): Kwb<string> {
  return Effect.flatMap(getCodes(meta, g.id), (cl) =>
    fromPure(() => {
      const gm = matchCode(
        g,
        cl.codes.filter((c) => c.id.startsWith("GM")),
        within,
      );
      const scoped = cl.codes.filter((c) => c.id.slice(2, 6) === gm.slice(2) && WIJK_BUURT.test(c.id));
      return splitList(areas)
        .map((x) => matchCode(g, scoped, x))
        .join(",");
    }),
  );
}

/** The ranking measure, the measures asked, or the profile measures of the table. */
function measureSpec(meta: Meta, input: NeighbourhoodInput): string {
  return input.rankBy ?? input.measures ?? wbProfile(meta).map((m) => m.id).join(",");
}

/** Every column labelled with the table year it comes from; `note` added to `let`. */
function withYear(r: Result, jaar: string, note: string | undefined): NeighbourhoodResult {
  for (const k in r.kolommen) (r.kolommen[k] as { jaar?: string }).jaar = jaar;
  const out: NeighbourhoodResult = { ...r, jaar };
  if (note) addNote(out, note);
  return out;
}

interface RankOptions {
  top: number | undefined;
  asc: boolean;
}

/** Server-side ranking on `rankBy` (top 10 unless given); `top` alone is refused. */
function rankOptions(input: NeighbourhoodInput): RankOptions {
  if (input.top && !input.rankBy) throw inputError("top needs rankBy (the measure to rank on)", 'E.g. {"rankBy": "Gemiddelde WOZ-waarde van woningen", "top": 10}.');
  return { top: input.rankBy ? (input.top ?? 10) : undefined, asc: !!input.ascending };
}

/** A query on the newest Kerncijfers table, repeated as is on older ones. */
interface KwbQuery {
  t: CatEntry;
  sel: string;
  ms: string;
  opts: RankOptions;
  maxRows: number;
}

/** The newest of up to two older tables with values for the query; `r` (the newest table's empty result) when none. */
const olderWithValues = Effect.fn("cbs.olderWithValues")(function* (kq: KwbQuery, r: Result): KwbFn<{ r: Result; jaar: string; note: string | undefined }> {
  const jaar = yearOfTable(kq.t);
  for (let back = 1; back <= 2; back++) {
    const pt = yield* olderTable(jaar, back);
    if (!pt) break;
    const r2 = yield* olderResult(pt, kq);
    if (r2 && !isEmpty(r2)) return { r: r2, jaar: yearOfTable(pt), note: `${kq.t.id} (${jaar}) has no values for this yet; used ${pt.id}` };
  }
  return { r, jaar, note: undefined };
});

/**
 * A failure that leaves an older table out: the source did not answer it. A refusal of the size of the question, and
 * our own busy answer, say nothing about the table and reach the caller.
 */
function notAnswered(e: MetaError): boolean {
  if (e instanceof ToolInputError) return false;
  return !(e instanceof UpstreamError && (e.reason === "overloaded" || isTooLarge(e)));
}

/** The query on an older table; undefined when the source does not answer it (building it may still fail the call). */
const olderResult = Effect.fn("cbs.olderResult")(function* (pt: CatEntry, kq: KwbQuery): KwbFn<Result | undefined> {
  const pm = yield* getMeta(pt.id);
  const g = yield* fromPure(() => geoDim(pm));
  const q = yield* buildQuery(pt.id, { [g.id]: kq.sel }, kq.ms, { ...kq.opts, loaded: { meta: pm, cls: {} } });
  const planned = yield* planWithin(q, kq.maxRows);
  return yield* run(q, planned).pipe(Effect.catchIf(notAnswered, () => Effect.succeed(undefined)));
});

/**
 * Fill the `wanted` measures that are absent or all-null from up to two older tables, matched by title. Rows are
 * matched by area code (codes the older indeling doesn't know stay null). Mutates `r`.
 */
const fillFromOlder = Effect.fn("cbs.fillFromOlder")(function* (r: Result, geoId: string, jaar: string, wanted: Wanted, settled: () => boolean = () => true): KwbFn<string[]> {
  const filled: string[] = [];
  const fixed = vastCode(r, geoId);
  for (let back = 1; back <= 2; back++) {
    const have = presentTitles(r);
    const prevT = yield* olderTable(jaar, back);
    if (!prevT) break;
    const pm = yield* getMeta(prevT.id);
    const missing = wanted(pm, have);
    // nothing to add here, but an asked name may only be in the table before
    if (!missing.length && settled()) break;
    if (!missing.length) continue;
    const done = yield* fillFrom(r, { table: prevT, meta: pm, missing, geoId, fixed });
    if (done) filled.push(done);
  }
  return filled;
});

/** Which measures of an older table to take, given the titles that already have values. */
type Wanted = (pm: Meta, have: ReadonlySet<string>) => Measure[];

/** Normalized titles of the columns that have a value in some row. */
function presentTitles(r: Result): Set<string> {
  const have = new Set<string>();
  // columns × rows: the profile has ~30 measures (a small constant)
  for (const k in r.kolommen) if (r.rijen.some((x) => x[k] != null)) have.add(norm((r.kolommen[k] as { titel: string }).titel));
  return have;
}

/** Profile measures of an older table not yet present (numbers only; "65 jaar of ouder" when 65–80 is there counts as present). */
function missingProfile(pm: Meta, have: ReadonlySet<string>): Measure[] {
  return wbProfile(pm).filter(
    (m) => !have.has(norm(m.title)) && m.type !== "String" && !(norm(m.title) === "65 jaar of ouder" && have.has("65 jaar tot 80 jaar")),
  );
}

const OLDER_NOT_READ = `older tables not read: the answer would pass ${MAX_VALUES} values`;

/** One older table to fill `missing` from. */
interface OlderFill {
  table: CatEntry;
  meta: Meta;
  missing: Measure[];
  /** Geo dimension of the result being filled, and its code when fixed (not a column). */
  geoId: string;
  fixed: string | undefined;
}

/** Fetch the missing measures for the areas the older table knows and merge them in; a summary, or undefined when it knows none. */
const fillFrom = Effect.fn("cbs.fillFrom")(function* (r: Result, o: OlderFill): KwbFn<string | undefined> {
  const gid = (yield* fromPure(() => geoDim(o.meta))).id;
  const pcl = yield* getCodes(o.meta, gid);
  const prevCodes = new Set(pcl.codes.map((c) => c.id));
  const known: string[] = [];
  for (const x of r.rijen) {
    const c = String(x[o.geoId] ?? o.fixed);
    if (prevCodes.has(c)) known.push(c); // indeling changes between years
  }
  if (!known.length) return undefined;
  // these values join the ones already in the answer, under the same limit
  if (r.rijen.length * Object.keys(r.kolommen).length + known.length * o.missing.length > MAX_VALUES) {
    if (!r.let?.includes(OLDER_NOT_READ)) addNote(r, OLDER_NOT_READ);
    return undefined;
  }
  const r2 = yield* run(yield* buildQuery(o.table.id, { [gid]: known.join(",") }, o.missing.map((m) => m.id).join(","), { loaded: { meta: o.meta, cls: { [gid]: pcl } } }));
  const prevJaar = yearOfTable(o.table);
  mergeColumns(r, r2, { geoId: o.geoId, fixed: o.fixed, gid, first: known[0] }, prevJaar);
  return `${o.missing.length} from ${o.table.id} (${prevJaar})`;
});

/**
 * Copy `r2`'s columns into `r` by area code (only where `r` has no value), each labelled with `jaar`; every row gets
 * every column. `first`: the code of `r2`'s rows when its geo dimension is fixed (one area).
 */
export function mergeColumns(r: Result, r2: Result, keys: { geoId: string; fixed: string | undefined; gid: string; first: string | undefined }, jaar: string): void {
  const byCode = new Map<string, Result["rijen"][number]>();
  for (const x of r2.rijen) byCode.set(String(x[keys.gid] ?? keys.first), x);
  const newKeys = Object.keys(r2.kolommen);
  for (const row of r.rijen) {
    const src = byCode.get(String(row[keys.geoId] ?? keys.fixed));
    for (const k of newKeys) if (row[k] == null) row[k] = src?.[k] ?? null; // every row gets every column
  }
  for (const k of newKeys) r.kolommen[k] = { ...(r2.kolommen[k] as Result["kolommen"][string]), jaar };
}
