/**
 * Datasets (which table answers which question at which geo level), region names/codes → Geo, wijk/buurt search,
 * code → title lookups, and the gemeente → provincie / eenheid / landsdeel / veiligheidsregio hierarchy (CBS
 * "Gebieden in Nederland", through the cbs source).
 */
import { Effect } from "effect";
import { fromPure, inputError, ToolInputError } from "../../core/errors.ts";
import { gebieden as cbsGebieden, type Gebied } from "../cbs/lib.ts";
import { META_TTL, rows, type Pol, type PolFn } from "./client.ts";
import { dim, geoKey, tableStamp } from "./meta.ts";
import { pushTo } from "../../lib/multimap.ts";
import { and, lit, or } from "../../lib/odata.ts";
import { base, called, inOtherProvince, nameKey, norm, splitList } from "../../lib/text.ts";
import { pad } from "./text.ts";

export type DatasetName = "misdrijven" | "overlast" | "opheldering" | "reactietijd";
export const DATASET_NAMES = ["misdrijven", "overlast", "opheldering", "reactietijd"] as const;

export interface Dataset {
  /** Gemeente/provincie/eenheid/landsdeel/NL table. */
  regio: string;
  /** Woonplaats table. */
  plaats?: string;
  /** Wijk/buurt per month. */
  wijkMaand?: string;
  /** Wijk/buurt per year. */
  wijkJaar?: string;
  /** Category code of the total. */
  totaal?: string;
}

/** Which table answers which question. The geo level decides the table. */
export const DATASETS: Readonly<Record<DatasetName, Dataset>> = {
  misdrijven: { regio: "47013NED", plaats: "47015NED", wijkMaand: "47022NED", wijkJaar: "47018NED", totaal: "0.0.0" },
  overlast: { regio: "47021NED", wijkMaand: "47024NED", wijkJaar: "47024NED", totaal: "0.0.0" },
  opheldering: { regio: "47025NED", totaal: "0.0.0" }, // RE + NL only, ophelderingen per year
  reactietijd: { regio: "47008NED" }, // Prio 1 response times per gemeente (indeling of that year)
};

export const LEVELS = ["nederland", "landsdeel", "provincie", "gemeente", "eenheid", "woonplaats", "wijk", "buurt"] as const;
export type Level = (typeof LEVELS)[number];
// Not shared with cbs/tables.ts LEVEL_PREFIX: that one has corop but lacks nederland and eenheid.
const LEVEL_PREFIX: Readonly<Record<Level, string>> = {
  nederland: "NL",
  landsdeel: "LD",
  provincie: "PV",
  gemeente: "GM",
  eenheid: "RE",
  woonplaats: "WP",
  wijk: "WK",
  buurt: "BU",
};
const PREFIX_LEVEL = new Map<string, Level>();
for (const k of LEVELS) PREFIX_LEVEL.set(LEVEL_PREFIX[k], k);

export function levelPrefix(l?: Level): string | undefined {
  return l ? LEVEL_PREFIX[l] : undefined;
}

export function levelName(prefix: string): string {
  return PREFIX_LEVEL.get(prefix) ?? prefix;
}

/** kind = NL | LD | PV | GM | RE | WP | WK | BU */
export interface Geo {
  code: string;
  naam: string;
  kind: string;
}

/** Region codes have digits: a bare prefix + letters is a name (RENKUM, REUSEL, REEK are gemeenten, not RE codes). */
const REGIO_CODE = /^(NL\d{2}|LD\d{2}|PV\d{2}|GM\d{4}|RE\d{2}|WP\d{4})$/;
const WB_CODE = /^(WK|BU)\d{4}[0-9A-Z]{0,4}$/;
/** Name match preference when a name fits several levels: "Utrecht" → the gemeente. */
const PREF = ["GM", "PV", "RE", "LD", "NL", "WP"];
const GM_SUFFIX = / \(GM\d{4}\)$/;
/** "Centrum (Alkmaar)": a wijk/buurt name with its gemeente. */
const QUALIFIED = /^(.+?)\s*\(([^()]+)\)$/;
const GM_CODE = /^GM\d{4}$/i;
const NON_WORD = /[^a-z0-9]/;
const GEMEENTE_SUFFIX = / \(gemeente\)$/;

function prefRank(kind: string): number {
  const i = PREF.indexOf(kind);
  return i < 0 ? 99 : i;
}

export function isWijkBuurt(kind: string): boolean {
  return kind === "WK" || kind === "BU";
}

/** Strip the " (GM0363)" suffix wijk/buurt search adds to names. */
export function plainName(naam: string): string {
  return naam.replace(GM_SUFFIX, "");
}

/** Table for a geo kind; WK/BU switch between the monthly and the yearly table. */
export function tableFor(ds: DatasetName, kind: string, yearly: boolean): string {
  const D = DATASETS[ds];
  if (isWijkBuurt(kind)) {
    const t = yearly ? D.wijkJaar : D.wijkMaand;
    if (!t) throw inputError(`dataset ${ds} has no wijk/buurt table`, "Wijk/buurt data exists for misdrijven and overlast only.");
    return t;
  }
  if (kind === "WP") {
    if (!D.plaats) throw inputError(`dataset ${ds} has no woonplaats table`, "Woonplaats data exists for misdrijven only; use the gemeente.");
    return D.plaats;
  }
  return D.regio;
}

function options(gs: readonly Geo[], n = 10): string {
  return gs
    .slice(0, n)
    .map((g) => `${g.naam} (${g.code})`)
    .join(", ");
}

/** Code → title for any table; WijkenEnBuurten is a GeoDetail (no full list), so it is looked up by key, 40 per call, in parallel. */
export const geoTitles = Effect.fn("politie.geoTitles")(function* (t: string, codes: readonly string[]): PolFn<Map<string, string>> {
  const gk = yield* geoKey(t);
  const m = new Map<string, string>();
  if (gk !== "WijkenEnBuurten") {
    for (const x of yield* dim(t, gk)) m.set(x.Key, x.Title);
    return m;
  }
  // sorted: the same codes in another order are the same batches (and cache entries)
  const uniq = [...new Set(codes)].sort();
  const chunks: string[][] = [];
  for (let i = 0; i < uniq.length; i += 40) chunks.push(uniq.slice(i, i + 40));
  const stamp = yield* tableStamp(t);
  const parts = yield* Effect.forEach(
    chunks,
    (chunk) =>
      rows<{ Key: string; Title: string }>(t, "WijkenEnBuurten", { $filter: or(chunk.map((c) => `Key eq ${lit(pad(gk, c))}`)), $select: "Key,Title" }, { ttl: META_TTL, stamp }),
    { concurrency: 4 },
  );
  for (const part of parts) for (const x of part) m.set(x.Key.trim(), x.Title.trim());
  return m;
});

/**
 * How a wijk/buurt title matches a search: the whole title, the title without its bracketed suffix ("Rijswijk" for
 * "Rijswijk (NB)"), a whole word in it, or only a fragment.
 */
export type MatchTier = "exact" | "base" | "word" | "substring";

function tierOf(title: string, nq: string): MatchTier {
  const n = norm(title);
  if (n === nq) return "exact";
  if (base(title) === nq) return "base";
  // a whole word: "Centrum" in "Centrum-Oost" or "Oud Centrum", not "Centrumeiland"
  for (let i = n.indexOf(nq); i >= 0; i = n.indexOf(nq, i + 1)) {
    const before = i === 0 || NON_WORD.test(n[i - 1] as string);
    const after = i + nq.length === n.length || NON_WORD.test(n[i + nq.length] as string);
    if (before && after) return "word";
  }
  return "substring";
}

export interface WijkBuurtHits {
  /** The best tier that has hits. */
  tier: MatchTier;
  /** Hits of that tier. */
  geos: Geo[];
  /** Every hit (any tier). */
  all: Geo[];
  /** Gemeente code per hit (GM0363). */
  gm: Map<string, string>;
}

const TIERS: readonly MatchTier[] = ["exact", "base", "word", "substring"];

function whatOf(kind: string | undefined): string {
  return kind === "WK" ? "wijk" : kind === "BU" ? "buurt" : "wijk/buurt";
}

/** Wijk/buurt by name, optionally within a gemeente (code); undefined when no title contains the name. */
function findWijkBuurt(q: string, kind: string | undefined, ds: DatasetName, gm: string | undefined): Pol<WijkBuurtHits | undefined> {
  const t = DATASETS[ds].wijkMaand ?? (DATASETS.misdrijven.wijkMaand as string);
  const nq = norm(q);
  const f = and(
    `substringof(${lit(nq)},tolower(Title))`,
    kind ? `startswith(Key,${lit(kind)})` : "(startswith(Key,'WK') or startswith(Key,'BU'))",
    gm && `Municipality eq ${lit(gm)}`,
  );
  return Effect.flatMap(tableStamp(t), (stamp) =>
    Effect.map(rows<WbRow>(t, "WijkenEnBuurten", { $filter: f, $select: "Key,Title,Municipality" }, { ttl: META_TTL, stamp }), (r) => tiered(r, nq)),
  );
}

interface WbRow {
  Key: string;
  Title: string;
  Municipality: string;
}

/** The hits of a wijk/buurt search by match tier. */
function tiered(r: readonly WbRow[], nq: string): WijkBuurtHits | undefined {
  if (!r.length) return undefined;
  const byTier: Record<MatchTier, Geo[]> = { exact: [], base: [], word: [], substring: [] };
  const all: Geo[] = [];
  const gms = new Map<string, string>();
  for (const x of r) {
    const code = x.Key.trim();
    const g = { code, naam: `${x.Title.trim()} (${x.Municipality.trim()})`, kind: x.Key.slice(0, 2) };
    gms.set(code, x.Municipality.trim());
    byTier[tierOf(x.Title, nq)].push(g);
    all.push(g);
  }
  const tier = TIERS.find((k) => byTier[k].length) ?? "substring";
  return { tier, geos: byTier[tier], all, gm: gms };
}

/**
 * Wijk/buurt by name: server-side substring filter on the title (1 small call), optionally within a gemeente. Only
 * the best tier comes back: exact titles, else titles without their bracketed suffix, else whole-word matches, else
 * fragments.
 */
export const searchWijkBuurtTiered = Effect.fn("politie.searchWijkBuurtTiered")(function* (q: string, kind: string | undefined, ds: DatasetName, gemeente?: string): PolFn<WijkBuurtHits> {
  const gm = gemeente ? (yield* resolveGeo(gemeente, "misdrijven", "GM")).code : undefined;
  const h = yield* findWijkBuurt(q, kind, ds, gm);
  if (!h) return yield* inputError(`no ${whatOf(kind)} matches "${q}"${gm ? ` in ${gm}` : ""}`, "Search with politie_find_region, or give the code (WK0363AB, BU0363AD01).");
  return h;
});

/** "Centrum in Amsterdam (WK036300)" for each candidate, and the first candidate's gemeente name. */
function wbCandidates(h: WijkBuurtHits, n = 10): Pol<{ text: string; gemeente: string }> {
  return Effect.map(regioNames(), (names) => candidateText(h, names, n));
}

function candidateText(h: WijkBuurtHits, names: ReadonlyMap<string, string>, n: number): { text: string; gemeente: string } {
  const out: string[] = [];
  let gemeente = "";
  for (const g of h.geos.slice(0, n)) {
    const gm = h.gm.get(g.code) ?? "";
    const gn = plainName(names.get(gm) ?? gm).replace(GEMEENTE_SUFFIX, "");
    gemeente ||= gn;
    out.push(`${plainName(g.naam)} in ${gn} (${g.code})`);
  }
  if (h.geos.length > n) out.push(`… ${h.geos.length - n} more`);
  return { text: out.join(", "), gemeente };
}

/** A wijk/buurt name with the gemeente (code) it was qualified with in brackets. */
interface Qualified {
  name: string;
  gm: string;
}

/**
 * "Centrum (Alkmaar)", "Centrum (GM0361)": the name and the gemeente in brackets, by code, exact or base name (never
 * a fragment: "(PV)", "(VR)", "(NB)" are no gemeenten). Undefined when the brackets hold no gemeente; a name that
 * fits several gemeenten ("Bergen") is an input error.
 */
const qualifiedName = Effect.fn("politie.qualifiedName")(function* (input: string): PolFn<Qualified | undefined> {
  const m = input.trim().match(QUALIFIED);
  if (!m) return undefined;
  const name = m[1] as string;
  const part = (m[2] as string).trim();
  if (GM_CODE.test(part)) return { name, gm: part.toUpperCase() };
  const hits = gemeentenNamed(yield* regioNames(), part);
  if (hits.length > 1)
    return yield* inputError(`"${part}" in "${input.trim()}" fits ${hits.length} gemeenten`, `Candidates: ${options(hits)}. Put the gemeente code in brackets: "${name} (${hits[0]?.code})".`);
  const gm = hits[0];
  return gm && { name, gm: gm.code };
});

/** Gemeenten whose title is `name`, else those whose title without its suffix is ("Bergen" → Bergen (NH.) and Bergen (L.)). */
function gemeentenNamed(names: ReadonlyMap<string, string>, name: string): Geo[] {
  const all: Geo[] = [];
  for (const [code, title] of names) if (code.startsWith("GM")) all.push({ code, naam: title, kind: "GM" });
  return called(all, name);
}

/** One wijk among the hits and only buurten inside it (a village wijk and its same-named buurt): that wijk. */
function wijkOverItsBuurten(gs: readonly Geo[]): Geo | undefined {
  let wk: Geo | undefined;
  for (const g of gs) {
    if (g.kind !== "WK") continue;
    if (wk) return undefined;
    wk = g;
  }
  if (!wk) return undefined;
  const digits = wk.code.slice(2);
  for (const g of gs) if (g.kind !== "WK" && !g.code.slice(2).startsWith(digits)) return undefined;
  return wk;
}

/**
 * The one wijk/buurt of a search, else a ToolInputError with the candidates and their gemeente. A fragment-only match
 * is accepted alone only when the name is not a gemeente/provincie (`isRegio`). An input that already names the
 * gemeente in brackets gets codes as the way out, not the same brackets again.
 */
const pickWijkBuurt = Effect.fn("politie.pickWijkBuurt")(function* (h: WijkBuurtHits, input: string, kind: string | undefined, isRegio: boolean): PolFn<Geo> {
  const one = h.geos.length === 1 ? h.geos[0] : wijkOverItsBuurten(h.geos);
  if (one && (h.tier !== "substring" || !isRegio)) return one;
  const what = whatOf(kind);
  const c = yield* wbCandidates(h);
  if (h.geos.length === 1) return yield* inputError(`no region named "${input}" in this table`, `Only a ${what} contains the name: ${c.text}. Pass its code if you mean it.`);
  const way = QUALIFIED.test(input.trim()) ? "Pass a code." : `Pass a code, or add the gemeente in brackets: "${input.trim()} (${c.gemeente})".`;
  return yield* inputError(`"${input}" matches ${h.geos.length} ${what === "wijk/buurt" ? "wijken/buurten" : `${what}en`}`, `Candidates: ${c.text}. ${way}`);
});

/** A wijk/buurt inside the gemeente the input names in brackets ("Rijswijk (Altena)"). */
function wijkBuurtIn(q: Qualified, input: string, kind: string | undefined, ds: DatasetName): Pol<Geo> {
  return Effect.flatMap(searchWijkBuurtTiered(q.name, kind, ds, q.gm), (h) => pickWijkBuurt(h, input, kind, false));
}

/**
 * One wijk/buurt by name. "Centrum (Alkmaar)": search inside that gemeente; when the part in brackets is no gemeente,
 * the whole input is the name.
 */
const oneWijkBuurt = Effect.fn("politie.oneWijkBuurt")(function* (input: string, kind: string | undefined, ds: DatasetName, isRegio: boolean): PolFn<Geo> {
  const q = yield* qualifiedName(input);
  if (q) return yield* wijkBuurtIn(q, input, kind, ds);
  return yield* pickWijkBuurt(yield* searchWijkBuurtTiered(input, kind, ds), input, kind, isRegio);
});

/** The search goes without what stands in brackets: the woonplaats "Bergen L" is not found with "Bergen (L)". */
function noRegion(input: string): ToolInputError {
  return inputError(`no region matches "${input}"`, `Search with politie_find_region ("${QUALIFIED.exec(input.trim())?.[1] ?? input}").`);
}

/** Whether an input is a code (GM0363, WK0363AB, …) rather than a name. */
function isCode(input: string): boolean {
  const code = input.trim().toUpperCase();
  return REGIO_CODE.test(code) || WB_CODE.test(code);
}

/**
 * Codes with their titles from the table that would serve each: one `geoTitles` per table (WijkenEnBuurten: 40 codes
 * per request, 4 requests at a time). The result keeps the order of `codes`; a code its table does not list keeps
 * itself as its name. The titles are cached per request (a batch is one cache entry), not per code.
 */
const geosByCode = Effect.fn("politie.geosByCode")(function* (codes: readonly string[], ds: DatasetName): PolFn<Geo[]> {
  const tableOf: string[] = [];
  const byTable = new Map<string, string[]>();
  for (const code of codes) {
    const t = yield* fromPure(() => tableFor(ds, code.slice(0, 2), false));
    tableOf.push(t);
    pushTo(byTable, t, code);
  }
  const tables = [...byTable.keys()];
  const found = yield* Effect.forEach(tables, (t) => geoTitles(t, byTable.get(t) as string[]), { concurrency: 4 });
  const titlesOf = new Map(tables.map((t, i) => [t, found[i] as Map<string, string>]));
  return codes.map((code, i) => ({ code, naam: titlesOf.get(tableOf[i] as string)?.get(code) ?? code, kind: code.slice(0, 2) }));
});

/** A name to resolve: as typed (for messages), normalised, as a whole name (`nameKey`), and its base form. */
interface NameQuery {
  input: string;
  q: string;
  key: string;
  b: string;
  want: string | undefined;
}

/** The entries of one code list at the wanted level, with their normalised titles and name keys (same index). */
interface Entries {
  list: Geo[];
  normed: string[];
  keys: string[];
}

/** A code list to search: its table, whether fragments must be unambiguous, and its entries (read once per call). */
interface Pool {
  t: string;
  strict: boolean;
  entries: Pol<Entries>;
}

function entriesOf(items: readonly { Key: string; Title: string }[], want: string | undefined): Entries {
  // each title normalised once, reused by the exact and the fuzzy pass
  const list: Geo[] = [];
  const normed: string[] = [];
  const keys: string[] = [];
  for (const x of items) {
    const g = { code: x.Key, naam: x.Title, kind: x.Key.slice(0, 2) };
    if (want && g.kind !== want) continue;
    list.push(g);
    normed.push(norm(g.naam));
    keys.push(nameKey(g.naam));
  }
  return { list, normed, keys };
}

/**
 * The region code list, and the woonplaats code list when it may answer (no level, or woonplaats). Each list is read
 * and normalised at most once by whoever shares these pools, and only when someone asks for it.
 */
const makePools = Effect.fn("politie.makePools")(function* (D: Dataset, want: string | undefined): PolFn<Pool[]> {
  const regio = yield* Effect.cached(Effect.flatMap(geoKey(D.regio), (gk) => Effect.map(dim(D.regio, gk), (items) => entriesOf(items, want))));
  const pools: Pool[] = [{ t: D.regio, strict: true, entries: regio }];
  if (D.plaats && (!want || want === "WP")) {
    const plaats = yield* Effect.cached(Effect.map(dim(D.plaats, "Plaatsen"), (items) => entriesOf(items, want)));
    pools.push({ t: D.plaats, strict: false, entries: plaats });
  }
  return pools;
});

/**
 * One code list: the exact title, else the same base name (one level by preference), else a single title containing
 * the name. Several candidates are an error; for fragments only in the region table (`strict`).
 */
function matchPool(pool: Pool, nq: NameQuery): Pol<Geo | undefined> {
  return Effect.flatMap(pool.entries, (entries) => fromPure(() => pickFromPool(entries, nq, pool.strict)));
}

function pickFromPool({ list, normed }: Entries, nq: NameQuery, strict: boolean): Geo | undefined {
  const ei = normed.indexOf(nq.q); // a name with brackets is found before, by its key (exactRegion)
  if (ei >= 0) return list[ei] as Geo;
  const bm = list.filter((g) => base(g.naam) === nq.b && !inOtherProvince(nq.input, g.naam)).sort((x, y) => prefRank(x.kind) - prefRank(y.kind));
  const best = bm.filter((g) => g.kind === bm[0]?.kind);
  if (best.length === 1) return best[0] as Geo;
  if (best.length > 1) throw inputError(`"${nq.input}" is ambiguous`, `Candidates: ${options(best)}. Pass a code.`);
  const fuzzy = list.filter((_, i) => (normed[i] as string).includes(nq.q));
  if (fuzzy.length === 1) return fuzzy[0] as Geo;
  if (fuzzy.length > 1 && strict) throw inputError(`"${nq.input}" is ambiguous`, `Candidates: ${options(fuzzy)}. Pass a code.`);
  return undefined;
}

/** A region or woonplaats by name: the region table first, then the woonplaats table (when it may answer). */
const regionByName = Effect.fn("politie.regionByName")(function* (nq: NameQuery, pools: readonly Pool[]): PolFn<Geo | undefined> {
  // the woonplaats pool only when the region pool has no answer: sequential
  for (const pool of pools) {
    const hit = yield* matchPool(pool, nq);
    if (hit) return hit;
  }
  return undefined;
});

/** A region or woonplaats whose whole title is the input ("Bergen (NH.)", also without its dot, "Utrecht (PV)"). */
const exactRegion = Effect.fn("politie.exactRegion")(function* (nq: NameQuery, pools: readonly Pool[]): PolFn<Geo | undefined> {
  for (const pool of pools) {
    const { list, keys } = yield* pool.entries;
    const i = keys.indexOf(nq.key);
    if (i >= 0) return list[i];
  }
  return undefined;
});

/** A wijk/buurt whose whole title is the input ("Rijswijk (NB)"); undefined when none is. */
function exactWijkBuurt(input: string, ds: DatasetName): Pol<Geo | undefined> {
  return Effect.flatMap(findWijkBuurt(input, undefined, ds, undefined), (h) =>
    h?.tier === "exact" ? pickWijkBuurt(h, input, undefined, false) : Effect.succeed(undefined),
  );
}

/**
 * "Name (Something)": base() drops the brackets, so a base-name match would ignore them ("Rijswijk (Altena)" →
 * Rijswijk (ZH.)). First a whole title of any level (regions and woonplaatsen before wijken/buurten, as for bare
 * names); then, when the brackets name a gemeente, a wijk/buurt inside it, never a same-named region elsewhere.
 * Undefined: resolve as usual (a type suffix like "(VR)" or "(NB)" names no gemeente).
 */
const bracketed = Effect.fn("politie.bracketed")(function* (nq: NameQuery, ds: DatasetName, D: Dataset, pools: readonly Pool[]): PolFn<Geo | undefined> {
  const exact = yield* exactRegion(nq, pools);
  if (exact || nq.want) return exact;
  const q = yield* qualifiedName(nq.input);
  if (q) return yield* wijkBuurtIn(q, nq.input, undefined, ds);
  return D.wijkMaand ? yield* exactWijkBuurt(nq.input, ds) : undefined;
});

/** Whether a base name is a gemeente or provincie in the region table. */
const isRegioName = Effect.fn("politie.isRegioName")(function* (pools: readonly Pool[], b: string): PolFn<boolean> {
  // no level here (names with a level never reach the wijk/buurt search), so the region pool holds every level
  const { list } = yield* (pools[0] as Pool).entries;
  return list.some((g) => (g.kind === "GM" || g.kind === "PV") && base(g.naam) === b);
});

/** A name no region table knows: a wijk/buurt. */
const wijkBuurtByName = Effect.fn("politie.wijkBuurtByName")(function* (input: string, ds: DatasetName, pools: readonly Pool[]): PolFn<Geo> {
  // a gemeente/provincie name that matched nothing above (not in this table) must not become a wijk that merely
  // contains it ("Friesland" → "Lemmer-Frieslandpark")
  const isRegio = yield* isRegioName(pools, base(input));
  return yield* oneWijkBuurt(input, undefined, ds, isRegio).pipe(
    Effect.catchIf(
      (e): e is ToolInputError => e instanceof ToolInputError && e.message.startsWith("no wijk/buurt matches"),
      () => Effect.fail(noRegion(input)),
    ),
  );
});

/** A name → Geo, against the shared code pools. */
const resolveName = Effect.fn("politie.resolveName")(function* (input: string, ds: DatasetName, want: string | undefined, pools: readonly Pool[]): PolFn<Geo> {
  const D = DATASETS[ds];
  if (want === "WK" || want === "BU") return yield* oneWijkBuurt(input, want, ds, false);
  const nq: NameQuery = { input, q: norm(input), key: nameKey(input), b: base(input), want };
  const hit = (QUALIFIED.test(input.trim()) ? yield* bracketed(nq, ds, D, pools) : undefined) ?? (yield* regionByName(nq, pools));
  if (hit) return hit;
  if (D.wijkMaand && !want) return yield* wijkBuurtByName(input, ds, pools);
  return yield* noRegion(input);
});

/**
 * Name or code → Geo, against the code list of the table that would serve it. `want` = level prefix (GM, PV, RE, LD,
 * NL, WP, WK, BU) to resolve a name at one level ("Utrecht" + PV → PV26).
 */
export const resolveGeo = Effect.fn("politie.resolveGeo")(function* (input: string, ds: DatasetName, want?: string): PolFn<Geo> {
  if (isCode(input)) return (yield* geosByCode([input.trim().toUpperCase()], ds))[0] as Geo;
  return yield* resolveName(input, ds, want, yield* makePools(DATASETS[ds], want));
});

/**
 * Comma-separated regions → Geos, in input order. No input → Nederland. The codes get their titles together (one
 * request per 40 wijk/buurt codes); the names (4 at a time) share one read of each code list.
 */
export const resolveGeos = Effect.fn("politie.resolveGeos")(function* (spec: string | undefined, ds: DatasetName, level?: Level): PolFn<Geo[]> {
  const parts = spec?.trim() ? splitList(spec) : [];
  if (!parts.length) return [{ code: "NL01", naam: "Nederland", kind: "NL" }];
  const want = levelPrefix(level);
  const coded = parts.map(isCode);
  const codes = parts.filter((_, i) => coded[i]).map((c) => c.trim().toUpperCase());
  const names = parts.filter((_, i) => !coded[i]);
  const [byCode, byName] = yield* Effect.all(
    [
      geosByCode(codes, ds),
      Effect.gen(function* () {
        if (!names.length) return [];
        const pools = yield* makePools(DATASETS[ds], want);
        return yield* Effect.forEach(names, (n) => resolveName(n, ds, want, pools), { concurrency: 4 });
      }),
    ],
    { concurrency: 2 },
  );
  let ci = 0;
  let ni = 0;
  return parts.map((_, i) => (coded[i] ? byCode[ci++] : byName[ni++]) as Geo);
});

/** The regions a gemeente belongs to (current indeling). */
export interface GemeenteRegio {
  gm: string;
  naam: string;
  pv: string;
  provincie: string;
  ld: string;
  landsdeel: string;
  vr: string;
  veiligheidsregio: string;
  re: string;
  eenheid: string;
}

export interface Hierarchy {
  rows: GemeenteRegio[];
  byGm: Map<string, GemeenteRegio>;
  /** PV/RE/LD/VR code → member gemeente codes. */
  members: Map<string, string[]>;
}

function sub(v: unknown): { code: string; naam: string } {
  if (v && typeof v === "object") {
    const o = v as { code?: unknown; naam?: unknown };
    return { code: typeof o.code === "string" ? o.code.trim() : "", naam: typeof o.naam === "string" ? o.naam.trim() : "" };
  }
  return { code: "", naam: "" };
}

/**
 * Gemeente → provincie, landsdeel, veiligheidsregio, politie-eenheid (RE) from the newest "Gebieden in Nederland"
 * (1 cached call through the cbs source), indexed for O(1) lookups.
 */
export function hierarchy(): Pol<Hierarchy> {
  return Effect.map(cbsGebieden(), indexHierarchy);
}

function indexHierarchy(gs: readonly Gebied[]): Hierarchy {
  const out: GemeenteRegio[] = [];
  const byGm = new Map<string, GemeenteRegio>();
  const members = new Map<string, string[]>();
  for (const g of gs) {
    const pv = sub(g.provincies);
    const ld = sub(g.landsdelen);
    const vr = sub(g.veiligheidsregio_s);
    const re = sub(g.regionale_eenheden);
    const row: GemeenteRegio = {
      gm: g.code,
      naam: g.naam,
      pv: pv.code,
      provincie: pv.naam,
      ld: ld.code,
      landsdeel: ld.naam,
      vr: vr.code,
      veiligheidsregio: vr.naam,
      re: re.code,
      eenheid: re.naam,
    };
    out.push(row);
    byGm.set(row.gm, row);
    for (const parent of [row.pv, row.ld, row.vr, row.re]) if (parent) pushTo(members, parent, row.gm);
  }
  return { rows: out, byGm, members };
}

/** Gemeenten (current indeling) inside a PV/RE/LD/VR code. */
export const membersOf = Effect.fn("politie.membersOf")(function* (code: string): PolFn<string[]> {
  const k = code.slice(0, 2);
  if (!["PV", "RE", "LD", "VR"].includes(k))
    return yield* inputError(`within ${code}: not a provincie, eenheid, landsdeel or veiligheidsregio`, "Use e.g. 'Gelderland', 'Utrecht (PV)', 'Amsterdam (RE)', RE05, LD03 or VR13.");
  const ms = (yield* hierarchy()).members.get(code);
  if (!ms?.length) return yield* inputError(`no gemeenten found in ${code}`, "Check the code with politie_area.");
  return ms;
});

/** Name of each RegioS code of 47013NED (gemeenten, provincies, eenheden, landsdelen). */
export function regioNames(): Pol<Map<string, string>> {
  return Effect.map(dim(DATASETS.misdrijven.regio, "RegioS"), (items) => {
    const m = new Map<string, string>();
    for (const x of items) m.set(x.Key, x.Title);
    return m;
  });
}
