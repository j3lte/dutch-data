/**
 * Pure helpers over the budgettaire tabellen: raw rows reduced to what the tools need, aggregation per level and the
 * OWB/JV join. Amounts are as the API gives them (x € 1 000).
 */
import { norm } from "../../lib/text.ts";

export const LEVELS = ["hoofdstuk", "artikel", "artikelonderdeel", "instrument", "regeling"] as const;
export type Level = (typeof LEVELS)[number];
export type Fase = "OWB" | "JV";

/** One reduced row. A year summary keeps hoofdstuk and artikel only (the deeper fields are ""). */
export interface BudgetRow {
  hoofdstukNr: string;
  hoofdstuk: string;
  artikelNr: string;
  artikel: string;
  onderdeelNr: string;
  onderdeel: string;
  instrumentNr: string;
  instrument: string;
  regelingNr: string;
  regeling: string;
  vuo: string;
  bedrag: number;
}

type Obj = Record<string, unknown>;

const DOUBLE_ENCODED = /[\u00c2-\u00f4][\u0080-\u00bf]/;
const ABOVE_LATIN1 = /[^\u0000-\u00ff]/;

/** Undo UTF-8 that was read as latin-1 upstream (JV 2025: "FinanciÃ«le" is "Financiële"); other text stays as it is. */
export function repaired(s: string): string {
  if (!DOUBLE_ENCODED.test(s) || ABOVE_LATIN1.test(s)) return s;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  } catch {
    return s;
  }
}

function field(o: Obj, key: string): string {
  const v = o[key];
  return typeof v === "string" ? repaired(v) : typeof v === "number" ? String(v) : "";
}

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** How deep a reduction keeps the structure: a year summary stops at artikel. */
export type Depth = "artikel" | "regeling";

function reduceRow(o: Obj, depth: Depth): BudgetRow {
  const deep = depth === "regeling";
  return {
    hoofdstukNr: field(o, "hoofdstuk_nummer"),
    hoofdstuk: field(o, "hoofdstuk_naam"),
    artikelNr: field(o, "artikel_nummer"),
    artikel: field(o, "artikel_naam"),
    onderdeelNr: deep ? field(o, "artikelonderdeel_nummer") : "",
    onderdeel: deep ? field(o, "artikelonderdeel_naam") : "",
    instrumentNr: deep ? field(o, "instrument_of_uitsplitsing_apparaat_nummer") : "",
    instrument: deep ? field(o, "instrument_of_uitsplitsing_apparaat_naam") : "",
    regelingNr: deep ? field(o, "regeling_detailniveau_nummer") : "",
    regeling: deep ? field(o, "regeling_detailniveau_naam") : "",
    vuo: field(o, "vuo"),
    bedrag: typeof o.bedrag === "number" ? o.bedrag : 0,
  };
}

function groupKey(r: BudgetRow): string {
  return `${r.hoofdstukNr}\u0000${r.artikelNr}\u0000${r.vuo}\u0000${r.onderdeelNr}\u0000${r.instrumentNr}\u0000${r.regelingNr}\u0000${r.regeling}`;
}

/**
 * The raw body reduced to rows of `jaar` and `fase`: the API ignores an unknown phase (it answers both), so rows are
 * filtered here. A year summary (`artikel` depth) is summed per hoofdstuk, artikel and vuo, which is ~1 000 rows for a
 * whole year instead of ~3 000. Returns null when no row is for that jaar and fase.
 */
export function reduceBody(body: unknown, jaar: number, fase: Fase, depth: Depth): BudgetRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows = new Map<string, BudgetRow>();
  for (const item of body) {
    if (!isObj(item) || item.jaar !== jaar || item.fase !== fase) continue;
    const row = reduceRow(item, depth);
    const key = depth === "artikel" ? groupKey(row) : String(item.index ?? groupKey(row));
    const seen = rows.get(key);
    if (seen) seen.bedrag += row.bedrag;
    else rows.set(key, row);
  }
  return rows.size === 0 ? null : [...rows.values()];
}

const NR_KEYS = ["hoofdstukNr", "artikelNr", "onderdeelNr", "instrumentNr", "regelingNr"] as const;
const NAME_KEYS = ["hoofdstuk", "artikel", "onderdeel", "instrument", "regeling"] as const;
const NO_NAME = "(zonder naam)";

/** The citable code of a row at `level`: `VII.1.1.14.484079` (the API's own `index` without the vuo letter). */
export function codeAt(r: BudgetRow, level: Level): string {
  const depth = LEVELS.indexOf(level) + 1;
  return NR_KEYS.slice(0, depth).map((k) => r[k]).filter((p) => p !== "").join(".");
}

export function nameAt(r: BudgetRow, level: Level): string {
  const n = r[NAME_KEYS[LEVELS.indexOf(level)] as (typeof NAME_KEYS)[number]];
  return n === "" ? NO_NAME : n;
}

export interface Group {
  /** What joins OWB to JV, see `joinKey`. */
  key: string;
  code: string;
  naam: string;
  bedrag: number;
}

export interface GroupFilter {
  vuo: string;
  level: Level;
  /** Only rows of this artikel number. */
  artikel?: string | undefined;
}

/**
 * The key that joins the phases. A regeling gets another number in each phase (OWB 596188, JV 686238 for the same
 * regeling), so it joins on the code above it plus its name; every other level has stable codes.
 */
function joinKey(r: BudgetRow, level: Level): string {
  return level === "regeling" ? `${codeAt(r, "instrument")}\u0000${norm(r.regeling)}` : codeAt(r, level);
}

/** Sum per key at `level` for one vuo, in first-seen order. One pass, Map lookups. */
export function aggregate(rows: readonly BudgetRow[], f: GroupFilter): Group[] {
  const groups = new Map<string, Group>();
  for (const r of rows) {
    if (r.vuo !== f.vuo || (f.artikel !== undefined && r.artikelNr !== f.artikel)) continue;
    const key = joinKey(r, f.level);
    const g = groups.get(key);
    if (g) g.bedrag += r.bedrag;
    else groups.set(key, { key, code: codeAt(r, f.level), naam: nameAt(r, f.level), bedrag: r.bedrag });
  }
  return [...groups.values()];
}

/** Case- and diacritics-insensitive substring match on the name; `zoek` is folded once. */
export function matchName(groups: readonly Group[], zoek: string | undefined): Group[] {
  if (zoek === undefined) return [...groups];
  const needle = norm(zoek);
  return groups.filter((g) => norm(g.naam).includes(needle));
}

export interface Joined {
  code: string;
  naam: string;
  OWB: number | null;
  JV: number | null;
  verschil: number | null;
}

/** OWB and JV groups side by side by key (the code shown is the OWB one when both exist); verschil = JV - OWB when both exist. A phase that is null has no column data. */
export function joinFases(owb: readonly Group[] | null, jv: readonly Group[] | null): Joined[] {
  const rows = new Map<string, Joined>();
  for (const g of owb ?? []) rows.set(g.key, { code: g.code, naam: g.naam, OWB: g.bedrag, JV: null, verschil: null });
  for (const g of jv ?? []) {
    const row = rows.get(g.key);
    if (row) {
      row.JV = g.bedrag;
      row.verschil = row.OWB === null ? null : g.bedrag - row.OWB;
    } else rows.set(g.key, { code: g.code, naam: g.naam, OWB: null, JV: g.bedrag, verschil: null });
  }
  return [...rows.values()];
}

function sortKey(r: Joined): number {
  return r.JV ?? r.OWB ?? 0;
}

/** Signed amount descending (JV, else OWB); ties by code, numbers as numbers. */
export function sortRows(rows: Joined[]): Joined[] {
  return rows.sort((a, b) => sortKey(b) - sortKey(a) || a.code.localeCompare(b.code, "nl", { numeric: true }));
}

export interface Totals {
  OWB: number | null;
  JV: number | null;
  verschil: number | null;
}

/** Sum of the rows per phase; null for a phase without any amount. */
export function totals(rows: readonly Joined[]): Totals {
  let owb: number | null = null;
  let jv: number | null = null;
  for (const r of rows) {
    if (r.OWB !== null) owb = (owb ?? 0) + r.OWB;
    if (r.JV !== null) jv = (jv ?? 0) + r.JV;
  }
  return { OWB: owb, JV: jv, verschil: owb !== null && jv !== null ? jv - owb : null };
}
