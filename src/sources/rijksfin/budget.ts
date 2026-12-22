/** rijksfin_budget: the begrotingsstaten (budgettaire tabellen) per hoofdstuk, artikel and deeper, OWB next to JV. */
import { Clock, Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { fold } from "../../lib/closest.ts";
import { dayAt } from "../../lib/dates.ts";
import { aggregate, joinFases, LEVELS, matchName, sortRows, totals, type BudgetRow, type Fase, type Group, type Joined, type Level, type Totals } from "./budget-data.ts";
import { chaptersOf, isChapterCode, relatedChapters, resolveChapterName, type Chapter } from "./chapters.ts";
import { budgetRows, budgetUrl, type RfError } from "./client.ts";

export const FIRST_YEAR = 2015;
const MAX_RANGE = 10;
const LONG_RANGE = 5;
const CONCURRENCY = 4;
const V_PARTIAL_FROM = 2018;
const V_YEARS = "V verplichtingen are complete only up to 2017, partial 2018-2022 and absent after that";

export const EENHEID = "x € 1 000 (duizend euro)";
const FASE_LEGEND: Record<Fase, string> = {
  OWB: "ontwerpbegroting (Prinsjesdag, de september vóór het jaar)",
  JV: "jaarverslag (realisatie, gepubliceerd de mei na het jaar)",
};
const VUO_LEGEND: Record<string, string> = { U: "U (uitgaven)", O: "O (ontvangsten)", V: "V (verplichtingen)" };

export interface BudgetInput {
  jaar: number;
  totJaar?: number | undefined;
  fase?: Fase | undefined;
  vuo: string;
  hoofdstuk?: string | undefined;
  artikel?: string | undefined;
  niveau?: Level | undefined;
  zoek?: string | undefined;
  top: number;
}

export interface Plan {
  jaren: number[];
  fasen: Fase[];
  vuo: string;
  level: Level;
  hoofdstuk: string | undefined;
  artikel: string | undefined;
  zoek: string | undefined;
  top: number;
  range: boolean;
}

function checkYears(i: BudgetInput, thisYear: number): number[] {
  const last = thisYear + 1;
  const to = i.totJaar ?? i.jaar;
  if (i.jaar > last || to > last) throw inputError(`no budget for ${Math.max(i.jaar, to)}`, `Years ${FIRST_YEAR}-${last} are served (${last} is the ontwerpbegroting of Prinsjesdag).`);
  if (to < i.jaar) throw inputError("totJaar is before jaar", "Give jaar as the first and totJaar as the last year.");
  if (to - i.jaar + 1 > MAX_RANGE) throw inputError(`a range is at most ${MAX_RANGE} years`, "Use a shorter range.");
  if (to > i.jaar && i.hoofdstuk === undefined) throw inputError("a range of years needs hoofdstuk", "Add hoofdstuk (a code like X or a name like Defensie), or ask one year at a time.");
  if (to - i.jaar + 1 > LONG_RANGE && i.fase === undefined) throw inputError(`a range over ${LONG_RANGE} years needs fase`, "Add fase OWB or JV.");
  return Array.from({ length: to - i.jaar + 1 }, (_, k) => i.jaar + k);
}

function defaultLevel(i: BudgetInput): Level {
  if (i.artikel !== undefined) return "artikelonderdeel";
  return i.hoofdstuk === undefined ? "hoofdstuk" : "artikel";
}

/** Validation of the combination of parameters; throws ToolInputError. */
export function plan(i: BudgetInput, thisYear: number): Plan {
  const jaren = checkYears(i, thisYear);
  if (i.artikel !== undefined && i.hoofdstuk === undefined) throw inputError("artikel needs hoofdstuk", "Add hoofdstuk, or find an artikel by name with niveau artikel and zoek.");
  const level = i.niveau ?? defaultLevel(i);
  if (i.artikel !== undefined && level === "hoofdstuk") throw inputError("niveau hoofdstuk cannot be combined with artikel", "Leave artikel out for the hoofdstuk's own amounts, or use niveau artikel or deeper.");
  if (i.hoofdstuk === undefined && LEVELS.indexOf(level) > 1) throw inputError(`niveau ${level} needs hoofdstuk`, "Add hoofdstuk (a code from the list at niveau hoofdstuk).");
  return { jaren, fasen: i.fase ? [i.fase] : ["OWB", "JV"], vuo: i.vuo, level, hoofdstuk: i.hoofdstuk, artikel: i.artikel, zoek: i.zoek, top: i.top, range: jaren.length > 1 };
}

function unavailable(jaar: number, thisYear: number, fase?: Fase): ToolInputError {
  const jv = fase === "JV" ? ` The JV of ${jaar} is published in May ${jaar + 1}.` : "";
  return inputError(`no ${fase ?? ""} budget tables for ${jaar}`.replace("  ", " "), `OWB exists for ${FIRST_YEAR}-${thisYear + 1}, JV up to ${thisYear - 1} at most.${jv}`);
}

interface YearTables {
  jaar: number;
  tables: Map<Fase, BudgetRow[] | null>;
  /** For a phase that has tables but not the asked hoofdstuk: the hoofdstukken it does have. */
  others: Map<Fase, Chapter[]>;
}

/** One year's tables of the asked hoofdstuk (or the whole year without one). */
const fetchTables = Effect.fn("rijksfin.fetchTables")(function* (p: Plan, chapter: string | null, jaar: number): Effect.fn.Return<YearTables, RfError, Upstream | Cache> {
  const got = yield* Effect.forEach(p.fasen, (f) => Effect.map(budgetRows(jaar, f, chapter), (rows) => [f, rows] as const), { concurrency: 2 });
  return { jaar, tables: new Map(got), others: new Map() };
});

/** For each phase without the hoofdstuk: is the whole phase unpublished, or does it code this hoofdstuk differently? */
const withOthers = Effect.fn("rijksfin.withOthers")(function* (p: Plan, y: YearTables): Effect.fn.Return<YearTables, RfError, Upstream | Cache> {
  const others = new Map<Fase, Chapter[]>();
  for (const f of p.fasen) {
    if (y.tables.get(f) !== null) continue;
    const summary = yield* budgetRows(y.jaar, f, null);
    if (summary !== null) others.set(f, chaptersOf(summary));
  }
  return { ...y, others };
});

/**
 * All years' tables. The whole-year tables (about 2 MB each) that say what a missing hoofdstuk is are read only after
 * every year answered: when no year has it, the error names the codes of the first year, so only that one is read.
 */
const fetchYears = Effect.fn("rijksfin.budgetYears")(function* (p: Plan, chapter: string | null): Effect.fn.Return<YearTables[], RfError, Upstream | Cache> {
  const years = yield* Effect.forEach(p.jaren, (jaar) => fetchTables(p, chapter, jaar), { concurrency: CONCURRENCY });
  if (chapter === null) return years;
  const some = years.some(hasTable);
  return yield* Effect.forEach(years, (y, k) => (some || k === 0 ? withOthers(p, y) : Effect.succeed(y)), { concurrency: CONCURRENCY });
});

/** The rows of the whole year in the first phase that has them; the phases after it are not fetched. */
const firstSummary = Effect.fn("rijksfin.firstSummary")(function* (p: Plan, jaar: number): Effect.fn.Return<BudgetRow[] | null, RfError, Upstream | Cache> {
  for (const f of p.fasen) {
    const rows = yield* budgetRows(jaar, f, null);
    if (rows !== null) return rows;
  }
  return null;
});

/** The hoofdstuk to fetch: a code as it is; a name through the summary of the first year (once, never per year). */
const resolveChapter = Effect.fn("rijksfin.resolveChapter")(function* (p: Plan, thisYear: number): Effect.fn.Return<Chapter | undefined, RfError | ToolInputError, Upstream | Cache> {
  if (p.hoofdstuk === undefined) return undefined;
  if (isChapterCode(p.hoofdstuk)) return { code: p.hoofdstuk.trim().toUpperCase(), naam: "" };
  const first = p.jaren[0] as number;
  const rows = yield* firstSummary(p, first);
  if (!rows) return yield* Effect.fail(unavailable(first, thisYear, p.fasen.length === 1 ? p.fasen[0] : undefined));
  const hoofdstuk = p.hoofdstuk;
  return yield* fromPure(() => resolveChapterName(hoofdstuk, chaptersOf(rows)));
});

function groupsOf(rows: BudgetRow[], p: Plan): { all: Group[]; matched: Group[] } {
  const all = aggregate(rows, { vuo: p.vuo, level: p.level, artikel: p.artikel });
  return { all, matched: matchName(all, p.zoek) };
}

interface YearOut {
  jaar: number;
  rows: Joined[];
  notes: string[];
  chapter: Chapter | undefined;
}

function codesHint(code: string, chapters: readonly Chapter[]): string {
  const near = relatedChapters(code, chapters);
  return (near.length ? near : chapters).map((c) => `${c.code}: ${c.naam}`).join("; ");
}

/** Why a phase has no rows: the hoofdstuk is not in its tables (with the codes it does have), or it is not published. */
function missingNote(y: YearTables, fase: Fase, p: Plan): string {
  const chapters = y.others.get(fase);
  if (chapters) return `hoofdstuk ${p.hoofdstuk} is not in the ${fase} of ${y.jaar}; that has ${codesHint(p.hoofdstuk ?? "", chapters)}`;
  return `${fase} ${y.jaar} not available${fase === "JV" ? " (the JV is published in May of the following year)" : ""}`;
}

/** A year without any table for the asked hoofdstuk or phases. */
function noTables(y: YearTables, p: Plan, thisYear: number): ToolInputError {
  const chapters = [...y.others.values()][0];
  if (chapters) return inputError(`hoofdstuk ${p.hoofdstuk} has no budget table in ${y.jaar}`, `Hoofdstukken of ${y.jaar}: ${codesHint(p.hoofdstuk ?? "", chapters)}`);
  return unavailable(y.jaar, thisYear, p.fasen.length === 1 ? p.fasen[0] : undefined);
}

/** The artikel must occur in one of the tables; throws ToolInputError with the artikelen there are. */
function checkArtikel(p: Plan, years: readonly YearTables[]): void {
  if (p.artikel === undefined) return;
  const rows = years.flatMap((y) => [...y.tables.values()].flatMap((t) => t ?? []));
  if (rows.some((r) => r.artikelNr === p.artikel)) return;
  const names = new Map(rows.map((r) => [r.artikelNr, r.artikel]));
  throw inputError(`hoofdstuk ${p.hoofdstuk} has no artikel ${p.artikel}`, `Artikelen: ${[...names].map(([nr, naam]) => `${nr}: ${naam}`).join("; ")}`);
}

/** Rows of one phase only that hold this share of the bigger total make the totals hard to compare. */
const ONE_PHASE_SHARE = 0.1;

interface OnePhase {
  owb: number;
  jv: number;
}

/** The money in rows that exist in one phase only, when that is a good part of the bigger total. */
function onePhase(rows: readonly Joined[]): OnePhase | undefined {
  const only: OnePhase = { owb: 0, jv: 0 };
  let owb = 0;
  let jv = 0;
  for (const r of rows) {
    owb += Math.abs(r.OWB ?? 0);
    jv += Math.abs(r.JV ?? 0);
    if (r.JV === null) only.owb += Math.abs(r.OWB ?? 0);
    if (r.OWB === null) only.jv += Math.abs(r.JV ?? 0);
  }
  const most = Math.max(only.owb, only.jv);
  return most > 0 && most >= ONE_PHASE_SHARE * Math.max(owb, jv) ? only : undefined;
}

/**
 * Warnings for one hoofdstuk with money in one phase only. Whole artikelen that the other phase lacks make the totals
 * unlike. Below artikel it is mostly a renamed or renumbered row: that row has no verschil, but the totals hold.
 */
function unlikeNotes(rows: readonly Joined[], y: YearTables, p: Plan): string[] {
  if (p.hoofdstuk === undefined) return [];
  const artikelen = (f: Fase): Group[] => aggregate(y.tables.get(f) ?? [], { vuo: p.vuo, level: "artikel", artikel: p.artikel });
  // the matches of a zoek below artikel are not whole artikelen; at artikel the rows are what the totals add up
  const matches = p.zoek !== undefined && p.level !== "hoofdstuk";
  const perArtikel = matches ? undefined : onePhase(joinFases(artikelen("OWB"), artikelen("JV")));
  const total = matches && p.level === "artikel" ? onePhase(rows) : perArtikel;
  if (total) return [`${y.jaar}: artikelen in maar één fase zijn samen ${total.owb} (alleen OWB) en ${total.jv} (alleen JV), x € 1 000: het verschil van de totalen is dan geen onder- of overbesteding (andere indeling, of een post die de andere fase niet telt)`];
  const perRow = onePhase(rows);
  if (perRow) return [`${y.jaar}: rijen in maar één fase zijn samen ${perRow.owb} (alleen OWB) en ${perRow.jv} (alleen JV), x € 1 000: vaak dezelfde post met een andere naam of code in de andere fase, dus geen conclusie per rij trekken`];
  return [];
}

/** Why amounts or matches are missing, or incomplete, in one year. */
function amountNotes(jaar: number, p: Plan, groups: readonly { all: Group[]; matched: Group[] }[]): string[] {
  if (groups.every((g) => g.all.length === 0)) return [`no ${p.vuo} amounts in ${jaar} at niveau ${p.level}${p.vuo === "V" ? ` (${V_YEARS}; try vuo U)` : ""}`];
  const notes: string[] = [];
  if (p.vuo === "V" && jaar >= V_PARTIAL_FROM) notes.push(`V ${jaar} is partial, so amounts and verschil are incomplete (${V_YEARS})`);
  if (p.zoek !== undefined && groups.every((g) => g.matched.length === 0)) notes.push(`no ${p.level} name contains "${p.zoek}" in ${jaar}`);
  return notes;
}

/** One year's joined rows and notes; throws an input error when a single-year call has no table at all. */
function shapeYear(y: YearTables, p: Plan, thisYear: number): YearOut {
  const notes: string[] = [];
  const present = p.fasen.filter((f) => y.tables.get(f) != null);
  const missing = p.fasen.filter((f) => y.tables.get(f) == null);
  if (present.length === 0) {
    if (!p.range) throw noTables(y, p, thisYear);
    return { jaar: y.jaar, rows: [], notes: missing.map((f) => missingNote(y, f, p)), chapter: undefined };
  }
  notes.push(...missing.map((f) => missingNote(y, f, p)));
  const byFase = new Map<Fase, { all: Group[]; matched: Group[] }>();
  for (const f of present) byFase.set(f, groupsOf(y.tables.get(f) as BudgetRow[], p));
  notes.push(...amountNotes(y.jaar, p, [...byFase.values()]));
  const first = y.tables.get(present[0] as Fase)?.[0];
  const chapter = p.hoofdstuk !== undefined && first ? { code: first.hoofdstukNr, naam: first.hoofdstuk } : undefined;
  const rows = joinFases(byFase.get("OWB")?.matched ?? null, byFase.get("JV")?.matched ?? null);
  if (present.length === 2) notes.push(...unlikeNotes(rows, y, p));
  return { jaar: y.jaar, rows: sortRows(rows), notes, chapter };
}

/** The answer names the hoofdstuk once, by the first year: say where the years of a range name it otherwise. */
function renamedNote(outs: readonly YearOut[]): string[] {
  const named = new Map<string, { naam: string; jaren: number[] }>();
  for (const { jaar, chapter } of outs) {
    if (!chapter) continue;
    const key = fold(chapter.naam);
    const seen = named.get(key);
    if (seen) seen.jaren.push(jaar);
    else named.set(key, { naam: chapter.naam, jaren: [jaar] });
  }
  if (named.size < 2) return [];
  const list = [...named.values()].map((n) => `${n.jaren.join(", ")} "${n.naam}"`);
  return [`the hoofdstuk is named differently per year: ${list.join("; ")}`];
}

/** Uniform row keys: only the phases asked for (and verschil when both). */
function rowOf(r: Joined, p: Plan, jaar: number | undefined): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (jaar !== undefined) row.jaar = jaar;
  row.code = r.code;
  row.naam = r.naam;
  if (p.fasen.includes("OWB")) row.OWB = r.OWB;
  if (p.fasen.includes("JV")) row.JV = r.JV;
  if (p.fasen.length === 2) row.verschil = r.verschil;
  return row;
}

function totalOf(t: Totals, p: Plan): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  if (p.fasen.includes("OWB")) out.OWB = t.OWB;
  if (p.fasen.includes("JV")) out.JV = t.JV;
  if (p.fasen.length === 2) out.verschil = t.verschil;
  return out;
}

const NOTE_ACCURACY = "bedragen volgen de budgettaire tabellen; totalen kunnen afwijken van de officiële begrotingsstaat. Suppletoire begrotingen (1e/2e suppletoire) zitten er niet in: zie tk_* (Kamerstukken).";
const NOTE_XVI = "hoofdstuk XVI (VWS): in sommige jaren (o.a. 2020 en 2025) telt de OWB premiegefinancierde zorg (Zvw, Wlz) mee die niet of maar deels in de JV staat; een groot verschil is dan geen onderbesteding";
const NOTE_REGELING = "regelingen met dezelfde naam onder één instrument zijn opgeteld (de code is die van de eerste); een regeling heeft per fase een ander nummer: OWB en JV zijn gekoppeld op naam, de code is die van de OWB (of van de JV als alleen die bestaat)";
const NOTE_NO_TOTAL = "geen totaal: een som over hoofdstukken is niet 'de rijksbegroting' (de fondsen A, B, C, H, J, K, L tellen bijdragen dubbel)";

function legend(p: Plan): Record<string, string> {
  return Object.fromEntries(p.fasen.map((f) => [f, FASE_LEGEND[f]]));
}

function yearsLabel(p: Plan): Record<string, unknown> {
  const first = p.jaren[0] as number;
  return p.range ? { jaren: `${first}-${p.jaren[p.jaren.length - 1]}` } : { jaar: first };
}

/** What holds for the whole answer, before the notes per year. */
function generalNotes(p: Plan): string[] {
  const notes = [NOTE_ACCURACY];
  if (p.hoofdstuk === undefined) notes.push(NOTE_NO_TOTAL);
  if (p.fasen.length === 2 && (p.hoofdstuk === undefined || p.hoofdstuk === "XVI")) notes.push(NOTE_XVI);
  if (p.level === "regeling" && p.fasen.length === 2) notes.push(NOTE_REGELING);
  return notes;
}

function hasTable(y: YearTables): boolean {
  return [...y.tables.values()].some((t) => t !== null);
}

/** The output of all years; throws ToolInputError for a single year without tables. */
export function shape(p: Plan, years: readonly YearTables[], thisYear: number): Record<string, unknown> {
  if (p.range && !years.some(hasTable)) throw noTables(years[0] as YearTables, p, thisYear);
  checkArtikel(p, years);
  const outs = years.map((y) => shapeYear(y, p, thisYear));
  const notes = [...generalNotes(p), ...renamedNote(outs), ...outs.flatMap((o) => o.notes)];
  const all = p.level === "hoofdstuk" && p.hoofdstuk === undefined;
  let meer = 0;
  const rijen: Record<string, unknown>[] = [];
  for (const o of outs) {
    const shown = all ? o.rows : o.rows.slice(0, p.top);
    meer += o.rows.length - shown.length;
    for (const r of shown) rijen.push(rowOf(r, p, p.range ? o.jaar : undefined));
  }
  const chapter = outs.find((o) => o.chapter)?.chapter;
  const single = outs[0] as YearOut;
  return {
    bron: years.flatMap((y) => p.fasen.filter((f) => y.tables.get(f) != null).map((f) => budgetUrl(y.jaar, f, chapter?.code ?? null))),
    ...yearsLabel(p),
    fase: legend(p),
    vuo: VUO_LEGEND[p.vuo] ?? p.vuo,
    eenheid: EENHEID,
    ...(chapter ? { hoofdstuk: chapter } : {}),
    ...(p.artikel === undefined ? {} : { artikel: p.artikel }),
    niveau: p.level,
    ...(p.hoofdstuk === undefined || p.range ? {} : { totaal: totalOf(totals(single.rows), p) }),
    rijen,
    ...(meer > 0 ? { meer } : {}),
    notes,
  };
}

export const rijksfinBudget = Effect.fn("rijksfin.budget")(function* (input: BudgetInput): Effect.fn.Return<Record<string, unknown>, RfError | ToolInputError, Upstream | Cache> {
  const thisYear = Number(dayAt(yield* Clock.currentTimeMillis).slice(0, 4));
  const p = yield* fromPure(() => plan(input, thisYear));
  const chapter = yield* resolveChapter(p, thisYear);
  const years = yield* fetchYears(p, chapter?.code ?? null);
  // from here on the hoofdstuk is its code, so notes and errors name what was looked up
  return yield* fromPure(() => shape({ ...p, hoofdstuk: chapter?.code }, years, thisYear));
});
