/** kiesraad_municipalities: every gemeente of one election, ranked. */
import { Effect } from "effect";
import { inputError, type ToolInputError, fromPure } from "../../core/errors.ts";
import { share } from "../../lib/numbers.ts";
import { chartFinder, reference } from "./area.ts";
import { fetchChart, fetchCsv, fetchPostal, fetchRegion, type ChartRow, type CsvGemeente, type KiesraadFn } from "./client.ts";
import { hasGemeenten, pageUrl, resolveElection, SOORT_NAMES, type Resolved } from "./elections.ts";
import { matchLists } from "./parties.ts";
import { pickRegion } from "./regions.ts";
import { head, ran, type Head } from "./results.ts";
import { addNumbered, CREDIT, listNotes, turnoutNote, twiceNotes } from "./shape.ts";

export interface MunicipalitiesInput {
  verkiezing?: string | undefined;
  partij?: string | undefined;
  grootste?: string | undefined;
  provincie?: string | undefined;
  volgorde: "hoog" | "laag";
  top: number;
}

interface PartyRow {
  gemeente: string;
  code: string | null;
  lijst: string;
  stemmen: number;
  procent: number | null;
  zetels: number | null;
}

interface WinnerRow {
  gemeente: string;
  code: string | null;
  grootste: string | null;
  procent: number | null;
  opkomstPct: number | null;
}

export interface MunicipalitiesOutput extends Head {
  provincie?: string;
  lijsten?: string[];
  aantalGemeenten: number;
  zonderLijst?: number;
  /** In how many gemeenten each list is the biggest, most first; over all gemeenten, not the rows shown. */
  grootsteLijsten?: ListCount[];
  gemeenten: (PartyRow | WinnerRow)[];
  toelichting?: string[];
  url: string;
  bron: string;
}

interface ListCount {
  lijst: string;
  gemeenten: number;
}

/** Lists named in the count: gemeenteraad elections have hundreds of local ones. */
const MAX_COUNTED = 10;

function countBiggest(rows: readonly WinnerRow[]): { counted: ListCount[]; notes: string[] } {
  const by = new Map<string, number>();
  for (const { grootste } of rows) if (grootste !== null) by.set(grootste, (by.get(grootste) ?? 0) + 1);
  const all = [...by].map(([lijst, gemeenten]) => ({ lijst, gemeenten })).sort((a, b) => b.gemeenten - a.gemeenten);
  const rest = all.length - MAX_COUNTED;
  return { counted: all.slice(0, MAX_COUNTED), notes: rest > 0 ? [`grootsteLijsten: ${rest} more lists are the biggest somewhere; grootste finds one.`] : [] };
}

/** The gemeenten whose biggest list is one of `party`'s, and the count over all of them. */
function whereBiggest(rows: readonly WinnerRow[], party: string | undefined, r: Resolved) {
  const { counted, notes } = countBiggest(rows);
  if (party === undefined) return { rows: [...rows], counted, notes };
  const all = [...new Set(rows.flatMap((w) => w.grootste ?? []))];
  const names = new Set(matchLists(party, all, Number(r.election.datum.slice(0, 4))));
  const kept = rows.filter((w) => w.grootste !== null && names.has(w.grootste));
  const own = countBiggest(kept).counted;
  // the party asked for is in the count, also when it falls outside the first ones
  const extra = own.filter((c) => !counted.some((x) => x.lijst === c.lijst));
  return { rows: kept, counted: [...counted, ...extra], notes: [...notes, `${kept.length} gemeenten where "${party}" is the biggest list.`] };
}

/** Nulls last, whichever way the rows are sorted. */
function ranked<T>(rows: T[], value: (row: T) => number | null, volgorde: "hoog" | "laag"): T[] {
  const sign = volgorde === "hoog" ? -1 : 1;
  return rows.sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return sign * (x - y);
  });
}

function partyRows(csv: readonly CsvGemeente[], party: string, year: number): { rows: PartyRow[]; names: Set<string>; without: number; all: string[]; numbered: Set<string> } {
  const all = new Set<string>();
  for (const g of csv) for (const l of g.lijsten) all.add(l.naam);
  // matched once over all names, not per gemeente
  const names = new Set(matchLists(party, [...all], year));
  const rows: PartyRow[] = [];
  let without = 0;
  const numbered = new Set<string>();
  for (const g of csv) {
    let total = 0;
    for (const l of g.lijsten) total += l.stemmen;
    const own = g.lijsten.filter((l) => names.has(l.naam));
    if (own.length === 0) without++;
    const summed = addNumbered(own.map((l) => ({ gemeente: g.naam, code: g.code, lijst: l.naam, stemmen: l.stemmen, procent: share(l.stemmen, total, 2), zetels: l.zetels })));
    for (const row of summed.rows) rows.push(row);
    for (const note of summed.notes) numbered.add(note);
  }
  return { rows, names, without, all: [...all], numbered };
}

function winnerRows(csv: readonly CsvGemeente[], chart: readonly ChartRow[]): WinnerRow[] {
  const find = chartFinder(chart);
  return csv.map((g) => {
    let total = 0;
    for (const l of g.lijsten) total += l.stemmen;
    const first = g.lijsten[0];
    return { gemeente: g.naam, code: g.code, grootste: first?.naam ?? null, procent: first ? share(first.stemmen, total, 2) : null, opkomstPct: find(g)?.opkomstPct ?? null };
  });
}

/** The gemeenten of a provincie: the ids its result page lists, joined to the export through the chart. */
const inProvince = Effect.fn("kiesraad.inProvince")(function* (r: Resolved, name: string, csv: readonly CsvGemeente[]) {
  const root = yield* fetchRegion(r.election, undefined, r.live);
  const region = yield* fromPure(() => pickRegion("provincie", name, root.regios.Provincie));
  const page = yield* fetchRegion(r.election, region.id, r.live);
  const chart = yield* fetchChart(r.election, root.stemmingId);
  const ids = new Set(page.regios.Gemeente.map((g) => g.id));
  const find = chartFinder(chart);
  return {
    provincie: region.naam,
    chart: chart.filter((c) => ids.has(c.id)),
    csv: csv.filter((g) => {
      const row = find(g);
      return row !== undefined && ids.has(row.id);
    }),
  };
});

const chartOf = Effect.fn("kiesraad.chartOf")(function* (r: Resolved) {
  const root = yield* fetchRegion(r.election, undefined, r.live);
  return yield* fetchChart(r.election, root.stemmingId);
});

interface Scope {
  csv: readonly CsvGemeente[];
  chart: readonly ChartRow[] | undefined;
  provincie?: string;
}

const scope = Effect.fn("kiesraad.scope")(function* (r: Resolved, input: MunicipalitiesInput): KiesraadFn<Scope> {
  const csv = yield* fetchCsv(r.election);
  if (input.provincie !== undefined) return yield* inProvince(r, input.provincie, csv);
  // a party ranking needs the export only, also one over the gemeenten where a list is the biggest
  return { csv, chart: input.partij === undefined ? yield* chartOf(r) : undefined };
});

/** Referendum: the export is empty, the chart still has the biggest answer and the turnout; codes are borrowed. */
const chartOnly = Effect.fn("kiesraad.chartOnly")(function* (r: Resolved, chart: readonly ChartRow[]): KiesraadFn<WinnerRow[]> {
  if (chart.length === 0) return [];
  const codes = new Map((yield* fetchCsv(reference(r.election))).map((g) => [g.ams, g.code]));
  return chart.map((c) => ({ gemeente: c.naam, code: c.code ?? codes.get(c.ams) ?? null, grootste: c.grootste, procent: null, opkomstPct: c.opkomstPct }));
});

function output(r: Resolved, s: Scope, input: MunicipalitiesInput, rows: (PartyRow | WinnerRow)[], extra: Partial<MunicipalitiesOutput>, notes: string[]): MunicipalitiesOutput {
  return {
    ...head(r),
    ...(s.provincie === undefined ? {} : { provincie: s.provincie }),
    aantalGemeenten: s.csv.length || (s.chart?.length ?? 0),
    ...extra,
    gemeenten: rows.slice(0, input.top),
    ...(notes.length > 0 ? { toelichting: notes } : {}),
    url: pageUrl(r.election.code),
    bron: CREDIT,
  };
}

/** The postal votes the ranking leaves out. */
function postalNote(postal: readonly CsvGemeente[], lists: ReadonlySet<string>): string[] {
  return postal.map((g) => {
    let total = 0;
    let own = 0;
    for (const l of g.lijsten) {
      total += l.stemmen;
      if (lists.has(l.naam)) own += l.stemmen;
    }
    return `${g.naam} is no gemeente, so not ranked: ${total} votes${lists.size > 0 ? `, ${own} of them for the lists asked for` : ""}.`;
  });
}

function twiceIn(csv: readonly CsvGemeente[]): string[] {
  return csv.flatMap((g) => twiceNotes(g.naam, g.twice));
}

const partyRanking = Effect.fn("kiesraad.partyRanking")(function* (r: Resolved, s: Scope, input: MunicipalitiesInput) {
  const party = input.partij as string;
  if (s.csv.length === 0) return yield* inputError(`no votes per gemeente for ${r.election.code}`, "Leave partij out for the biggest answer and turnout, or use kiesraad_results per gemeente.");
  const biggest = input.grootste === undefined ? undefined : whereBiggest(winnerRows(s.csv, []), input.grootste, r);
  const codes = new Set(biggest?.rows.map((w) => w.code));
  const found = partyRows(biggest ? s.csv.filter((g) => codes.has(g.code)) : s.csv, party, Number(r.election.datum.slice(0, 4)));
  if (found.rows.length === 0 && biggest?.rows.length !== 0) return yield* inputError(`no list "${party}" in ${r.election.code}`, ran(party, found.all));
  const names = [...new Set(found.rows.map((row) => row.lijst))];
  const rows = ranked(found.rows, (row) => row.procent, input.volgorde);
  const postal = postalNote(yield* fetchPostal(r.election), found.names);
  const shape = { national: false, asked: true };
  const notes = ["procent: share of the gemeente's votes. A gemeente without the list is not ranked.", ...found.numbered, ...twiceIn(s.csv), ...postal, ...listNotes(r.election, names, shape)];
  const extra = { lijsten: names, zonderLijst: found.without, ...(biggest ? { grootsteLijsten: biggest.counted } : {}) };
  return output(r, s, input, rows, extra, [...notes, ...(biggest?.notes ?? [])]);
});

export const municipalities = Effect.fn("kiesraad.municipalities")(function* (input: MunicipalitiesInput): KiesraadFn<MunicipalitiesOutput> {
  const r = yield* fromPure(() => resolveElection(input.verkiezing));
  if (!hasGemeenten(r.election.soort)) return yield* inputError(`${SOORT_NAMES[r.election.soort]} has no results per gemeente`,  `Use kiesraad_results with ${r.election.soort === "EK" ? "provincie" : "openbaarLichaam"}.`);
  const s = yield* scope(r, input);
  if (input.partij !== undefined) return yield* partyRanking(r, s, input);
  const chart = s.chart ?? [];
  const rows = s.csv.length > 0 ? winnerRows(s.csv, chart) : yield* chartOnly(r, chart);
  if (rows.length === 0) return yield* inputError(`no overview per gemeente for ${r.election.code}`, "Use kiesraad_results with gemeente.");
  const postal = s.csv.length > 0 ? postalNote(yield* fetchPostal(r.election), new Set()) : [];
  const biggest = whereBiggest(rows, input.grootste, r);
  const sorted = ranked(biggest.rows, (row) => row.opkomstPct, input.volgorde);
  const notes = [
    "Sorted on turnout (whole %, as published; null where the election has none).",
    ...biggest.notes,
    ...turnoutNote(sorted.slice(0, input.top).map((w) => w.opkomstPct)),
    ...twiceIn(s.csv),
    ...postal,
  ];
  return output(r, s, input, sorted, { grootsteLijsten: biggest.counted }, notes);
});
