/**
 * CPTs or drillings around a place, nearest first. Every row is a measurement at a stated distance: nothing is
 * carried over to the place itself. The three drilling registers are searched side by side, and one that fails
 * leaves the others standing, marked.
 */
import { Effect, Result } from "effect";
import { fromPure, inputError, ToolInputError, type SourceUnavailable, type UpstreamError } from "../../core/errors.ts";
import { isDay } from "../../lib/dates.ts";
import { metres } from "../../lib/geo.ts";
import type { Punt } from "../shared/point.ts";
import { conductiveCpts, cptPage, MAX_DEPTH_M, objectUrl, REGISTERS, searchCircle } from "./bro.ts";
import { BRON_BRO, placeIn } from "./client.ts";
import { dossiersInCircle, FrdIndex, type ListedDossier } from "./frd-index.ts";
import { NOTE_IMBRO_A, type BroObject, type Register } from "./objects.ts";
import type { BodemFn } from "./types.ts";
import { wellsNear, type WellsAnswer } from "./wells.ts";

export interface NearbyInput {
  locatie: string;
  soort: "sondering" | "boring" | "put";
  /** Default 500 m, for put 1 000 m, with geleidbaarheid 10 000 m. */
  straalM?: number;
  /** sondering: only CPTs with electrical conductivity; false is the same as absent. */
  geleidbaarheid?: boolean;
  minDiepteM?: number;
  /** Done on or after: a day, year-month or year. */
  vanaf?: string;
  /** For put: series that start on or before this date and still run. */
  reeksVanaf?: string;
  limit: number;
}

export type NearbyRow = Record<string, unknown>;

export interface RegisterCount {
  register: string;
  gevonden?: number;
  objectLink?: string;
  /** CPT only: the page a person can open, with `{bron}`. */
  pagina?: string;
  fout?: string;
  overgeslagen?: string;
}

export interface NearbyResult {
  locatie: string;
  punt: Punt;
  soort: string;
  straalM: number;
  soortGegeven: "meting";
  gevonden: number;
  getoond: number;
  onvolledig?: boolean;
  registers: RegisterCount[];
  items: NearbyRow[];
  diepste?: NearbyRow;
  /** With geleidbaarheid and nothing in the circle: the nearest in the country that passes the filters. */
  dichtstbijzijnde?: NearbyRow;
  zonderBekendeDiepte?: number;
  zonderBekendeDatum?: number;
  opmerkingen?: string[];
  bron: string;
}

/** A put answer is the wells answer at the place found, with the formation resistance dossiers in the circle. */
export type PutResult = Omit<WellsAnswer, "punt"> & { locatie: string; punt: Punt; soort: "put"; formatieweerstand?: ListedDossier[] };

const RADIUS_M = 500;
/** Monitoring wells lie further apart than investigations. */
const PUT_RADIUS_M = 1000;
/** The list of CPTs with conductivity is read for the whole country, so BRO's limit of 10 km does not count. */
const CONDUCTIVE_RADIUS_M = 10_000;
const MOST_RADIUS_M = 3000;
const MOST_CONDUCTIVE_RADIUS_M = 50_000;

/** Pedological drillings describe the top layers only: a deeper minimum cannot match them. */
const BHRP_DEEPEST_M = 5;
const DRILLINGS: readonly Register[] = ["bhrgt", "bhrg", "bhrp"];

const NOTE_ZERO_HEIGHT = "hoogteMNAP 0.00 can be a filled-in value and not a measured height.";
const NOTE_PAGE = "To view a CPT, put its bron in registers.pagina: the page of TNO (DINOloket), with a tab for its graph. TNO does not document this address.";
const NOTE_PARTIAL_DATE = "Some dates are only a year or month: they pass vanaf when any day of that period could be on or after it.";
const NOTE_CPT_DEPTH = "For CPTs BRO applies minDiepteM itself: CPTs without a known end depth are not counted.";
const NOTE_NO_DEEPEST = "The deepest CPT in the circle is not given: BRO did not answer the search without minDiepteM (with many CPTs it refuses; shrink straalM).";

interface Hit {
  o: BroObject;
  m: number;
}

interface Search {
  centre: Punt;
  straalM: number;
  minDiepteM?: number;
  /** Only CPTs with electrical conductivity. */
  conductive: boolean;
  /** First day that passes, or undefined without `vanaf`. */
  since?: string;
}

type Failure = ToolInputError | UpstreamError | SourceUnavailable;

interface Loaded {
  register: Register;
  hits: Hit[];
  /** BRO left out what misses the depth, so objects without one cannot be counted. */
  depthAtSource: boolean;
  notes: string[];
  /** With the conductivity filter: every such CPT of the country. */
  country?: Hit[];
}

/** First day of the period a date stands for. */
function firstDay(d: string): string {
  return `${d}-01-01`.slice(0, 10);
}

/** Last day of the period; "-31" is enough for comparing text. */
function lastDay(d: string): string {
  return `${d}${d.length === 4 ? "-12-31" : "-31"}`.slice(0, 10);
}

function sinceOf(vanaf: string): string | undefined {
  const day = vanaf.length === 4 ? `${vanaf}-01-01` : vanaf.length === 7 ? `${vanaf}-01` : vanaf;
  return isDay(day) ? day : undefined;
}

function passesDate(o: BroObject, since: string | undefined): boolean {
  return since === undefined || (o.datum !== null && lastDay(o.datum) >= since);
}

function measured(objects: readonly BroObject[], centre: Punt): Hit[] {
  return objects.map((o) => ({ o, m: metres(centre, o) }));
}

/** The objects within the radius with their distance: BRO's circle is not ours to the metre. */
function within(objects: readonly BroObject[], s: Search): Hit[] {
  return measured(objects, s.centre).filter((h) => h.m <= s.straalM);
}

const loadConductive = Effect.fn("bodem.nearbyConductive")(function* (s: Search): BodemFn<Loaded> {
  const country = measured(yield* conductiveCpts(), s.centre);
  const note = `Only CPTs with electrical conductivity are counted here (${country.length} in the whole country, rarely measured). bodem_cpt reads the values.`;
  return { register: "cpt", hits: country.filter((h) => h.m <= s.straalM), depthAtSource: false, notes: [note], country };
});

const loadRegister = Effect.fn("bodem.nearbyRegister")(function* (register: Register, s: Search): BodemFn<Loaded> {
  if (s.conductive) return yield* loadConductive(s);
  const depthAtSource = register === "cpt" && s.minDiepteM !== undefined && s.minDiepteM < MAX_DEPTH_M;
  const hits = within(yield* searchCircle(register, s.centre, s.straalM, s.minDiepteM), s);
  if (!depthAtSource || hits.some((h) => passesDate(h.o, s.since))) return { register, hits, depthAtSource, notes: depthAtSource ? [NOTE_CPT_DEPTH] : [] };
  // nothing deep enough: ask again without the depth, to name the deepest one
  const all = yield* Effect.result(searchCircle(register, s.centre, s.straalM));
  if (Result.isFailure(all)) return { register, hits, depthAtSource, notes: [NOTE_NO_DEEPEST] };
  return { register, hits: within(all.success, s), depthAtSource: false, notes: [] };
});

function failureText(e: Failure): string {
  if (e._tag === "SourceUnavailable") return "BRO is cut off for a moment after repeated failures";
  return e._tag === "ToolInputError" && e.hint ? `${e.message}. ${e.hint}` : e.message;
}

/** When nothing answered: a refusal by all is the caller's to fix, any other failure is reported as it is. */
function allFailed(failures: readonly Failure[]): Failure {
  return failures.find((e) => !(e instanceof ToolInputError)) ?? (failures[0] as Failure);
}

interface Gathered {
  loaded: Loaded[];
  counts: RegisterCount[];
}

const gather = Effect.fn("bodem.nearbyGather")(function* (registers: readonly Register[], s: Search): BodemFn<Gathered> {
  const skip = (r: Register) => r === "bhrp" && (s.minDiepteM ?? 0) > BHRP_DEEPEST_M;
  const asked = registers.filter((r) => !skip(r));
  const results = yield* Effect.all(
    asked.map((r) => Effect.result(loadRegister(r, s))),
    { concurrency: asked.length },
  );
  const failures = results.flatMap((r) => (Result.isFailure(r) ? [r.failure] : []));
  if (failures.length === asked.length) return yield* allFailed(failures);
  const loaded = results.flatMap((r) => (Result.isSuccess(r) ? [r.success] : []));
  const counts = registers.map((r): RegisterCount => {
    const register = REGISTERS[r].naam;
    if (skip(r)) return { register, overgeslagen: `not searched: minDiepteM above ${BHRP_DEEPEST_M} m` };
    const result = results[asked.indexOf(r)] as Result.Result<Loaded, Failure>;
    if (Result.isFailure(result)) return { register, fout: failureText(result.failure) };
    return { register, gevonden: 0, objectLink: objectUrl(r, "{bron}"), ...(r === "cpt" ? { pagina: cptPage("{bron}") } : {}) };
  });
  return { loaded, counts };
});

interface Filtered {
  hits: Hit[];
  /** Everything found in the circle, before the filters. */
  all: Hit[];
  /** Deepest of the dated objects, when the depth filter left nothing. */
  deepest?: Hit;
  noDate: number;
  noDepth: number;
}

function deeper(a: Hit, b: Hit | undefined): boolean {
  const d = a.o.diepteM as number;
  const best = b?.o.diepteM as number;
  return !b || d > best || (d === best && a.m < b.m);
}

function filterHits(loaded: readonly Loaded[], s: Search): Filtered {
  const out: Filtered = { hits: [], all: loaded.flatMap((l) => l.hits), noDate: 0, noDepth: 0 };
  let deepest: Hit | undefined;
  for (const hit of out.all) {
    if (s.since !== undefined && hit.o.datum === null) out.noDate++;
    if (!passesDate(hit.o, s.since)) continue;
    if (s.minDiepteM === undefined) out.hits.push(hit);
    else if (hit.o.diepteM === null) out.noDepth++;
    else {
      if (deeper(hit, deepest)) deepest = hit;
      if (hit.o.diepteM >= s.minDiepteM) out.hits.push(hit);
    }
  }
  if (out.hits.length === 0 && deepest) out.deepest = deepest;
  out.hits.sort((a, b) => a.m - b.m || a.o.id.localeCompare(b.o.id));
  return out;
}

/** Rows with one key set: `referentie` and `inOnderzoek` only when a row differs from the usual. */
function toRows(hits: readonly Hit[]): NearbyRow[] {
  const reference = hits.some((h) => h.o.referentie !== "maaiveld");
  const review = hits.some((h) => h.o.inOnderzoek);
  return hits.map(({ o, m }) => ({
    bron: o.id,
    register: REGISTERS[o.register].naam,
    afstandM: Math.round(m),
    einddiepteM: o.diepteM,
    datum: o.datum,
    hoogteMNAP: o.hoogteMNAP,
    kwaliteitsregime: o.kwaliteitsregime,
    lat: o.lat,
    lon: o.lon,
    ...(reference ? { referentie: o.referentie } : {}),
    ...(review ? { inOnderzoek: o.inOnderzoek } : {}),
  }));
}

function rowNotes(shown: readonly Hit[], since: string | undefined): string[] {
  const notes: string[] = [];
  if (shown.some((h) => h.o.kwaliteitsregime === "IMBRO/A")) notes.push(NOTE_IMBRO_A);
  if (shown.some((h) => h.o.hoogteMNAP === 0)) notes.push(NOTE_ZERO_HEIGHT);
  if (since !== undefined && shown.some(({ o }) => o.datum !== null && o.datum.length < 10 && firstDay(o.datum) < since)) notes.push(NOTE_PARTIAL_DATE);
  if (shown.some((h) => h.o.register === "cpt")) notes.push(NOTE_PAGE);
  return notes;
}

function withCounts(counts: RegisterCount[], hits: readonly Hit[]): RegisterCount[] {
  const found = new Map<string, number>();
  for (const h of hits) found.set(REGISTERS[h.o.register].naam, (found.get(REGISTERS[h.o.register].naam) ?? 0) + 1);
  return counts.map((c) => (c.gevonden === undefined ? c : { ...c, gevonden: found.get(c.register) ?? 0 }));
}

/** A parameter of another soort would be silently ignored: refused instead, before any request. */
function checkParameters(input: NearbyInput): void {
  if (input.soort === "put") {
    if (input.vanaf !== undefined) throw inputError("vanaf does not apply to soort=put", "Use reeksVanaf for wells: series that start on or before that date and still run.");
    if (input.minDiepteM !== undefined) throw inputError("minDiepteM does not apply to soort=put", "It is for soort=sondering or boring; a well row gives its screen depth.");
  } else if (input.reeksVanaf !== undefined) throw inputError(`reeksVanaf does not apply to soort=${input.soort}`, "Use vanaf (done on or after), or soort=put for groundwater wells.");
  checkConductive(input);
}

function checkConductive(input: NearbyInput): void {
  if (input.geleidbaarheid) {
    if (input.soort !== "sondering") throw inputError(`geleidbaarheid does not apply to soort=${input.soort}`, "Electrical conductivity is measured with a CPT: use soort=sondering. bodem_resistivity has the electrical resistance along wells.");
  } else if ((input.straalM ?? 0) > MOST_RADIUS_M) {
    const frd = input.soort === "put" ? " Wells with a formation resistance dossier (FRD) in a larger circle: bodem_resistivity." : "";
    throw inputError(`straalM is at most ${MOST_RADIUS_M}`, `Only with soort=sondering geleidbaarheid=true is up to ${MOST_CONDUCTIVE_RADIUS_M} allowed.${frd}`);
  }
}

const searchOf = Effect.fn("bodem.nearbySearch")(function* (input: NearbyInput, straalM: number): BodemFn<Search & { naam: string; notes: string[] }> {
  const since = input.vanaf === undefined ? undefined : sinceOf(input.vanaf.trim());
  if (input.vanaf !== undefined && since === undefined) return yield* inputError(`vanaf not understood: ${input.vanaf}`, "Give a date as 2020-03-31, 2020-03 or 2020.");
  const place = yield* placeIn(input.locatie);
  return { centre: place.punt, straalM, conductive: input.geleidbaarheid === true, minDiepteM: input.minDiepteM, since, naam: place.naam, notes: place.notes };
});

const nearbyWells = Effect.fn("bodem.nearbyWells")(function* (input: NearbyInput, straalM: number): BodemFn<PutResult> {
  const place = yield* placeIn(input.locatie);
  const found = yield* wellsNear({ punt: place.punt, straalM, reeksVanaf: input.reeksVanaf, limit: input.limit });
  // from the index that comes with the tool: no request
  const frd = dossiersInCircle(yield* FrdIndex, place.punt, straalM);
  const opmerkingen = [...place.notes, ...(found.opmerkingen ?? []), ...(frd ? [frd.note] : [])];
  return { ...found, locatie: place.naam, punt: place.punt, soort: "put", ...(frd ? { formatieweerstand: frd.formatieweerstand } : {}), ...(opmerkingen.length ? { opmerkingen } : {}) };
});

function newestOf(hits: readonly Hit[]): string | undefined {
  let newest: string | undefined;
  for (const { o } of hits) if (o.datum !== null && (newest === undefined || lastDay(o.datum) > lastDay(newest))) newest = o.datum;
  return newest;
}

/** The date filter left nothing. With `reaching` set, only CPTs of at least that depth were loaded. */
function dateNote(all: readonly Hit[], since: string, reaching: number | undefined): string {
  const newest = newestOf(all);
  const found = reaching === undefined ? `None of the ${all.length} found in this circle` : `None of the ${all.length} CPTs found that reach ${reaching} m`;
  return newest === undefined ? `${found} has a known date, so none can be shown to be on or after ${since}.` : `${found} is dated on or after ${since}: the newest dated one is of ${newest}.`;
}

/** What passes the date filter does not reach the depth. `wider`: a larger radius is allowed and not searched yet. */
function depthNote(passing: number, noDepth: number, min: number, since: string | undefined, wider: boolean): string {
  const after = since === undefined ? "" : ` done on or after ${since}`;
  if (noDepth === passing) return `None of the ${passing} found${after} has a known end depth, so none can be shown to reach ${min} m.`;
  const known = noDepth ? " and has a known end depth" : "";
  const which = since === undefined ? `Nothing found${noDepth ? " with a known end depth" : ""}` : `Nothing found that was${after}${known}`;
  return `${which} reaches ${min} m in this circle; diepste is the deepest ${since === undefined ? "one found" : "of those"}.${wider ? " A larger straalM may find a deeper one." : ""}`;
}

/** What the date filter removed that does reach the depth. */
function outsideNotes(outside: readonly Hit[], min: number, noneYet: boolean): string[] {
  const reaching = outside.filter((h) => (h.o.diepteM ?? -1) >= min);
  const older = reaching.filter((h) => h.o.datum !== null).length;
  const undated = reaching.length - older;
  const notes = [
    ...(older ? [`${older} older ${older === 1 ? "one reaches" : "ones reach"} ${min} m: leave vanaf out to list ${older === 1 ? "it" : "them"}.`] : []),
    ...(undated ? [`${undated} without a known date ${undated === 1 ? "reaches" : "reach"} ${min} m.`] : []),
  ];
  return notes.length === 0 && noneYet ? [`None of them is known to reach ${min} m.`] : notes;
}

/** The nearest CPT of the country that passes the depth and date filters. */
function nearestPassing(country: readonly Hit[], s: Search): Hit | undefined {
  const min = s.minDiepteM;
  let nearest: Hit | undefined;
  for (const h of country) {
    if (!passesDate(h.o, s.since) || (min !== undefined && (h.o.diepteM ?? -1) < min)) continue;
    if (!nearest || h.m < nearest.m || (h.m === nearest.m && h.o.id < nearest.o.id)) nearest = h;
  }
  return nearest;
}

/** An empty circle is normal with so few CPTs: name the nearest one, and the radius that takes it in. */
function nearestNote(nearest: Hit | undefined): string {
  if (!nearest) return "No CPT with electrical conductivity in the whole country is known to fit these filters.";
  const radius = nearest.m <= MOST_CONDUCTIVE_RADIUS_M ? ` Use straalM=${Math.ceil(nearest.m / 100) * 100} to include it.` : "";
  return `An empty circle is normal. The nearest one that fits is at ${(nearest.m / 1000).toFixed(1)} km.${radius}`;
}

/** Why the list is empty. Each sentence holds only for what BRO answered; `onlyDeep`: it left out what misses the depth. */
function emptyNotes(s: Search, f: Filtered, onlyDeep: boolean): string[] {
  const min = s.minDiepteM;
  if (f.hits.length > 0) return [];
  if (f.all.length === 0) return onlyDeep ? [`No CPT found in this circle reaches ${min} m.`] : [];
  const passing = f.all.filter((h) => passesDate(h.o, s.since));
  const outside = f.all.filter((h) => !passesDate(h.o, s.since));
  const none = passing.length === 0;
  const first = none ? dateNote(f.all, s.since as string, onlyDeep ? min : undefined) : depthNote(passing.length, f.noDepth, min as number, s.since, !s.conductive && s.straalM < MOST_RADIUS_M);
  if (min === undefined) return [first];
  if (onlyDeep) return [first, "Leave vanaf out to list them."];
  return [first, ...outsideNotes(outside, min, none)];
}

/** The notes of the whole answer. */
function answerNotes(s: Search & { notes: string[] }, g: Gathered, f: Filtered, shown: readonly Hit[], nearest: readonly string[]): string[] {
  const skipped = g.counts.some((c) => c.overgeslagen) ? [`BHR-P (pedological drillings, shallow) is not searched when minDiepteM is above ${BHRP_DEEPEST_M} m.`] : [];
  const empty = emptyNotes(s, f, g.loaded.some((l) => l.depthAtSource));
  const loaded = g.loaded.flatMap((l) => l.notes);
  // the note on the filter comes first: the sentences on what was found speak of those CPTs only
  const found = s.conductive ? [...loaded, ...empty, ...nearest] : [...empty, ...skipped, ...loaded];
  return [...s.notes, ...found, ...rowNotes(shown, s.since)];
}

const nearbyObjects = Effect.fn("bodem.nearbyObjects")(function* (input: NearbyInput, straalM: number): BodemFn<NearbyResult> {
  const s = yield* searchOf(input, straalM);
  const g = yield* gather(input.soort === "sondering" ? ["cpt"] : DRILLINGS, s);
  const f = filterHits(g.loaded, s);
  const shown = f.hits.slice(0, input.limit);
  const deepest = f.deepest;
  const country = f.hits.length === 0 ? g.loaded[0]?.country : undefined;
  const nearest = country && nearestPassing(country, s);
  const notes = answerNotes(s, g, f, [...(deepest ? [deepest] : shown), ...(nearest ? [nearest] : [])], country ? [nearestNote(nearest)] : []);
  const countedDepth = s.minDiepteM !== undefined && g.loaded.every((l) => !l.depthAtSource);
  return {
    locatie: s.naam,
    punt: s.centre,
    soort: input.soort,
    straalM,
    soortGegeven: "meting",
    gevonden: f.hits.length,
    getoond: shown.length,
    ...(g.counts.some((c) => c.fout) ? { onvolledig: true } : {}),
    registers: withCounts(g.counts, f.hits),
    items: toRows(shown),
    ...(deepest ? { diepste: toRows([deepest])[0] } : {}),
    ...(nearest ? { dichtstbijzijnde: toRows([nearest])[0] } : {}),
    ...(countedDepth ? { zonderBekendeDiepte: f.noDepth } : {}),
    ...(s.since === undefined ? {} : { zonderBekendeDatum: f.noDate }),
    ...(notes.length ? { opmerkingen: notes } : {}),
    bron: BRON_BRO,
  };
});

export const nearbyInvestigations = Effect.fn("bodem.nearby")(function* (input: NearbyInput): BodemFn<NearbyResult | PutResult> {
  yield* fromPure(() => checkParameters(input));
  if (input.soort === "put") return yield* nearbyWells(input, input.straalM ?? PUT_RADIUS_M);
  return yield* nearbyObjects(input, input.straalM ?? (input.geleidbaarheid ? CONDUCTIVE_RADIUS_M : RADIUS_M));
});
