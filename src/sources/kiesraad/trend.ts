/** kiesraad_trend: one soort over the years in one region. */
import { Effect } from "effect";
import { inputError, ToolInputError, fromPure } from "../../core/errors.ts";
import { areaOf, areaResult, checkAreaInput, csvPlaces, elsewhere, fromCsv, type AreaResult, type Gebied } from "./area.ts";
import { fetchCsv, type CsvGemeente, type KiesraadFn } from "./client.ts";
import { ELECTIONS, hasExport, SOORT_NAMES, type Election, type Soort } from "./elections.ts";
import { matchLists, partyNames } from "./parties.ts";
import { doubleNote, pickGemeente, statedCode } from "./regions.ts";
import { addNumbered, CREDIT, ekNotes, listNotes, listRows, shareNote, twiceNotes, type ListOut } from "./shape.ts";

export interface TrendInput {
  soort: Soort;
  gemeente?: string | undefined;
  provincie?: string | undefined;
  openbaarLichaam?: string | undefined;
  partijen?: readonly string[] | undefined;
  van: number;
  tot?: number | undefined;
}

const MAX_ELECTIONS = 15;
/** Lists per election when no party is asked for. */
const TOP_LISTS = 8;
const CONCURRENCY = 4;

export interface TrendRow {
  verkiezing: string;
  datum: string;
  lijst: string;
  stemmen: number | null;
  procent: number | null;
  zetels: number | null;
  /** Eerste Kamer only. */
  gewogen?: number | null;
  gewogenPct?: number | null;
}

export interface TrendOutput {
  soort: string;
  gebied: Gebied;
  verkiezingen: { verkiezing: string; datum: string; opkomstPct: number | null; vraag?: string | null }[];
  rijen: TrendRow[];
  ontbreekt?: string[];
  geenLijst?: { verkiezing: string; partij: string }[];
  nietGetoond?: string[];
  toelichting?: string[];
  bron: string;
}

interface Point {
  election: Election;
  area: AreaResult;
}

interface Gathered {
  points: Point[];
  missing: Election[];
  /** Former gemeenten of the same name in the elections without this one. */
  former?: string[];
  /** Another gemeente of the name asked for, in the same years. */
  twins?: string[];
}

interface Absent {
  election: Election;
  problem: ToolInputError;
}

function inRange(e: Election, input: TrendInput): boolean {
  const year = Number(e.datum.slice(0, 4));
  return e.soort === input.soort && year >= input.van && (input.tot === undefined || year <= input.tot);
}

/** An election without this gemeente or openbaar lichaam counts as missing; anything else fails. */
const attempt = Effect.fn("kiesraad.trendPoint")(function* (election: Election, input: TrendInput): KiesraadFn<Point | Absent> {
  const where = { gemeente: input.gemeente, provincie: input.provincie, openbaarLichaam: input.openbaarLichaam };
  const area = areaResult(areaOf({ election, andere: [], live: false }), where);
  const optional = (input.gemeente ?? input.openbaarLichaam) !== undefined;
  return yield* area.pipe(
    Effect.map((a): Point | Absent => ({ election, area: a })),
    Effect.catchTag("ToolInputError", (problem) => (optional ? Effect.succeed({ election, problem }) : Effect.fail(problem))),
  );
});

const fromPages = Effect.fn("kiesraad.trendPages")(function* (elections: readonly Election[], input: TrendInput): KiesraadFn<Gathered> {
  const all = yield* Effect.forEach(elections, (e) => attempt(e, input), { concurrency: CONCURRENCY });
  const out: Gathered = { points: [], missing: [] };
  for (const x of all) {
    if ("area" in x) out.points.push(x);
    else out.missing.push(x.election);
  }
  // nowhere found: a wrong name, so say what the newest election says about it
  const first = all[0];
  if (out.points.length === 0 && first && "problem" in first) return yield* first.problem;
  return out;
});

interface Export {
  election: Election;
  csv: CsvGemeente[];
}

const exportsOf = Effect.fn("kiesraad.trendExports")(function* (elections: readonly Election[]): KiesraadFn<Export[]> {
  return yield* Effect.forEach(elections, (election) => Effect.map(fetchCsv(election), (csv) => ({ election, csv })), { concurrency: CONCURRENCY });
});

/** The GM code meant: stated, else what the newest export that knows the name says. */
const gemeenteCode = Effect.fn("kiesraad.trendGemeente")(function* (input: string, exports: readonly Export[]): KiesraadFn<string> {
  const stated = statedCode(input);
  if (stated !== undefined) return stated;
  for (const { csv } of exports) {
    const hit = yield* fromPure(() => pickGemeente(input, csvPlaces(csv)));
    if (hit) return hit.code;
  }
  return yield* inputError(`unknown gemeente "${input}"`, elsewhere(input) ?? "No election in this period has it; try an earlier van, or the CBS code.");
});

/** A gemeente from one CSV per election, which every other gemeente question reuses. */
const fromExports = Effect.fn("kiesraad.trendCsv")(function* (general: readonly Election[], input: TrendInput): KiesraadFn<Gathered> {
  const exports = yield* exportsOf(general);
  const code = yield* gemeenteCode(input.gemeente as string, exports);
  // a gemeente that merged voted in a herindelingsverkiezing of its own
  const own = ELECTIONS.filter((e) => e.subtype !== null && inRange(e, input) && e.gemeenten.includes(code));
  const out: Gathered = { points: [], missing: [] };
  const lacking: CsvGemeente[] = [];
  let naam: string | undefined;
  for (const { election, csv } of [...exports, ...(yield* exportsOf(own))]) {
    const hit = csv.find((g) => g.code === code);
    if (hit) {
      naam ??= hit.naam;
      out.points.push({ election, area: fromCsv(election, hit) });
    } else {
      out.missing.push(election);
      lacking.push(...csv);
    }
  }
  const oldest = Math.min(...out.points.map((x) => Number(x.election.datum.slice(0, 4))));
  out.twins = doubleNote(input.gemeente as string, code, oldest);
  // "Sluis-Aardenburg" before there was a Sluis of this code
  out.former = [...new Set(lacking.filter((g) => g.naam === naam || g.naam.startsWith(`${naam}-`)).map((g) => `${g.code} (${g.naam})`))];
  if (out.points.length === 0) return yield* inputError(`no results for "${input.gemeente}"`, "No election in this period has it; try an earlier van.");
  return out;
});

function gather(elections: readonly Election[], input: TrendInput) {
  return input.gemeente !== undefined && hasExport(input.soort) ? fromExports(elections, input) : fromPages(elections, input);
}

/** The lists shown for one election: those of the parties asked for, else the biggest. */
function select(rows: readonly ListOut[], partijen: readonly string[] | undefined, year: number): { rows: ListOut[]; none: string[] } {
  if (partijen === undefined) return { rows: rows.slice(0, TOP_LISTS), none: [] };
  const names = rows.map((r) => r.lijst);
  const wanted = new Set<string>();
  const none: string[] = [];
  for (const partij of partijen) {
    const hits = matchLists(partij, names, year);
    if (hits.length === 0) none.push(partij);
    for (const hit of hits) wanted.add(hit);
  }
  return { rows: rows.filter((r) => wanted.has(r.lijst)), none };
}

/** A joint list asked for where its parties ran alone: their own lists. */
function alone(code: string, partij: string, names: readonly string[], year: number): string[] {
  const parties = partyNames(partij);
  if (parties.length < 2) return [];
  const own = parties.flatMap((party) => matchLists(party, names, year));
  if (own.length === 0) return [];
  const listed = [...new Set(own)].map((name) => `"${name}"`).join(", ");
  return [`${code}: no list of ${partij} together; on their own: ${listed}.`];
}

interface Table {
  rijen: TrendRow[];
  geenLijst: { verkiezing: string; partij: string }[];
  seen: Set<string>;
  shown: { election: Election; rows: ListOut[] }[];
  /** Notes on what procent is of and on lists added or left out. */
  shares: string[];
}

function table(points: readonly Point[], input: TrendInput): Table {
  const out: Table = { rijen: [], geenLijst: [], seen: new Set(), shown: [], shares: [] };
  const all: string[] = [];
  for (const { election, area } of points) {
    const lists = listRows(election, area.lijsten);
    out.shares.push(...shareNote(election.code, area.lijsten, area.opkomst?.geldig ?? null));
    for (const l of lists) all.push(l.lijst);
    const picked = select(lists, input.partijen, Number(election.datum.slice(0, 4)));
    for (const partij of picked.none) {
      out.geenLijst.push({ verkiezing: election.code, partij });
      out.shares.push(...alone(election.code, partij, lists.map((l) => l.lijst), Number(election.datum.slice(0, 4))));
    }
    out.shares.push(...twiceNotes(election.code, area.twice));
    out.shown.push({ election, rows: picked.rows });
    for (const r of picked.rows) out.seen.add(r.lijst);
    const summed = addNumbered(picked.rows);
    out.shares.push(...summed.notes.map((note) => `${election.code}: ${note}`));
    for (const r of summed.rows) {
      const weighted = election.soort === "EK" ? { gewogen: r.gewogen ?? null, gewogenPct: r.gewogenPct ?? null } : {};
      out.rijen.push({ verkiezing: election.code, datum: election.datum, lijst: r.lijst, stemmen: r.stemmen, procent: r.procent, zetels: r.zetels, ...weighted });
    }
  }
  if (input.partijen !== undefined && out.rijen.length === 0 && points.length > 0) {
    throw new ToolInputError({ message: `no list matches ${input.partijen.join(", ")}`, hint: `Lists that ran: ${[...new Set(all)].slice(0, 60).join("; ")}.` });
  }
  return out;
}

function notes(gathered: Gathered, input: TrendInput, found: Table): string[] {
  const first = gathered.points[0]?.election;
  const national = (input.gemeente ?? input.provincie ?? input.openbaarLichaam) === undefined;
  const shown = { national, asked: input.partijen !== undefined, seats: found.rijen.some((r) => r.zetels !== null) };
  const out = first ? listNotes(first, [...found.seen], shown) : [];
  out.push(...ekNotes(found.shown), ...found.shares);
  if (input.partijen === undefined) out.push(`The ${TOP_LISTS} biggest lists per election; name partijen for others.`);
  const former = input.gemeente === undefined ? "" : " A former gemeente has its own name and code.";
  if (gathered.missing.length > 0) out.push(`ontbreekt: elections without this place.${former}`);
  if (gathered.former?.length) out.push(`Some of those have a former gemeente with this name, not joined here: ${gathered.former.join(", ")}. Ask for it by code.`);
  out.push(...(gathered.twins ?? []));
  if (input.gemeente !== undefined && hasExport(input.soort)) out.push("Per gemeente no turnout here: kiesraad_results gives it per election.");
  return out;
}

function output(gathered: Gathered, input: TrendInput, left: readonly Election[]): TrendOutput {
  const points = [...gathered.points].sort((a, b) => a.election.datum.localeCompare(b.election.datum));
  const found = table(points, input);
  const { rijen, geenLijst } = found;
  const latest = points.at(-1)?.area.gebied ?? { type: "land" as const, naam: "Nederland" };
  const note = notes({ ...gathered, points }, input, found);
  return {
    soort: SOORT_NAMES[input.soort],
    gebied: latest,
    verkiezingen: points.map((p) => ({
      verkiezing: p.election.code,
      datum: p.election.datum,
      opkomstPct: p.area.opkomst?.opkomstPct ?? null,
      ...(input.soort === "NR" ? { vraag: p.area.vraag } : {}),
    })),
    rijen,
    ...(gathered.missing.length > 0 ? { ontbreekt: gathered.missing.map((e) => e.code).sort() } : {}),
    ...(geenLijst.length > 0 ? { geenLijst } : {}),
    ...(left.length > 0 ? { nietGetoond: left.map((e) => e.code) } : {}),
    ...(note.length > 0 ? { toelichting: note } : {}),
    bron: `https://www.verkiezingsuitslagen.nl (${CREDIT})`,
  };
}

export const trend = Effect.fn("kiesraad.trend")(function* (input: TrendInput): KiesraadFn<TrendOutput> {
  const all = ELECTIONS.filter((e) => e.subtype === null && inRange(e, input));
  const newest = all[0];
  if (!newest) return yield* inputError(`no ${SOORT_NAMES[input.soort]} election in that period`, "Widen van and tot; see kiesraad_elections.");
  const problem = checkAreaInput(newest, { gemeente: input.gemeente, provincie: input.provincie, openbaarLichaam: input.openbaarLichaam });
  if (problem) return yield* problem;
  if ((input.soort === "ER" || input.soort === "KC") && (input.gemeente ?? input.openbaarLichaam) === undefined) {
    const bodies = `Bonaire, Saba or Sint Eustatius${input.soort === "KC" ? " (or Niet-ingezetenen)" : ""}`;
    return yield* inputError(`${SOORT_NAMES[input.soort]} has no national result`, `Give openbaarLichaam: ${bodies}.`);
  }
  const gathered = yield* gather(all.slice(0, MAX_ELECTIONS), input);
  return yield* fromPure(() => output(gathered, input, all.slice(MAX_ELECTIONS)));
});
