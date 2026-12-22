/**
 * One election in one region: which region the input means, and its result. A gemeente is looked up in the
 * election's own CSV (names and codes as they were then), then in the chart route for the region id; the elections
 * without a CSV (referendum, kiescollege) borrow the names of another one or the national result's list.
 */
import { Effect } from "effect";
import { inputError, type ToolInputError, fromPure } from "../../core/errors.ts";
import { closest, fold } from "../../lib/closest.ts";
import { fetchChart, fetchCsv, fetchRegion, type ChartRow, type CsvGemeente, type KiesraadFn, type ListRow, type RegionData, type Twice } from "./client.ts";
import { ELECTIONS, hasGemeenten, MISSING_RESULTS, pageUrl, SOORT_NAMES, type Election, type Resolved, type Soort } from "./elections.ts";
import { doubleNote, indexPlaces, pickGemeente, pickRegion, statedCode, type Place, type Places, type Region } from "./regions.ts";

export interface AreaInput {
  provincie?: string | undefined;
  gemeente?: string | undefined;
  waterschap?: string | undefined;
  openbaarLichaam?: string | undefined;
}

export interface Gebied {
  type: "land" | "provincie" | "gemeente" | "waterschap" | "openbaar lichaam" | "niet-ingezetenen";
  naam: string;
  /** GM code of a gemeente, where the election has one. */
  code?: string;
  waterschap?: string;
}

export interface Turnout {
  kiesgerechtigden: number | null;
  opkomstPct: number | null;
  uitgebracht: number | null;
  geldig: number | null;
  blanco: number | null;
  ongeldig: number | null;
}

export interface AreaResult {
  gebied: Gebied;
  url: string;
  /** Null for a result taken from the CSV, which has no region id and no turnout. */
  regionId: number | null;
  opkomst: Turnout | null;
  lijsten: ListRow[];
  /** Rows written twice. */
  twice?: Twice[];
  vraag: string | null;
  opmerking: string | null;
  notes: string[];
}

export interface Area {
  election: Election;
  live: boolean;
}

export function areaOf(r: Resolved): Area {
  return { election: r.election, live: r.live };
}

function turnout(d: RegionData): Turnout {
  return { kiesgerechtigden: d.kiesgerechtigden, opkomstPct: d.opkomstPct, uitgebracht: d.opkomst, geldig: d.geldig, blanco: d.blanco, ongeldig: d.ongeldig };
}

/** As the export is read: a second row of a list with the same votes is the same row again. */
function onceEach(election: Election, lists: readonly ListRow[]): { lijsten: ListRow[]; twice?: Twice[] } {
  if (election.soort === "WS") return { lijsten: [...lists] };
  const seen = new Set<string>();
  const twice: Twice[] = [];
  const lijsten = lists.filter((l) => {
    const stemmen = l.stemmen ?? 0;
    const key = `${l.naam}\n${stemmen}`;
    if (stemmen === 0 || !seen.has(key)) return seen.add(key);
    twice.push({ naam: l.naam, stemmen });
    return false;
  });
  return { lijsten, ...(twice.length > 0 ? { twice } : {}) };
}

/** The areas that are a body of this kind of election themselves. */
const BODIES: Partial<Record<Soort, readonly Gebied["type"][]>> = {
  PS: ["provincie"],
  GR: ["gemeente"],
  WS: ["waterschap"],
  ER: ["openbaar lichaam"],
  KC: ["openbaar lichaam", "niet-ingezetenen"],
};

/**
 * A lower region page repeats the seats of the whole body, which are not that area's. The national page stays: for
 * GR, PS and WS it adds the bodies up, and `listNotes` says so.
 */
function ownSeats(soort: Soort, gebied: Gebied, lists: ListRow[]): ListRow[] {
  if (gebied.type === "land" || BODIES[soort]?.includes(gebied.type)) return lists;
  return lists.map((l) => ({ ...l, zetels: null }));
}

function fromRegion(election: Election, gebied: Gebied, d: RegionData, national: boolean): AreaResult {
  return {
    gebied,
    url: pageUrl(election.code, national ? undefined : d.stemregioId),
    regionId: d.stemregioId,
    opkomst: turnout(d),
    ...onceEach(election, ownSeats(election.soort, gebied, d.lijsten)),
    vraag: d.vraag,
    opmerking: d.opmerking,
    notes: [],
  };
}

const CSV_NOTE = "Votes from the per-gemeente export: no turnout, blank or invalid count.";

export function fromCsv(election: Election, g: CsvGemeente): AreaResult {
  return {
    gebied: { type: "gemeente", naam: g.naam, code: g.code },
    url: pageUrl(election.code),
    regionId: null,
    opkomst: null,
    lijsten: g.lijsten.map((l) => ({ id: 0, naam: l.naam, stemmen: l.stemmen, gewogen: null, zetels: l.zetels, kandidaten: false })),
    ...(g.twice === undefined ? {} : { twice: g.twice }),
    vraag: null,
    opmerking: null,
    notes: [CSV_NOTE],
  };
}

const CARIBBEAN = /bonaire|saba|eustatius/i;
const PROVINCES = new Set(["groningen", "friesland", "fryslan", "drenthe", "overijssel", "gelderland", "utrecht", "noordholland", "zuidholland", "zeeland", "noordbrabant", "brabant", "limburg", "flevoland"]);

/** For a name that is another kind of place: the parameter it goes in. */
export function elsewhere(input: string): string | undefined {
  if (CARIBBEAN.test(input)) return `${input} is an openbaar lichaam: give it as openbaarLichaam.`;
  if (PROVINCES.has(fold(input))) return `${input} is a provincie: give it as provincie.`;
  return undefined;
}

/** The code a name has today, for an election that did not have it under any. */
const codeToday = Effect.fn("kiesraad.codeToday")(function* (input: string, election: Election): KiesraadFn<string | undefined> {
  const stated = statedCode(input);
  if (stated !== undefined) return stated;
  if (!ELECTIONS.some((e) => e.soort === election.soort && e.gemeenten.length > 0)) return undefined;
  const newest = ELECTIONS.find((e) => e.soort === election.soort && e.subtype === null) as Election;
  const csv = yield* fetchCsv(newest);
  return (yield* fromPure(() => pickGemeente(input, csvPlaces(csv))))?.code;
});

/** The error for a gemeente that is not in this election: its own election, else near names and former gemeenten. */
export const notInElection = Effect.fn("kiesraad.notInElection")(function* (input: string, election: Election, names: readonly string[]): KiesraadFn<never> {
  const message = `"${input}" has no results in ${election.code}`;
  const code = yield* codeToday(input, election);
  const special = code === undefined ? [] : ELECTIONS.filter((e) => e.soort === election.soort && e.gemeenten.includes(code)).map((e) => e.code);
  if (special.length > 0) return yield* inputError(message, `It voted on its own day, in: ${special.join(", ")}.`);
  // after the gemeenten: Groningen and Utrecht are provinciën too
  const other = elsewhere(input);
  if (other !== undefined) return yield* inputError(message, other);
  const near = closest(input, names);
  const hint = near.length > 0 ? `Did you mean: ${near.join(", ")}? ` : "";
  const why = MISSING_RESULTS[election.code] ?? "Names and codes are those of the election's day: a former gemeente has its own name, a newly merged one is missing from older elections.";
  return yield* inputError(message, `${hint}${why}`);
});

/** The general Tweede Kamer election nearest in time: whose gemeente names and codes a referendum can borrow. */
export function reference(election: Election): Election {
  const at = Date.parse(election.datum);
  const tk = ELECTIONS.filter((e) => e.soort === "TK");
  return tk.reduce((best, e) => (Math.abs(Date.parse(e.datum) - at) < Math.abs(Date.parse(best.datum) - at) ? e : best));
}

export function csvPlaces(csv: readonly CsvGemeente[]): Places<CsvGemeente> {
  return indexPlaces(csv);
}

/** The chart's rows, by GM code, Amsterdamse code and name. */
export function chartFinder(chart: readonly ChartRow[]): (g: { code: string; ams?: number | null; naam: string }) => ChartRow | undefined {
  const byCode = new Map<string, ChartRow>();
  const byAms = new Map<number, ChartRow>();
  const byName = new Map<string, ChartRow | null>();
  for (const row of chart) {
    if (row.code !== null) byCode.set(row.code, row);
    if (row.ams !== null) byAms.set(row.ams, row);
    byName.set(row.naam, byName.has(row.naam) ? null : row);
  }
  return (g) => byCode.get(g.code) ?? (g.ams == null ? undefined : byAms.get(g.ams)) ?? byName.get(g.naam) ?? undefined;
}

interface Named extends Place {
  ams?: number | null;
  /** Region id, where the lookup already has it. */
  id?: number;
}

/** The gemeente in an election without a CSV: names from the national result, else from a reference election. */
const borrowedGemeente = Effect.fn("kiesraad.borrowedGemeente")(function* (area: Area, input: string, root: RegionData): KiesraadFn<Named> {
  const { election } = area;
  if (election.soort === "NR") {
    const csv = yield* fetchCsv(reference(election));
    const hit = yield* fromPure(() => pickGemeente(input, csvPlaces(csv)));
    if (hit) return { code: hit.code, naam: hit.naam, ams: hit.ams };
  }
  const listed = indexPlaces<Named>(root.regios.Gemeente.map((r) => ({ code: "", naam: r.naam, id: r.id })));
  const hit = yield* fromPure(() => pickGemeente(input, listed));
  return hit ?? (yield* notInElection(input, election, root.regios.Gemeente.map((r) => r.naam)));
});

const findGemeente = Effect.fn("kiesraad.findGemeente")(function* (area: Area, input: string, root: RegionData): KiesraadFn<Named> {
  const csv = yield* fetchCsv(area.election);
  if (csv.length === 0) return yield* borrowedGemeente(area, input, root);
  const hit = yield* fromPure(() => pickGemeente(input, csvPlaces(csv)));
  if (hit) return { code: hit.code, naam: hit.naam, ams: hit.ams };
  return yield* notInElection(input, area.election, csv.map((g) => g.naam));
});

const gemeenteRegionId = Effect.fn("kiesraad.gemeenteRegionId")(function* (area: Area, g: Named, root: RegionData): KiesraadFn<number> {
  if (g.id !== undefined) return g.id;
  const chart = yield* fetchChart(area.election, root.stemmingId);
  const row = chartFinder(chart)(g);
  if (row) return row.id;
  const named = root.regios.Gemeente.filter((r) => r.naam === g.naam);
  if (named.length === 1) return (named[0] as Region).id;
  return yield* inputError(`no result page for ${g.naam} in ${area.election.code}`, "Use kiesraad_municipalities for its votes.");
});

const gemeenteResult = Effect.fn("kiesraad.gemeenteResult")(function* (area: Area, input: string, root: RegionData): KiesraadFn<AreaResult> {
  const g = yield* findGemeente(area, input, root);
  const id = yield* gemeenteRegionId(area, g, root);
  const data = yield* fetchRegion(area.election, id, area.live);
  const result = fromRegion(area.election, { type: "gemeente", naam: g.naam, ...(g.code === "" ? {} : { code: g.code }) }, data, false);
  result.notes.push(...doubleNote(input, g.code, Number(area.election.datum.slice(0, 4))));
  return result;
});

/** Waterschap elections: one waterschap, a gemeente within it, or a gemeente over all of its waterschappen. */
const waterResult = Effect.fn("kiesraad.waterResult")(function* (area: Area, input: AreaInput, root: RegionData): KiesraadFn<AreaResult> {
  const { election } = area;
  if (input.waterschap === undefined) {
    const csv = yield* fetchCsv(election);
    const hit = yield* fromPure(() => pickGemeente(input.gemeente as string, csvPlaces(csv)));
    if (!hit) return yield* notInElection(input.gemeente as string, election, csv.map((g) => g.naam));
    const result = fromCsv(election, hit);
    if (hit.opgeteld) result.notes.push("A gemeente in two waterschappen has its votes added. For turnout give waterschap too.");
    return result;
  }
  const missing = MISSING_RESULTS[election.code];
  const water = yield* fromPure(() => pickRegion("waterschap", input.waterschap as string, root.regios.Waterschap)).pipe(
    Effect.catchTag("ToolInputError", (problem) => Effect.fail(missing === undefined ? problem : inputError(problem.message, missing))),
  );
  const page = yield* fetchRegion(election, water.id, area.live);
  if (input.gemeente === undefined) return fromRegion(election, { type: "waterschap", naam: water.naam }, page, false);
  const names = indexPlaces(page.regios.Gemeente.map((r) => ({ code: "", naam: r.naam, id: r.id })));
  const stated = statedCode(input.gemeente);
  const csv = stated === undefined ? [] : yield* fetchCsv(election);
  const wanted = csv.find((g) => g.code === stated)?.naam ?? input.gemeente;
  const hit = yield* fromPure(() => pickGemeente(wanted, names));
  if (!hit) return yield* inputError(`"${input.gemeente}" is not in waterschap ${water.naam}`, `Its gemeenten: ${page.regios.Gemeente.map((r) => r.naam).join(", ")}.`);
  const data = yield* fetchRegion(election, hit.id, area.live);
  return fromRegion(election, { type: "gemeente", naam: hit.naam, waterschap: water.naam }, data, false);
});

/** "Niet-provinciaal ingedeeld" holds Bonaire and the postal votes in national elections. */
const openbaarLichaamRegion = Effect.fn("kiesraad.openbaarLichaam")(function* (area: Area, input: string, root: RegionData): KiesraadFn<Region> {
  const direct = [...root.regios.Openbaarlichaam, ...root.regios.Provincie, ...root.regios.Gemeente];
  const rest = root.regios.Provincie.find((r) => r.naam.startsWith("Niet-provinciaal"));
  const nested = rest ? (yield* fetchRegion(area.election, rest.id, area.live)).regios.Gemeente : [];
  const options = [...direct, ...nested].filter((r) => /bonaire|saba|eustatius|niet-ingezetenen/i.test(r.naam));
  return yield* fromPure(() => pickRegion("openbaar lichaam", input, options));
});

const namedResult = Effect.fn("kiesraad.namedResult")(function* (area: Area, input: AreaInput, root: RegionData): KiesraadFn<AreaResult> {
  if (input.provincie !== undefined) {
    const region = yield* fromPure(() => pickRegion("provincie", input.provincie as string, root.regios.Provincie));
    const data = yield* fetchRegion(area.election, region.id, area.live);
    return fromRegion(area.election, { type: "provincie", naam: region.naam }, data, false);
  }
  const region = yield* openbaarLichaamRegion(area, input.openbaarLichaam as string, root);
  const data = yield* fetchRegion(area.election, region.id, area.live);
  return fromRegion(area.election, { type: bodyType(region.naam), naam: region.naam }, data, false);
});

function bodyType(naam: string): "openbaar lichaam" | "niet-ingezetenen" {
  return /niet-ingezetenen/i.test(naam) ? "niet-ingezetenen" : "openbaar lichaam";
}

/** The ER and KC have no national result: the site's root page is one of the bodies. */
function ofOneBody(election: Election, root: RegionData): AreaResult {
  const result = fromRegion(election, { type: bodyType(root.naam), naam: root.naam }, root, true);
  const others = [...new Set([...root.regios.Openbaarlichaam, ...root.regios.Gemeente].map((r) => r.naam))].filter((n) => n !== root.naam);
  const rest = others.length > 0 ? `Also: ${others.join(", ")} (give openbaarLichaam).` : "No other body voted.";
  result.notes.push(`${SOORT_NAMES[election.soort]} elections are per openbaar lichaam: this is ${root.naam} alone. ${rest}`);
  return result;
}

/** At most one region, except a gemeente within a waterschap. */
export function checkAreaInput(election: Election, input: AreaInput): ToolInputError | undefined {
  const given = (["provincie", "gemeente", "waterschap", "openbaarLichaam"] as const).filter((k) => input[k] !== undefined);
  if (given.length > 1 && !(election.soort === "WS" && given.join() === "gemeente,waterschap")) {
    return inputError(`give one region, not ${given.join(" and ")}`, "Leave all but one out.");
  }
  if (input.waterschap !== undefined && election.soort !== "WS") return inputError(`${SOORT_NAMES[election.soort]} has no results per waterschap`, "waterschap goes with WS elections only.");
  if (input.gemeente !== undefined && !hasGemeenten(election.soort)) {
    const instead = election.soort === "EK" ? "provincie" : "openbaarLichaam";
    return inputError(`${SOORT_NAMES[election.soort]} has no results per gemeente`, `Use ${instead}, or leave the region out.`);
  }
  return undefined;
}

export const areaResult = Effect.fn("kiesraad.areaResult")(function* (area: Area, input: AreaInput): KiesraadFn<AreaResult> {
  const problem = checkAreaInput(area.election, input);
  if (problem) return yield* problem;
  const root = yield* fetchRegion(area.election, undefined, area.live);
  if (area.election.soort === "WS" && (input.gemeente ?? input.waterschap) !== undefined) return yield* waterResult(area, input, root);
  if (input.gemeente !== undefined) return yield* gemeenteResult(area, input.gemeente, root);
  if ((input.provincie ?? input.openbaarLichaam) !== undefined) return yield* namedResult(area, input, root);
  if (area.election.soort === "ER" || area.election.soort === "KC") return ofOneBody(area.election, root);
  return fromRegion(area.election, { type: "land", naam: "Nederland" }, root, true);
});
