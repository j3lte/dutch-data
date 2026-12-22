/** kiesraad_municipalities: every gemeente of one election, ranked. */
import { Effect } from "effect";
import { inputError, type ToolInputError, fromPure } from "../../core/errors.ts";
import { share } from "../../lib/numbers.ts";
import { chartFinder, reference } from "./area.ts";
import { fetchChart, fetchCsv, fetchPostal, fetchRegion, type ChartRow, type CsvGemeente, type KiesraadFn } from "./client.ts";
import { hasGemeenten, pageUrl, resolveElection, SOORT_NAMES, type Resolved } from "./elections.ts";
import { matchLists, unnumbered } from "./parties.ts";
import { pickRegion } from "./regions.ts";
import { head, ran, type Head } from "./results.ts";
import { addNumbered, CREDIT, listNotes, numberedNote, turnoutNote, twiceNotes, underParty } from "./shape.ts";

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
/** Ties named one by one. */
const MAX_TIES = 5;

const COUNT_NOTE = "grootsteLijsten counts per list name as on the ballot: one party can appear under several names.";

interface Winner {
  row: WinnerRow;
  /** The lists with the most votes: more than one on a tie. */
  top: readonly string[];
}

function countBiggest(winners: readonly Winner[]): ListCount[] {
  const by = new Map<string, number>();
  for (const { top } of winners) for (const name of top) by.set(name, (by.get(name) ?? 0) + 1);
  return [...by].map(([lijst, gemeenten]) => ({ lijst, gemeenten })).sort((a, b) => b.gemeenten - a.gemeenten);
}

/** `"A", "B" and "C"`. */
function listed(names: readonly string[]): string {
  const quoted = names.map((n) => `"${n}"`);
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}` : quoted.join();
}

function tieNotes(winners: readonly Winner[]): string[] {
  const tied = winners.filter((w) => w.top.length > 1);
  const named = tied.slice(0, MAX_TIES).map((w) => `${w.row.gemeente}: ${listed(w.top)} have the same votes.`);
  if (tied.length === 0) return [];
  const rest = tied.length - named.length;
  return [...named, ...(rest > 0 ? [`${rest} more ${rest === 1 ? "gemeente has" : "gemeenten have"} a tie.`] : []), "A tie counts for each list in grootsteLijsten and grootste finds it by either."];
}

interface Biggest {
  rows: WinnerRow[];
  counted: ListCount[];
  notes: string[];
  /** The lists of the party asked for that are the biggest somewhere. */
  kept: string[];
}

/** Where an answer without rows looked: the provincie, and the election's lists in it (none known: a referendum). */
interface Area {
  provincie?: string | undefined;
  lists: readonly string[];
}

/** Matched lists named for an empty answer. */
const MAX_RAN_THERE = 5;

/** `N gemeenten where "X" is the biggest list.`; an empty answer also says whether the party ran there at all. */
function keptNote(party: string, kept: number, area: Area, matched: ReadonlySet<string>): string {
  const where = area.provincie === undefined ? "" : ` in ${area.provincie}`;
  const note = `${kept} ${kept === 1 ? "gemeente" : "gemeenten"}${where} where "${party}" is the biggest list.`;
  if (kept > 0 || area.lists.length === 0) return note;
  const there = area.lists.filter((name) => matched.has(name));
  if (there.length === 0) return `${note} No list of it ran there.`;
  const rest = there.length - MAX_RAN_THERE;
  return `${note} Its lists that ran${where === "" ? "" : " there"}: ${there.slice(0, MAX_RAN_THERE).join("; ")}${rest > 0 ? `; and ${rest} more` : ""}.`;
}

/**
 * The gemeenten whose biggest list is one of `party`'s, and the count over all of them. A party is matched against
 * `names`, every list of the election, so that a name nobody has is an error and not an empty answer.
 */
function whereBiggest(winners: readonly Winner[], party: string | undefined, names: readonly string[], r: Resolved, area: Area): Biggest | ToolInputError {
  const all = countBiggest(winners);
  const shown = all.slice(0, MAX_COUNTED);
  const matched = party === undefined ? undefined : new Set(matchLists(party, names, Number(r.election.datum.slice(0, 4))));
  if (matched?.size === 0) return inputError(`no list "${party}" in ${r.election.code}`, ran(party as string, [...names]));
  // the party asked for is in the count, also when it falls outside the first ones
  const counted = [...shown, ...all.filter((c) => matched?.has(c.lijst) === true && !shown.includes(c))];
  const rest = all.length - counted.length;
  const rows = matched === undefined ? winners.map((w) => w.row) : winners.flatMap((w) => keptRow(w, matched));
  const notes = [
    COUNT_NOTE,
    ...(rest > 0 ? [`grootsteLijsten: ${rest} more ${rest === 1 ? "list is" : "lists are"} the biggest somewhere; grootste finds one.`] : []),
    ...tieNotes(winners),
    ...(matched === undefined ? [] : [keptNote(party as string, rows.length, area, matched)]),
  ];
  const kept = matched === undefined ? [] : [...new Set(rows.flatMap((w) => w.grootste ?? []))];
  return { rows, counted, notes, kept };
}

/** The row under the list that was asked for, when the gemeente is kept. */
function keptRow(w: Winner, matched: ReadonlySet<string>): WinnerRow[] {
  const own = w.top.find((name) => matched.has(name));
  return own === undefined ? [] : [{ ...w.row, grootste: own }];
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

function partyRows(csv: readonly CsvGemeente[], party: string, year: number): { rows: PartyRow[]; names: Set<string>; without: number; all: string[]; added: Added } {
  const all = new Set<string>();
  for (const g of csv) for (const l of g.lijsten) all.add(l.naam);
  // matched once over all names, not per gemeente
  const names = new Set(matchLists(party, [...all], year));
  const rows: PartyRow[] = [];
  let without = 0;
  const added: Added = new Map();
  for (const g of csv) {
    let total = 0;
    for (const l of g.lijsten) total += l.stemmen;
    const own = g.lijsten.filter((l) => names.has(l.naam));
    if (own.length === 0) without++;
    const summed = addNumbered(own.map((l) => ({ gemeente: g.naam, code: g.code, lijst: l.naam, stemmen: l.stemmen, procent: share(l.stemmen, total, 2), zetels: l.zetels })));
    for (const row of summed.rows) rows.push(row);
    collect(added, summed.added);
  }
  return { rows, names, without, all: [...all], added };
}

/** The parties that ran under two or more numbers somewhere in the election: "CHU 1" and "CHU 2". */
function numberedBases(csv: readonly CsvGemeente[]): NumberedBases {
  const numbered = new Map<string, Set<string>>();
  for (const g of csv) {
    for (const { naam } of g.lijsten) {
      const base = unnumbered(naam);
      if (base === naam) continue;
      const names = numbered.get(base);
      if (names) names.add(naam);
      else numbered.set(base, new Set([naam]));
    }
  }
  return new Map([...numbered].filter(([, names]) => names.size > 1));
}

type Added = Map<string, Set<string>>;
/** Per party with several numbers in the election: its lists' names. */
type NumberedBases = ReadonlyMap<string, ReadonlySet<string>>;

function collect(into: Added, added: ReadonlyMap<string, readonly string[]>): void {
  for (const [base, names] of added) into.set(base, new Set([...(into.get(base) ?? []), ...names]));
}

/** One note per party, with all its numbers in the election. */
function addedNotes(added: Added, bases: NumberedBases): string[] {
  return [...added].map(([base, names]) => numberedNote(base, new Set([...(bases.get(base) ?? []), ...names])));
}

/** The biggest list(s) of one gemeente, the numbered lists of a party added first; none when no vote was counted. */
function biggestOf(g: CsvGemeente, bases: NumberedBases) {
  const summed = addNumbered(g.lijsten.map((l) => ({ lijst: l.naam, stemmen: l.stemmen, procent: null, zetels: null })), bases);
  let total = 0;
  let most = 0;
  for (const l of summed.rows) {
    total += l.stemmen ?? 0;
    most = Math.max(most, l.stemmen ?? 0);
  }
  const top = most > 0 ? summed.rows.filter((l) => l.stemmen === most).map((l) => l.lijst) : [];
  // a list that stands alone under its party's name is named in the note too
  const added = new Map<string, readonly string[]>(summed.added);
  for (const { naam } of g.lijsten) if (underParty(naam, bases) !== naam) added.set(unnumbered(naam), [naam]);
  return { top, procent: top.length > 0 ? share(most, total, 2) : null, added };
}

function winnerRows(csv: readonly CsvGemeente[], chart: readonly ChartRow[], bases: NumberedBases): { winners: Winner[]; added: Added } {
  const find = chartFinder(chart);
  const added: Added = new Map();
  const winners = csv.map((g) => {
    const found = biggestOf(g, bases);
    collect(added, found.added);
    return { row: { gemeente: g.naam, code: g.code, grootste: found.top[0] ?? null, procent: found.procent, opkomstPct: find(g)?.opkomstPct ?? null }, top: found.top };
  });
  return { winners, added };
}

/** Every list name of the election, the numbers of a party in `bases` left off. */
function listNames(csv: readonly CsvGemeente[], bases: NumberedBases): string[] {
  return [...new Set(csv.flatMap((g) => g.lijsten.map((l) => underParty(l.naam, bases))))];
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
  /** The whole export, also under a provincie. */
  all: readonly CsvGemeente[];
  provincie?: string;
}

const scope = Effect.fn("kiesraad.scope")(function* (r: Resolved, input: MunicipalitiesInput): KiesraadFn<Scope> {
  const csv = yield* fetchCsv(r.election);
  if (input.provincie !== undefined) return { ...(yield* inProvince(r, input.provincie, csv)), all: csv };
  // a party ranking needs the export only, also one over the gemeenten where a list is the biggest
  return { csv, all: csv, chart: input.partij === undefined ? yield* chartOf(r) : undefined };
});

/** Referendum: the export is empty, the chart still has the biggest answer and the turnout; codes are borrowed. */
const chartOnly = Effect.fn("kiesraad.chartOnly")(function* (r: Resolved, chart: readonly ChartRow[]): KiesraadFn<Winner[]> {
  if (chart.length === 0) return [];
  const codes = new Map((yield* fetchCsv(reference(r.election))).map((g) => [g.ams, g.code]));
  return chart.map((c) => ({
    row: { gemeente: c.naam, code: c.code ?? codes.get(c.ams) ?? null, grootste: c.grootste, procent: null, opkomstPct: c.opkomstPct },
    top: c.grootste === null ? [] : [c.grootste],
  }));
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

/** The numbered lists behind the winners kept join those behind the rows: one note per party. */
function withKept(rows: Added, winners: Added | undefined, kept: readonly string[] | undefined): void {
  for (const [base, lists] of winners ?? []) if (kept?.includes(base)) collect(rows, new Map([[base, [...lists]]]));
}

const partyRanking = Effect.fn("kiesraad.partyRanking")(function* (r: Resolved, s: Scope, input: MunicipalitiesInput) {
  const party = input.partij as string;
  if (s.csv.length === 0) return yield* inputError(`no votes per gemeente for ${r.election.code}`, "Leave partij out for the biggest answer and turnout, or use kiesraad_results per gemeente.");
  const year = Number(r.election.datum.slice(0, 4));
  const bases = numberedBases(s.all);
  const all = listNames(s.all, bases);
  const winners = input.grootste === undefined ? undefined : winnerRows(s.csv, [], bases);
  const asked = input.grootste === undefined ? undefined : underParty(input.grootste, bases);
  const biggest = winners === undefined ? undefined : whereBiggest(winners.winners, asked, all, r, { provincie: s.provincie, lists: listNames(s.csv, bases) });
  if (biggest !== undefined && !("rows" in biggest)) return yield* biggest;
  const codes = new Set(biggest?.rows.map((w) => w.code));
  const found = partyRows(biggest ? s.csv.filter((g) => codes.has(g.code)) : s.csv, party, year);
  // under grootste the party may be nowhere in the gemeenten kept: only a name no list has is an error then
  if (found.rows.length === 0 && (biggest === undefined || matchLists(party, all, year).length === 0)) return yield* inputError(`no list "${party}" in ${r.election.code}`, ran(party, found.all));
  const names = [...new Set(found.rows.map((row) => row.lijst))];
  const rows = ranked(found.rows, (row) => row.procent, input.volgorde);
  const postal = postalNote(yield* fetchPostal(r.election), found.names);
  const shown = [...new Set([...names, ...(biggest?.kept ?? [])])];
  withKept(found.added, winners?.added, biggest?.kept);
  const notes = ["procent: share of the gemeente's votes. A gemeente without the list is not ranked.", ...addedNotes(found.added, bases), ...twiceIn(s.csv), ...postal, ...listNotes(r.election, shown, { national: false, asked: true })];
  const extra = { lijsten: names, zonderLijst: found.without, ...(biggest ? { grootsteLijsten: biggest.counted } : {}) };
  return output(r, s, input, rows, extra, [...notes, ...(biggest?.notes ?? [])]);
});

export const municipalities = Effect.fn("kiesraad.municipalities")(function* (input: MunicipalitiesInput): KiesraadFn<MunicipalitiesOutput> {
  const r = yield* fromPure(() => resolveElection(input.verkiezing));
  if (!hasGemeenten(r.election.soort)) return yield* inputError(`${SOORT_NAMES[r.election.soort]} has no results per gemeente`,  `Use kiesraad_results with ${r.election.soort === "EK" ? "provincie" : "openbaarLichaam"}.`);
  const s = yield* scope(r, input);
  if (input.partij !== undefined) return yield* partyRanking(r, s, input);
  const chart = s.chart ?? [];
  const bases = numberedBases(s.all);
  const found = s.csv.length > 0 ? winnerRows(s.csv, chart, bases) : { winners: yield* chartOnly(r, chart), added: new Map() as Added };
  if (found.winners.length === 0) return yield* inputError(`no overview per gemeente for ${r.election.code}`, "Use kiesraad_results with gemeente.");
  const postal = s.csv.length > 0 ? postalNote(yield* fetchPostal(r.election), new Set()) : [];
  // without an export (referendum) the answers are on the result page, which the chart already needed
  const names = s.all.length > 0 ? listNames(s.all, bases) : [...(yield* fetchRegion(r.election, undefined, r.live)).lijsten.map((l) => l.naam), ...found.winners.flatMap((w) => w.top)];
  const asked = input.grootste === undefined ? undefined : underParty(input.grootste, bases);
  const biggest = whereBiggest(found.winners, asked, [...new Set(names)], r, { provincie: s.provincie, lists: listNames(s.csv, bases) });
  if (!("rows" in biggest)) return yield* biggest;
  const sorted = ranked(biggest.rows, (row) => row.opkomstPct, input.volgorde);
  const notes = [
    "Sorted on turnout (whole %, as published; null where the election has none).",
    ...biggest.notes,
    ...addedNotes(found.added, bases),
    ...listNotes(r.election, biggest.kept, { national: false, asked: true }),
    ...turnoutNote(sorted.slice(0, input.top).map((w) => w.opkomstPct)),
    ...twiceIn(s.csv),
    ...postal,
  ];
  return output(r, s, input, sorted, { grootsteLijsten: biggest.counted }, notes);
});
