/**
 * bodem_resistivity: the formation resistance dossiers (FRD) near a place, from the index that comes with the tool, or
 * one dossier with the latest value per depth. Electrical resistance only, never hydraulic.
 */
import { Effect, Result } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { round } from "../../lib/numbers.ts";
import { boundRows } from "../../lib/output.ts";
import type { Punt } from "../shared/point.ts";
import { BRO, fetchObject, NotInRegister } from "./bro.ts";
import { BRON_BRO, DAY_S, FRD_IDS_BREAKER, FRD_WELL_BREAKER, placeIn, SOURCE } from "./client.ts";
import { dossiersFrom, FrdIndex, type Dossier, type FrdSeed, type GeenPlaats, type Unplaced } from "./frd-index.ts";
import { matrix, parseFrd, profile, unusable, type Frd, type Matrix, type MatrixRow, type Measurement, type ProfileRow } from "./frd.ts";
import { periodOf, type Period } from "./groundwater.ts";
import { NOTE_IMBRO_A } from "./objects.ts";
import type { BodemFn } from "./types.ts";
import { gmItems, wellFacts, type WellFacts } from "./wells.ts";

const API = `${BRO}/gm/frd/v1`;
/** A list of ids is a few kB per hundred dossiers. */
const IDS_BYTES = 1_000_000;
const ID = /^FRD\d{12}$/;
const RADIUS_M = 5000;
const LIMIT = 10;
/** Most ids of a group that is only counted. */
const IDS_LISTED = 10;
const MAX_CELLS = 3000;
/** More than this between the first and the last values of a depth is warned about. */
const SWING = 3;
/**
 * The check for new dossiers and the record of the well: the answer is worth giving without them. Each has a breaker of
 * its own, so its failures cannot cut off the routes of BRO and PDOK that an answer needs.
 */
const IDS_CHECK = { timeoutMs: 5_000, retries: 1, breakerKey: FRD_IDS_BREAKER } as const;
const WELL_CHECK = { timeoutMs: 5_000, retries: 1, breakerKey: FRD_WELL_BREAKER } as const;
/** About 250 rows; real dossiers have at most 13 depths. */
const DEPTH_BYTES = 60_000;

export interface ResistivityInput {
  frd?: string;
  locatie?: string;
  straalM?: number;
  limit?: number;
  van?: string;
  tot?: string;
  metingen?: "laatste" | "alle";
}

const OTHER_MODE = { frd: ["straalM", "limit"], locatie: ["van", "tot", "metingen"] } as const;

/** Exactly one of frd and locatie, and no parameter of the other mode, which would be silently ignored. */
function modeOf(input: ResistivityInput): "frd" | "locatie" {
  if (input.frd !== undefined && input.locatie !== undefined) throw inputError("give frd or locatie, not both", "locatie finds dossiers near a place; frd reads one of them.");
  if (input.frd === undefined && input.locatie === undefined) throw inputError("give frd or locatie", "locatie finds dossiers near a place; frd reads one of them.");
  const mode = input.frd === undefined ? "locatie" : "frd";
  const other = OTHER_MODE[mode].find((name) => input[name] !== undefined);
  if (other !== undefined) throw inputError(`${other} does not apply with ${mode}`, mode === "frd" ? "straalM and limit belong to locatie." : "van, tot and metingen belong to frd.");
  return mode;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

// locatie: the dossiers near a place

export interface NearRow {
  frd: string;
  gmw: string;
  buis: number | null;
  afstandM: number;
  eersteMeting: string | null;
  laatsteMeting: string | null;
  metingen: number;
  /** Where the electrodes that were measured are: below ground when the ground level is known. */
  meetbereik: string | null;
}

interface Counted {
  aantal: number;
  frd: string[];
}

export interface NearAnswer {
  soortGegeven: "meting";
  locatie: string;
  punt: Punt;
  straalM: number;
  indexVan: string;
  gevonden: number;
  metMetingen: number;
  dossiers: NearRow[];
  dichtstbij?: NearRow;
  zonderMetingen?: Counted;
  nietInIndex?: Counted;
  opmerkingen: string[];
  objectLink: string;
  bron: string;
}

function heightRange(low: number, high: number, referentie: string | null): string {
  return `${low} to ${high} m${referentie === null ? ", reference point unknown" : ` ${referentie}`}`;
}

function rangeOf({ hoogste, laagste, maaiveld, referentie }: Dossier): string | null {
  if (hoogste === null || laagste === null) return null;
  if (maaiveld === null || referentie === null) return heightRange(laagste, hoogste, referentie);
  return `${round(maaiveld - hoogste, 2)} to ${round(maaiveld - laagste, 2)} m below ground`;
}

function nearRow(d: Dossier): NearRow {
  const { frd, gmw, buis, afstandM, eersteMeting, laatsteMeting, metingen } = d;
  return { frd, gmw, buis, afstandM, eersteMeting, laatsteMeting, metingen, meetbereik: rangeOf(d) };
}

function counted(ids: readonly string[]): Counted | undefined {
  return ids.length ? { aantal: ids.length, frd: ids.slice(0, IDS_LISTED) } : undefined;
}

const fetchIds = Effect.fn("bodem.frdIdsFetch")(function* (owner: string): BodemFn<string[]> {
  const up = yield* Upstream;
  const url = `${API}/bro-ids?bronhouder=${owner}`;
  const answer = yield* up.json<{ broIds?: unknown }>({ source: SOURCE, url, maxBytes: IDS_BYTES, ...IDS_CHECK });
  if (!Array.isArray(answer?.broIds)) return yield* new UpstreamError({ source: SOURCE, status: 200, message: "BRO gave no list of ids", url, reason: "status" });
  return answer.broIds.filter((id) => typeof id === "string");
});

/** The dossiers that BRO lists for the known owners and the index lacks; undefined when BRO could not be asked. */
const newIds = Effect.fn("bodem.frdNewIds")(function* (seed: FrdSeed): Effect.fn.Return<string[] | undefined, never, Upstream | Cache> {
  const cache = yield* Cache;
  const listed = yield* Effect.result(
    Effect.forEach(seed.bronhouders, (owner) => cache.cached({ source: SOURCE, key: `frd-ids:${owner}`, ttlSeconds: DAY_S }, fetchIds(owner)), { concurrency: 2 }),
  );
  if (Result.isFailure(listed)) return undefined;
  const known = new Set([...seed.dossiers.map((d) => d[0]), ...seed.zonderPlaats.map(([id]) => id), ...seed.uitRegistratie]);
  return listed.success.flat().filter((id) => !known.has(id));
});

interface Circle {
  straalM: number;
  date: string;
  found: number;
  filled: number;
  shown: number;
  empty: number;
  nearest?: NearRow;
  fresh: string[] | undefined;
  noPlace: readonly Unplaced[];
}

/** What follows the number of dossiers: for one, and for more. */
const NO_PLACE: Record<GeenPlaats, readonly [one: string, more: string]> = {
  verwijderd: ["of a deregistered well, of which PDOK has a record without a position", "of deregistered wells, of which PDOK has records without a position"],
  zonderPositie: ["of a well of which PDOK has a record without a position", "of wells of which PDOK has records without a position"],
  geenGegevens: ["of a well of which PDOK has no record", "of wells of which PDOK has no record"],
};

function noPlaceNote(unplaced: readonly Unplaced[], date: string): string {
  const reasons = new Map<GeenPlaats, number>();
  let filled = 0;
  for (const [, metingen, reden] of unplaced) {
    reasons.set(reden, (reasons.get(reden) ?? 0) + 1);
    if (metingen > 0) filled++;
  }
  const why = [...reasons].map(([reden, n]) => `${n} ${NO_PLACE[reden][n === 1 ? 0 : 1]}`).join("; ");
  const one = unplaced.length === 1;
  return `${plural(unplaced.length, "dossier", "dossiers")} of the index, ${filled || "none"} with measurements on ${date}, ${one ? "has" : "have"} no known place, so no search by place finds ${one ? "it" : "them"}: ${why}.`;
}

function nearNotes(c: Circle): string[] {
  const all: [boolean, string][] = [
    [c.found === 0, `No BRO formation resistance dossier lies within ${c.straalM} m of this place on ${c.date}. Few wells have one: this says nothing about whether the groundwater here is fresh or salt.`],
    [c.shown < c.filled, `Listed: the nearest ${c.shown} of the ${c.filled} dossiers with measurements; raise limit for more.`],
    [c.empty > 0, `The dossiers of zonderMetingen had none on ${c.date}; dossiers are often filled long after registration, so read it by id for today's state.`],
    [c.filled === 0, "CPTs with electrical conductivity are the other measurement: bodem_nearby soort=sondering geleidbaarheid=true, then bodem_cpt."],
    [c.nearest !== undefined, `No dossier with measurements lies within straalM. dichtstbij is the nearest one that had measurements on ${c.date}: it does not describe the asked place.`],
    [(c.fresh?.length ?? 0) > 0, `BRO lists ${plural(c.fresh?.length ?? 0, "dossier", "dossiers")} that the index does not have (nietInIndex): the place is unknown and can be anywhere in the Netherlands.`],
    [c.fresh === undefined, "BRO could not be asked just now, so it could not check for dossiers that are newer than the index."],
    [c.noPlace.length > 0, noPlaceNote(c.noPlace, c.date)],
    [true, `The dossiers, their dates and numbers of measurements are as on ${c.date}, from an index that comes with this tool. A dossier of a new owner since then is not seen. Read one with frd.`],
  ];
  return all.filter(([holds]) => holds).map(([, text]) => text);
}

const dossiersNear = Effect.fn("bodem.frdNear")(function* (input: ResistivityInput): BodemFn<NearAnswer> {
  const place = yield* placeIn(input.locatie as string);
  const seed = yield* FrdIndex;
  const straalM = input.straalM ?? RADIUS_M;
  const all = dossiersFrom(seed, place.punt);
  const found = all.filter((d) => d.afstandM <= straalM);
  const filled = found.filter((d) => d.metingen > 0);
  const empty = found.filter((d) => d.metingen === 0).map((d) => d.frd);
  const shown = filled.slice(0, input.limit ?? LIMIT).map(nearRow);
  // `all` has those with measurements first, then nearest
  const first = all[0];
  const nearest = filled.length === 0 && first && first.metingen > 0 ? nearRow(first) : undefined;
  const fresh = yield* newIds(seed);
  const zonderMetingen = counted(empty);
  const nietInIndex = counted(fresh ?? []);
  const circle = { straalM, date: seed.gecontroleerd, found: found.length, filled: filled.length, shown: shown.length, empty: empty.length, nearest, fresh, noPlace: seed.zonderPlaats };
  return {
    soortGegeven: "meting",
    locatie: place.naam,
    punt: place.punt,
    straalM,
    indexVan: seed.gecontroleerd,
    gevonden: found.length,
    metMetingen: filled.length,
    dossiers: shown,
    ...(nearest ? { dichtstbij: nearest } : {}),
    ...(zonderMetingen ? { zonderMetingen } : {}),
    ...(nietInIndex ? { nietInIndex } : {}),
    opmerkingen: [...place.notes, ...nearNotes(circle)],
    objectLink: `${API}/objects/{frd}`,
    bron: BRON_BRO,
  };
});

// frd: one dossier

export type DepthRow = { hoogteM: number; mOnderMaaiveld: number | null } & Omit<ProfileRow, "z">;

export interface DossierAnswer {
  soortGegeven: "meting";
  frd: string;
  gmw: string;
  buis: number | null;
  lat: number | null;
  lon: number | null;
  maaiveldHoogteM: number | null;
  /** What hoogteM and maaiveldHoogteM are measured against: NAP, another reference point of the well, or onbekend. */
  referentie: string;
  methode: string | null;
  kwaliteitsregime: string | null;
  eersteMeting: string | null;
  laatsteMeting: string | null;
  aantalMetingen: number;
  van?: string;
  tot?: string;
  /** The latest date in the period with a usable value. */
  datum: string | null;
  diepten: DepthRow[];
  dieptenTotaal?: number;
  reeks?: MatrixRow[];
  weggelaten?: Record<string, number>;
  opmerkingen?: string[];
  bron: string;
}

const fetchDossier = Effect.fn("bodem.frdFetch")(function* (url: string) {
  const frd = parseFrd(yield* fetchObject(url));
  if (!frd) return yield* new UpstreamError({ source: SOURCE, status: 200, message: "The dossier of BRO could not be read: its measurements are not written as expected", url, reason: "status" });
  return frd;
});

const dossierOf = Effect.fn("bodem.frdDossier")(function* (id: string, url: string): BodemFn<Frd> {
  const cache = yield* Cache;
  const found = yield* cache
    .cached({ source: SOURCE, key: `frd:${id}`, ttlSeconds: DAY_S }, fetchDossier(url))
    .pipe(Effect.catchTag("NotInRegister", (_: NotInRegister) => Effect.succeed(undefined)));
  if (!found) return yield* inputError(`BRO has no formation resistance dossier ${id}`, "Find dossiers near a place with locatie.");
  return found;
});

const fetchWell = Effect.fn("bodem.frdWellFetch")(function* (gmw: string): BodemFn<WellFacts | null> {
  const found = (yield* gmItems("gm_gmw", `bro_id=${gmw}`, WELL_CHECK)).features[0];
  return found ? wellFacts(found) : null;
});

interface Well {
  facts: WellFacts | null;
  /** Why the reference point is unknown. */
  unknown?: string;
}

function recordWithoutPosition(gmw: string, { verwijderd }: WellFacts): string {
  return `PDOK has a record of well ${gmw} without a position${verwijderd ? " (the well is deregistered)" : ""}`;
}

/** The dossier is worth giving without its well, so an outage of PDOK is only said. */
const wellOfDossier = Effect.fn("bodem.frdWell")(function* (gmw: string): Effect.fn.Return<Well, never, Upstream | Cache> {
  const cache = yield* Cache;
  const found = yield* Effect.result(cache.cached({ source: SOURCE, key: `frd-well:${gmw}`, ttlSeconds: DAY_S }, fetchWell(gmw)));
  if (Result.isFailure(found)) return { facts: null, unknown: "PDOK could not be read just now" };
  const facts = found.success;
  if (!facts) return { facts, unknown: `PDOK has no record of well ${gmw}` };
  if (facts.referentie !== null) return { facts };
  return { facts, unknown: facts.lat === null ? recordWithoutPosition(gmw, facts) : `PDOK gives no reference point for well ${gmw}` };
});

function depthRow({ z, ...row }: ProfileRow, maaiveld: number | null): DepthRow {
  return { hoogteM: z, mOnderMaaiveld: maaiveld === null ? null : round(maaiveld - z, 2), ...row };
}

function inPeriod(all: readonly Measurement[], p: Period): Measurement[] {
  return all.filter((m) => (p.van === undefined || m.datum >= p.van) && (p.tot === undefined || m.datum <= p.tot));
}

function leftOut(all: readonly Measurement[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const { waarden } of all) {
    for (const v of waarden) {
      const reason = unusable(v);
      if (reason !== undefined) out.set(reason, (out.get(reason) ?? 0) + 1);
    }
  }
  return out;
}

function seriesTable(shown: readonly Measurement[], depths: number): Matrix {
  const cells = shown.length * depths;
  if (cells > MAX_CELLS) throw inputError(`metingen=alle would give ${cells} values, more than ${MAX_CELLS}`, "Use van and tot to shorten the period.");
  return matrix(shown);
}

interface NoteInput {
  dossier: Frd;
  well: Well;
  shown: readonly Measurement[];
  rows: readonly ProfileRow[];
  table: Matrix | undefined;
}

function swung({ mediaanEerste5Ohmm: first, mediaanLaatste5Ohmm: last }: ProfileRow): boolean {
  return first !== null && last !== null && (first > last * SWING || last > first * SWING);
}

/** A marked value is one measurement; a lasting fault moves the whole later group and marks nothing. */
function trendNote(rows: readonly ProfileRow[]): [boolean, string] {
  const depths = [...new Set(rows.filter(swung).map((r) => r.z))];
  return [
    depths.length > 0,
    `The medians of the first and of the last five usable values differ more than 3 times at hoogteM ${depths.join(", ")}: this can be a fault of the cable or of the measurement, or a real change, also when BRO approved the values. Look at the single measurements (metingen=alle) and at the other depths before calling it salinisation.`,
  ];
}

/** The depths with a left-out value that is newer than the one shown. */
function newerLeftOut(shown: readonly Measurement[], rows: readonly ProfileRow[]): [boolean, string] {
  const measured = new Map<number, string>();
  // by date, so the last one set is the newest
  for (const { datum, waarden } of shown) for (const v of waarden) measured.set(v.z, datum);
  const depths = [...new Set(rows.filter((r) => r.datum !== null && (measured.get(r.z) ?? "") > r.datum).map((r) => r.z))];
  return [depths.length > 0, `A newer value than the one shown was left out at hoogteM ${depths.join(", ")}: measured as 0, or not approved. See metingen=alle.`];
}

/** What the values are, said whenever there are values. */
function valueNotes({ shown, rows }: NoteInput): [boolean, string][] {
  const valued = rows.filter((r) => r.ohmm !== null);
  const marked = (mark: string) => valued.some((r) => r.markering?.includes(mark));
  return [
    [valued.length > 0, "ohmm is the apparent formation resistance (resistance, not conductivity) of the soil, its groundwater and the backfill around the tube together. A low value can be salt groundwater, but also clay."],
    [valued.length > 0, "mSm (1000/ohmm) is the bulk conductivity of ground and water together, not the EC of the groundwater: do not compare it with limits for water quality."],
    [new Set(valued.map((r) => r.datum)).size > 1, "The latest usable value is not from the same date at every depth: see datum per row."],
    newerLeftOut(shown, rows),
    trendNote(rows),
    [marked("afwijkend"), "afwijkend: more than 3 times higher or lower than the median of the five usable values before it. That can be a fault or a real change, also when BRO approved the value."],
    [marked("onwaarschijnlijk"), "onwaarschijnlijk laag: 0.2 ohmm or lower is hardly possible for any ground, even with very salt water."],
    [valued.some((r) => r.status === "onbekend"), "The quality of values with status onbekend was never judged, as is usual for archive data."],
  ];
}

function leftOutNote(shown: readonly Measurement[], table: Matrix | undefined): [boolean, string] {
  const counts = leftOut(shown);
  const double = table?.weggelaten.dubbel;
  if (double) counts.set("dubbel", double);
  let total = 0;
  const parts: string[] = [];
  for (const [reason, n] of counts) {
    total += n;
    parts.push(`${n} ${reason === "nul" ? "measured as 0 (a failed reading: no ground has a resistance of 0)" : reason === "dubbel" ? "with two different values at one depth and date in reeks" : reason}`);
  }
  return [total > 0, `${plural(total, "value is", "values are")} left out: ${parts.join(", ")}.`];
}

/** Why there is nothing, or less than there seems to be. */
function coverageNotes({ dossier, shown, rows }: NoteInput): [boolean, string][] {
  const all = dossier.metingen;
  const raw = dossier.zonderBerekening;
  return [
    [all.length === 0 && raw === 0, "BRO has no measurements registered for this dossier. Dossiers are often filled long after registration."],
    [raw > 0, `${plural(raw, "measurement holds", "measurements hold")} only raw electrode readings in ohm, without a calculated formation resistance: not shown.`],
    [all.length > 0 && (shown.length === 0 || rows.every((r) => r.ohmm === null)), `No usable value in this period; the dossier covers ${all[0]?.datum} to ${all.at(-1)?.datum}.`],
  ];
}

/** What BRO says about the dossier and its well. */
function registrationNotes({ dossier, well }: NoteInput): [boolean, string][] {
  const referentie = well.facts?.referentie;
  return [
    [well.unknown !== undefined, `hoogteM is the height against the reference point of the well, which is unknown because ${well.unknown}: so no ground level and no depth below ground are given.`],
    // without a reference point the note above says it already
    [well.facts !== null && well.facts.lat === null && well.unknown === undefined, well.facts ? `${recordWithoutPosition(dossier.gmw, well.facts)}, so no lat and lon are given.` : ""],
    [well.unknown === undefined && referentie !== "NAP", `hoogteM and maaiveldHoogteM are against ${referentie}, the reference point of the well, not NAP.`],
    [dossier.inOnderzoek, "This dossier is under review (in onderzoek) at BRO."],
    [dossier.uitRegistratie, "BRO has deregistered this dossier: do not rely on its values."],
    [dossier.regime === "IMBRO/A", NOTE_IMBRO_A],
  ];
}

function dossierNotes(n: NoteInput): string[] {
  const all = [...valueNotes(n), leftOutNote(n.shown, n.table), ...coverageNotes(n), ...registrationNotes(n)];
  return all.filter(([holds]) => holds).map(([, text]) => text);
}

function latestDate(rows: readonly ProfileRow[]): string | null {
  let latest: string | null = null;
  for (const { datum } of rows) if (datum !== null && (latest === null || datum > latest)) latest = datum;
  return latest;
}

/** The position and ground level of the well, the latter only when it is known what it is measured against. */
function placing({ facts, unknown }: Well) {
  return {
    lat: facts?.lat ?? null,
    lon: facts?.lon ?? null,
    maaiveldHoogteM: unknown === undefined ? (facts?.maaiveld ?? null) : null,
    referentie: unknown === undefined ? (facts?.referentie as string) : "onbekend",
  };
}

const oneDossier = Effect.fn("bodem.frdOne")(function* (input: ResistivityInput): BodemFn<DossierAnswer> {
  const id = (input.frd as string).trim().toUpperCase();
  if (!ID.test(id)) return yield* inputError(`not an FRD id: ${input.frd}`, "A formation resistance dossier is FRD and 12 digits; find them with locatie.");
  const period = yield* fromPure(() => periodOf(input));
  const url = `${API}/objects/${id}`;
  const dossier = yield* dossierOf(id, url);
  const well = yield* wellOfDossier(dossier.gmw);
  const at = placing(well);
  const shown = inPeriod(dossier.metingen, period);
  const rows = profile(shown);
  const depths = new Set(rows.map((r) => r.z)).size;
  const table = input.metingen === "alle" ? yield* fromPure(() => seriesTable(shown, depths)) : undefined;
  const bounded = boundRows(
    rows.map((r) => depthRow(r, at.maaiveldHoogteM)),
    DEPTH_BYTES,
  );
  const cut = bounded.truncated ? [`Cut: the first ${bounded.rows.length} of ${rows.length} depths are listed; the object link has all.`] : [];
  const opmerkingen = [...dossierNotes({ dossier, well, shown, rows, table }), ...cut];
  return {
    soortGegeven: "meting",
    frd: dossier.frd,
    gmw: dossier.gmw,
    buis: dossier.buis,
    ...at,
    methode: dossier.methode,
    kwaliteitsregime: dossier.regime,
    eersteMeting: dossier.metingen[0]?.datum ?? null,
    laatsteMeting: dossier.metingen.at(-1)?.datum ?? null,
    aantalMetingen: dossier.metingen.length,
    ...period,
    datum: latestDate(rows),
    diepten: bounded.rows,
    ...(bounded.truncated ? { dieptenTotaal: rows.length } : {}),
    ...(table ? { reeks: table.reeks, weggelaten: table.weggelaten } : {}),
    ...(opmerkingen.length ? { opmerkingen } : {}),
    bron: url,
  };
});

export const resistivity = Effect.fn("bodem.resistivity")(function* (input: ResistivityInput): BodemFn<NearAnswer | DossierAnswer> {
  const mode = yield* fromPure(() => modeOf(input));
  return mode === "frd" ? yield* oneDossier(input) : yield* dossiersNear(input);
});
