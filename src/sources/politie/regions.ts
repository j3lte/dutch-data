/**
 * Datasets (which table answers which question at which geo level), region names/codes → Geo, wijk/buurt search,
 * code → title lookups, and the gemeente → provincie / eenheid / landsdeel / veiligheidsregio hierarchy (CBS
 * "Gebieden in Nederland", through the cbs source).
 */
import { ToolInputError } from "../../errors.ts";
import { gebieden as cbsGebieden } from "../cbs/legacy/lib.ts";
import { META_TTL, rows } from "./client.ts";
import { dim, geoKey } from "./meta.ts";
import { pushTo } from "../../lib/multimap.ts";
import { and, lit, or } from "../../lib/odata.ts";
import { base, norm, splitList } from "../../lib/text.ts";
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
    if (!t) throw new ToolInputError(`dataset ${ds} has no wijk/buurt table`, "Wijk/buurt data exists for misdrijven and overlast only.");
    return t;
  }
  if (kind === "WP") {
    if (!D.plaats) throw new ToolInputError(`dataset ${ds} has no woonplaats table`, "Woonplaats data exists for misdrijven only; use the gemeente.");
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
export async function geoTitles(t: string, codes: readonly string[]): Promise<Map<string, string>> {
  const gk = await geoKey(t);
  const m = new Map<string, string>();
  if (gk !== "WijkenEnBuurten") {
    for (const x of await dim(t, gk)) m.set(x.Key, x.Title);
    return m;
  }
  const uniq = [...new Set(codes)];
  const chunks: string[][] = [];
  for (let i = 0; i < uniq.length; i += 40) chunks.push(uniq.slice(i, i + 40));
  const parts = await Promise.all(
    chunks.map((chunk) =>
      rows<{ Key: string; Title: string }>(t, "WijkenEnBuurten", { $filter: or(chunk.map((c) => `Key eq ${lit(pad(gk, c))}`)), $select: "Key,Title" }, { ttl: META_TTL }),
    ),
  );
  for (const part of parts) for (const x of part) m.set(x.Key.trim(), x.Title.trim());
  return m;
}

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
async function findWijkBuurt(q: string, kind: string | undefined, ds: DatasetName, gm: string | undefined): Promise<WijkBuurtHits | undefined> {
  const t = DATASETS[ds].wijkMaand ?? (DATASETS.misdrijven.wijkMaand as string);
  const nq = norm(q);
  const f = and(
    `substringof(${lit(nq)},tolower(Title))`,
    kind ? `startswith(Key,${lit(kind)})` : "(startswith(Key,'WK') or startswith(Key,'BU'))",
    gm && `Municipality eq ${lit(gm)}`,
  );
  const r = await rows<{ Key: string; Title: string; Municipality: string }>(t, "WijkenEnBuurten", { $filter: f, $select: "Key,Title,Municipality", $top: 200 }, { ttl: META_TTL });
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
export async function searchWijkBuurtTiered(q: string, kind: string | undefined, ds: DatasetName, gemeente?: string): Promise<WijkBuurtHits> {
  const gm = gemeente ? (await resolveGeo(gemeente, "misdrijven", "GM")).code : undefined;
  const h = await findWijkBuurt(q, kind, ds, gm);
  if (!h) throw new ToolInputError(`no ${whatOf(kind)} matches "${q}"${gm ? ` in ${gm}` : ""}`, "Search with politie_find_region, or give the code (WK0363AB, BU0363AD01).");
  return h;
}

/** Wijken/buurten for a search: the exact titles if any, else every title containing the name. */
export async function searchWijkBuurt(q: string, kind: string | undefined, ds: DatasetName, gemeente?: string): Promise<Geo[]> {
  const h = await searchWijkBuurtTiered(q, kind, ds, gemeente);
  return h.tier === "exact" ? h.geos : h.all;
}

/** "Centrum in Amsterdam (WK036300)" for each candidate, and the first candidate's gemeente name. */
async function wbCandidates(h: WijkBuurtHits, n = 10): Promise<{ text: string; gemeente: string }> {
  const names = await regioNames();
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
async function qualifiedName(input: string): Promise<Qualified | undefined> {
  const m = input.trim().match(QUALIFIED);
  if (!m) return undefined;
  const name = m[1] as string;
  const part = (m[2] as string).trim();
  if (GM_CODE.test(part)) return { name, gm: part.toUpperCase() };
  const hits = gemeentenNamed(await regioNames(), part);
  if (hits.length > 1)
    throw new ToolInputError(`"${part}" in "${input.trim()}" fits ${hits.length} gemeenten`, `Candidates: ${options(hits)}. Put the gemeente code in brackets: "${name} (${hits[0]?.code})".`);
  const gm = hits[0];
  return gm && { name, gm: gm.code };
}

/** Gemeenten whose title is `name`, or whose title without its suffix is ("Bergen" → Bergen (NH.) and Bergen (L.)). */
function gemeentenNamed(names: ReadonlyMap<string, string>, name: string): Geo[] {
  const n = norm(name);
  const b = base(name);
  const out: Geo[] = [];
  for (const [code, title] of names)
    if (code.startsWith("GM") && (norm(title) === n || base(title) === b)) out.push({ code, naam: title, kind: "GM" });
  return out;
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
async function pickWijkBuurt(h: WijkBuurtHits, input: string, kind: string | undefined, isRegio: boolean): Promise<Geo> {
  const one = h.geos.length === 1 ? h.geos[0] : wijkOverItsBuurten(h.geos);
  if (one && (h.tier !== "substring" || !isRegio)) return one;
  const what = whatOf(kind);
  const c = await wbCandidates(h);
  if (h.geos.length === 1) throw new ToolInputError(`no region named "${input}" in this table`, `Only a ${what} contains the name: ${c.text}. Pass its code if you mean it.`);
  const way = QUALIFIED.test(input.trim()) ? "Pass a code." : `Pass a code, or add the gemeente in brackets: "${input.trim()} (${c.gemeente})".`;
  throw new ToolInputError(`"${input}" matches ${h.geos.length} ${what === "wijk/buurt" ? "wijken/buurten" : `${what}en`}`, `Candidates: ${c.text}. ${way}`);
}

/** A wijk/buurt inside the gemeente the input names in brackets ("Rijswijk (Altena)"). */
async function wijkBuurtIn(q: Qualified, input: string, kind: string | undefined, ds: DatasetName): Promise<Geo> {
  return pickWijkBuurt(await searchWijkBuurtTiered(q.name, kind, ds, q.gm), input, kind, false);
}

/**
 * One wijk/buurt by name. "Centrum (Alkmaar)": search inside that gemeente; when the part in brackets is no gemeente,
 * the whole input is the name.
 */
async function oneWijkBuurt(input: string, kind: string | undefined, ds: DatasetName, isRegio: boolean): Promise<Geo> {
  const q = await qualifiedName(input);
  if (q) return wijkBuurtIn(q, input, kind, ds);
  return pickWijkBuurt(await searchWijkBuurtTiered(input, kind, ds), input, kind, isRegio);
}

function noRegion(input: string): ToolInputError {
  return new ToolInputError(`no region matches "${input}"`, `Search with politie_find_region ("${input}").`);
}

/** A code (GM0363, WK0363AB, …) with its title from the table that would serve it. */
async function geoByCode(code: string, ds: DatasetName): Promise<Geo> {
  const kind = code.slice(0, 2);
  return { code, naam: (await geoTitles(tableFor(ds, kind, false), [code])).get(code) ?? code, kind };
}

/** A name to resolve: as typed (for messages), normalised, and its base form. */
interface NameQuery {
  input: string;
  q: string;
  b: string;
  want: string | undefined;
}

/** The region code list, and the woonplaats code list when it may answer (no level, or woonplaats). */
async function regionPools(D: Dataset, want: string | undefined): Promise<[string, string][]> {
  const pools: [string, string][] = [[D.regio, await geoKey(D.regio)]];
  if (D.plaats && (!want || want === "WP")) pools.push([D.plaats, "Plaatsen"]);
  return pools;
}

/** The entries of one code list at the wanted level, with their normalised titles (same index). */
async function poolEntries(t: string, d: string, want: string | undefined): Promise<{ list: Geo[]; normed: string[] }> {
  // each title normalised once, reused by the exact and the fuzzy pass
  const list: Geo[] = [];
  const normed: string[] = [];
  for (const x of await dim(t, d)) {
    const g = { code: x.Key, naam: x.Title, kind: x.Key.slice(0, 2) };
    if (want && g.kind !== want) continue;
    list.push(g);
    normed.push(norm(g.naam));
  }
  return { list, normed };
}

/**
 * One code list: the exact title, else the same base name (one level by preference), else a single title containing
 * the name. Several candidates are an error; for fragments only in the region table (`strict`).
 */
async function matchPool(t: string, d: string, nq: NameQuery, strict: boolean): Promise<Geo | undefined> {
  const { list, normed } = await poolEntries(t, d, nq.want);
  const ei = normed.indexOf(nq.q);
  if (ei >= 0) return list[ei] as Geo;
  const bm = list.filter((g) => base(g.naam) === nq.b).sort((x, y) => prefRank(x.kind) - prefRank(y.kind));
  const best = bm.filter((g) => g.kind === bm[0]?.kind);
  if (best.length === 1) return best[0] as Geo;
  if (best.length > 1) throw new ToolInputError(`"${nq.input}" is ambiguous`, `Candidates: ${options(best)}. Pass a code.`);
  const fuzzy = list.filter((_, i) => (normed[i] as string).includes(nq.q));
  if (fuzzy.length === 1) return fuzzy[0] as Geo;
  if (fuzzy.length > 1 && strict) throw new ToolInputError(`"${nq.input}" is ambiguous`, `Candidates: ${options(fuzzy)}. Pass a code.`);
  return undefined;
}

/** A region or woonplaats by name: the region table first, then the woonplaats table (when it may answer). */
async function regionByName(nq: NameQuery, D: Dataset): Promise<Geo | undefined> {
  for (const [t, d] of await regionPools(D, nq.want)) {
    const hit = await matchPool(t, d, nq, t === D.regio);
    if (hit) return hit;
  }
  return undefined;
}

/** A region or woonplaats whose whole title is the input ("Bergen (NH.)", "Utrecht (PV)"). */
async function exactRegion(nq: NameQuery, D: Dataset): Promise<Geo | undefined> {
  for (const [t, d] of await regionPools(D, nq.want)) {
    const { list, normed } = await poolEntries(t, d, nq.want);
    const i = normed.indexOf(nq.q);
    if (i >= 0) return list[i];
  }
  return undefined;
}

/** A wijk/buurt whose whole title is the input ("Rijswijk (NB)"); undefined when none is. */
async function exactWijkBuurt(input: string, ds: DatasetName): Promise<Geo | undefined> {
  const h = await findWijkBuurt(input, undefined, ds, undefined);
  return h?.tier === "exact" ? pickWijkBuurt(h, input, undefined, false) : undefined;
}

/**
 * "Name (Something)": base() drops the brackets, so a base-name match would ignore them ("Rijswijk (Altena)" →
 * Rijswijk (ZH.)). First a whole title of any level (regions and woonplaatsen before wijken/buurten, as for bare
 * names); then, when the brackets name a gemeente, a wijk/buurt inside it, never a same-named region elsewhere.
 * Undefined: resolve as usual (a type suffix like "(VR)" or "(NB)" names no gemeente).
 */
async function bracketed(nq: NameQuery, ds: DatasetName, D: Dataset): Promise<Geo | undefined> {
  const exact = await exactRegion(nq, D);
  if (exact || nq.want) return exact;
  const q = await qualifiedName(nq.input);
  if (q) return wijkBuurtIn(q, nq.input, undefined, ds);
  return D.wijkMaand ? exactWijkBuurt(nq.input, ds) : undefined;
}

/** Whether a base name is a gemeente or provincie in the region table. */
async function isRegioName(regio: string, b: string): Promise<boolean> {
  for (const x of await dim(regio, await geoKey(regio))) {
    const k = x.Key.slice(0, 2);
    if ((k === "GM" || k === "PV") && base(x.Title) === b) return true;
  }
  return false;
}

/** A name no region table knows: a wijk/buurt. */
async function wijkBuurtByName(input: string, ds: DatasetName, D: Dataset): Promise<Geo> {
  // a gemeente/provincie name that matched nothing above (not in this table) must not become a wijk that merely
  // contains it ("Friesland" → "Lemmer-Frieslandpark")
  const isRegio = await isRegioName(D.regio, base(input));
  try {
    return await oneWijkBuurt(input, undefined, ds, isRegio);
  } catch (e) {
    if (e instanceof ToolInputError && e.message.startsWith("no wijk/buurt matches")) throw noRegion(input);
    throw e;
  }
}

/**
 * Name or code → Geo, against the code list of the table that would serve it. `want` = level prefix (GM, PV, RE, LD,
 * NL, WP, WK, BU) to resolve a name at one level ("Utrecht" + PV → PV26).
 */
export async function resolveGeo(input: string, ds: DatasetName, want?: string): Promise<Geo> {
  const D = DATASETS[ds];
  const code = input.trim().toUpperCase();
  if (REGIO_CODE.test(code) || WB_CODE.test(code)) return geoByCode(code, ds);
  if (want === "WK" || want === "BU") return oneWijkBuurt(input, want, ds, false);
  const nq: NameQuery = { input, q: norm(input), b: base(input), want };
  const hit = (QUALIFIED.test(input.trim()) ? await bracketed(nq, ds, D) : undefined) ?? (await regionByName(nq, D));
  if (hit) return hit;
  if (D.wijkMaand && !want) return wijkBuurtByName(input, ds, D);
  throw noRegion(input);
}

/** Comma-separated regions → Geos (resolved in parallel). No input → Nederland. */
export async function resolveGeos(spec: string | undefined, ds: DatasetName, level?: Level): Promise<Geo[]> {
  const parts = spec?.trim() ? splitList(spec) : [];
  if (!parts.length) return [{ code: "NL01", naam: "Nederland", kind: "NL" }];
  const want = levelPrefix(level);
  return Promise.all(parts.map((s) => resolveGeo(s, ds, want)));
}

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
export async function hierarchy(): Promise<Hierarchy> {
  const gs = await cbsGebieden();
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
export async function membersOf(code: string): Promise<string[]> {
  const k = code.slice(0, 2);
  if (!["PV", "RE", "LD", "VR"].includes(k))
    throw new ToolInputError(`within ${code}: not a provincie, eenheid, landsdeel or veiligheidsregio`, "Use e.g. 'Gelderland', 'Utrecht (PV)', 'Amsterdam (RE)', RE05, LD03 or VR13.");
  const ms = (await hierarchy()).members.get(code);
  if (!ms?.length) throw new ToolInputError(`no gemeenten found in ${code}`, "Check the code with politie_area.");
  return ms;
}

/** Name of each RegioS code of 47013NED (gemeenten, provincies, eenheden, landsdelen). */
export async function regioNames(): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  for (const x of await dim(DATASETS.misdrijven.regio, "RegioS")) m.set(x.Key, x.Title);
  return m;
}
