/**
 * The series of one groundwater monitoring tube (a GLD) as day, month or year rows. The CSV of BRO holds the whole
 * series and takes no period, so it is parsed once, kept as one value per day, and cut here.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { dayAt, unitBounds } from "../../lib/dates.ts";
import { boxAround } from "../../lib/geo.ts";
import { round } from "../../lib/numbers.ts";
import { BRO_BREAKER, BRON_BRO, DAY_S, HEAVY, SOURCE } from "./client.ts";
import { assessedStamps, buckets, dailyLevels, type DayLevel, type LevelRow, type Per } from "./series.ts";
import type { BodemFn } from "./types.ts";
import { BRON_PUT, gmItems, pointOf, screenOf, seriesOf, shallowest, SPOT_M, spots, tubeOf, wellOf, type Point, type Screen, type SeriesInfo, type Tube, type Well } from "./wells.ts";

const CSV_API = "https://publiek.broservices.nl/gm/gld/v1/seriesAsCsv";
/**
 * Rejected and undecided (onbeslist) values are left out by the server, but only their assessed cell: the second
 * query asks for exactly those, to drop the whole row (see `assessedStamps`).
 */
const KEPT = "asISO8601=JA&filterOnStatusQualityControl=goedgekeurd,nogNietBeoordeeld,onbekend";
const LEFT_OUT = "asISO8601=JA&filterOnStatusQualityControl=onbeslist,afgekeurd";
const CSV_HEADER =
  "Tijdstip,Voorlopige Waarde [m],Voorlopige Opmerking,Beoordeelde Waarde [m],Beoordeelde Opmerking,Controle Waarde [m],Controle Opmerking,Onbekend Waarde [m],Onbekend Opmerking";
const CSV_MAX_BYTES = 20 * 1024 * 1024;
const GLD_ID = /^GLD\d{12}$/;
const MAX_ROWS: Partial<Record<Per, { max: number; coarser: Per }>> = { dag: { max: 366, coarser: "maand" }, maand: { max: 600, coarser: "jaar" } };
/** Above this height over the top of the screen the level is the head of a deeper layer, not the water table. */
const MAX_HEAD_M = 3;

export interface GroundwaterQuery {
  gld: string;
  van?: string;
  tot?: string;
  per?: Per;
}

export type GroundwaterRow = LevelRow & { gemCmOnderMaaiveld?: number };

export interface GroundwaterAnswer extends Screen {
  soortGegeven: "meting";
  gld: string;
  gmw: string | null;
  buis: number | null;
  ondiepste: boolean | null;
  functie: string | null;
  kwaliteitsregime: string | null;
  reeksVan: string | null;
  reeksTot: string | null;
  van?: string;
  tot?: string;
  per: Per;
  rijen: GroundwaterRow[];
  opmerkingen: string[];
  bron: string[];
}

interface Meta {
  /** PDOK has a record of this series. */
  known: boolean;
  /** PDOK could not be asked, so nothing is known either way. */
  unread?: boolean;
  series?: SeriesInfo;
  tube?: Tube;
  well?: Well;
  ondiepste: boolean | null;
}

interface Period {
  van?: string;
  tot?: string;
}

function gldId(raw: string): string {
  const id = raw.trim().toUpperCase();
  if (!GLD_ID.test(id)) throw inputError(`"${raw}" is not a GLD id`, "Use GLD followed by 12 digits, as bodem_nearby soort=put returns it.");
  return id;
}

function periodOf(q: GroundwaterQuery): Period {
  const van = q.van === undefined ? undefined : unitBounds(q.van, "van").van;
  const tot = q.tot === undefined ? undefined : unitBounds(q.tot, "tot").tot;
  if (van !== undefined && tot !== undefined && van > tot) throw inputError(`van ${van} is after tot ${tot}`, "Give van on or before tot.");
  return { ...(van === undefined ? {} : { van }), ...(tot === undefined ? {} : { tot }) };
}

type SpotInfo = Pick<Meta, "well" | "ondiepste">;

/** The tubes and wells around a tube: its own well among them, and any other well at the same spot. */
const fetchSpot = Effect.fn("bodem.groundwaterSpot")(function* (tube: Tube, at: Point): BodemFn<SpotInfo> {
  const bbox = boxAround(at, SPOT_M)
    .map((v) => v.toFixed(7))
    .join(",");
  const [tubes, found] = yield* Effect.all([gmItems("gm_gmw_monitoringtube", `bbox=${bbox}`), gmItems("gm_gmw", `bbox=${bbox}`)], { concurrency: 2 });
  const wells = new Map(found.features.map((f) => wellOf(f)).map((w) => [w.pk, w]));
  const well = wells.get(tube.wellPk);
  const complete = well !== undefined && !tubes.more && !found.more;
  return { ...(well ? { well } : {}), ondiepste: complete ? shallowest(tube, at, spots(tubes.features, wells)) : null };
});

/** Series, its tube, then what is around the tube: PDOK can only filter each collection on its own keys. */
const fetchMeta = Effect.fn("bodem.groundwaterMeta")(function* (gld: string): BodemFn<Meta> {
  const found = (yield* gmItems("gm_gld", `bro_id=${gld}`)).features[0];
  if (!found) return { known: false, ondiepste: null };
  const series = seriesOf(found);
  const own = series.tubePk === null ? undefined : (yield* gmItems("gm_gmw_monitoringtube", `gm_gmw_monitoringtube_pk=${series.tubePk}`)).features[0];
  if (!own) return { known: true, series, ondiepste: null };
  const tube = tubeOf(own);
  const at = pointOf(own);
  return { known: true, series, tube, ...(at ? yield* fetchSpot(tube, at) : { ondiepste: null }) };
});

/** When PDOK is down the levels of BRO are still worth giving; outside the cache, so the next call asks again. */
const UNREAD: Meta = { known: false, unread: true, ondiepste: null };

/** The first line of the CSV, whole: a column added or renamed would otherwise be read as another one. */
function isSeries(body: string): boolean {
  const end = body.indexOf("\n");
  return body.slice(0, end < 0 ? body.length : end).trimEnd() === CSV_HEADER;
}

/** A filter that keeps no row is answered with no bytes at all, not even the header (seen 2026-12-25). */
function isAnswer(body: string): boolean {
  return body === "" || isSeries(body);
}

function csvSpec(gld: string, query: string) {
  return {
    source: SOURCE,
    breakerKey: BRO_BREAKER,
    url: `${CSV_API}/${gld}?${query}`,
    ...HEAVY,
    maxBytes: CSV_MAX_BYTES,
    acceptBody: isAnswer,
    acceptBodyMessage: "BRO answered something else than the series CSV",
  };
}

/** The series without its rejected and undecided measurements, as one value per day. */
const fetchDays = Effect.fn("bodem.groundwaterDays")(function* (gld: string): BodemFn<DayLevel[]> {
  const up = yield* Upstream;
  const ask = (query: string) => up.text({ ...csvSpec(gld, query), allowStatus: [404] });
  const [body, leftOut] = yield* Effect.all([ask(KEPT), ask(LEFT_OUT)], { concurrency: 2 });
  // acceptBody refuses any other 2xx body, so this is the 404
  if (!isAnswer(body)) return yield* inputError(`BRO has no groundwater series ${gld}`, "Find GLD ids with bodem_nearby soort=put.");
  if (!isAnswer(leftOut)) return yield* new UpstreamError({ source: SOURCE, status: 404, message: `BRO has series ${gld} but not its rejected and undecided values`, url: `${CSV_API}/${gld}?${LEFT_OUT}`, reason: "status" });
  return dailyLevels(body, assessedStamps(leftOut));
});

interface Depth {
  /** Ground level in m NAP when the depth below ground may be given. */
  maaiveld?: number;
  /** The note that says why it may not. */
  note?: string;
}

/** Shown: the level is not the water table. */
function isHead(reason: string): string {
  return `The level is the head (stijghoogte) at the screen, not the water table: no depth below ground is given because ${reason}.`;
}

/** Not shown either way. */
function mayBeHead(reason: string): string {
  return `No depth below ground is given because ${reason}: the level may be a head (stijghoogte).`;
}

/** What the screen says about a mean level of the series: not the water table, or not a level in this tube. */
function levelReasons({ filterVanMNAP, filterTotMNAP }: Screen, mean: number): [boolean, string][] {
  return [
    [filterVanMNAP !== null && mean - filterVanMNAP > MAX_HEAD_M, isHead(`the mean level of the series is more than ${MAX_HEAD_M} m above the top of the screen`)],
    [filterTotMNAP !== null && mean < filterTotMNAP, "No depth below ground is given because the mean level of the series lies below the screen, so the tube may be dry or its registration wrong."],
  ];
}

/**
 * Whether a depth below ground may be given; else the note of the first reason that holds, what is shown first.
 * `mean` is of the whole series, so the answer does not change with van and tot.
 */
function depthOf(meta: Meta, screen: Screen, mean: number): Depth {
  const { maaiveldMNAP, filterVanMNAP } = screen;
  const reasons: [boolean, string][] = [
    [meta.ondiepste === false, isHead("there is a shallower tube at this spot")],
    ...levelReasons(screen, mean),
    [maaiveldMNAP === null, "No depth below ground is given because the well states no ground level in NAP."],
    [meta.ondiepste === null, mayBeHead("it is unknown whether this is the shallowest tube at this spot")],
    [filterVanMNAP === null, mayBeHead("the depth of the screen is unknown")],
  ];
  const note = reasons.find(([holds]) => holds)?.[1];
  return note === undefined ? { maaiveld: maaiveldMNAP as number } : { note };
}

function withDepth(rows: LevelRow[], maaiveld: number | undefined): GroundwaterRow[] {
  if (maaiveld === undefined) return rows;
  return rows.map((r) => ({ ...r, gemCmOnderMaaiveld: Math.round((maaiveld - r.gemMNAP) * 100) }));
}

interface NoteInput {
  gld: string;
  meta: Meta;
  days: readonly DayLevel[];
  shown: readonly DayLevel[];
  rows: readonly LevelRow[];
  period: Period;
  depthNote: string | undefined;
}

/** What BRO has under review: the series, its well or both. */
function reviewed({ series, well }: Meta, gld: string): string {
  const what = [series?.inOnderzoek ? `series ${gld}` : "", well?.inOnderzoek ? `the well of series ${gld}` : ""].filter(Boolean).join(" and ");
  return what && `The registration of ${what} is under review (in onderzoek) at BRO.`;
}

/** What BRO has taken out of the register but still serves. */
function deregistered({ series, well }: Meta, gld: string): string {
  const what = [series?.removed ? `series ${gld}` : "", well?.removed ? `the well of series ${gld}` : ""].filter(Boolean).join(" and ");
  return what && `BRO has deregistered ${what}: do not rely on these values.`;
}

function notes(n: NoteInput): string[] {
  const first = n.days[0]?.dag;
  const last = n.days.at(-1)?.dag;
  const all: [boolean, string][] = [
    [first === undefined, "This series has no values apart from rejected, undecided or control measurements."],
    [first !== undefined && n.shown.length === 0, `No values in this period; the series covers ${first} to ${last}.`],
    [n.shown.length > 0 && n.period.van !== undefined && first !== undefined && first > n.period.van, `The series starts on ${first}, after van.`],
    [n.rows.some((r) => r.onvolledig), "A row with onvolledig does not cover its whole period (months or many of the usual measuring days missing, more than 32 days without a value, cut by van or tot, not over yet, or the series starts or ends inside it): compare complete periods, or the same months of each year."],
    [n.shown.some((d) => d.status === "voorlopig"), "Provisional (voorlopig) values are not checked and can hold sensor errors."],
    [n.shown.some((d) => d.status === "onbekend"), "The quality status of some values is unknown (dagenOnbekend): it is not known whether they were checked."],
    [n.shown.some((d) => d.grens), "Some values are a bound: the real level lies below or above the number (grenswaarde)."],
    [n.depthNote !== undefined, n.depthNote ?? ""],
    [reviewed(n.meta, n.gld) !== "", reviewed(n.meta, n.gld)],
    [deregistered(n.meta, n.gld) !== "", deregistered(n.meta, n.gld)],
    [n.meta.unread === true, "PDOK could not be read just now, so well, tube and screen are unknown: it is not known whether this level is the water table, and no depth below ground is given."],
    [!n.meta.known && !n.meta.unread, "PDOK has no record of this series, so well, tube and screen are unknown."],
    [true, "Rejected and undecided values and control measurements are left out."],
  ];
  return all.filter(([holds]) => holds).map(([, text]) => text);
}

function meanLevel(days: readonly DayLevel[]): number {
  let sum = 0;
  for (const d of days) sum += d.mNAP;
  return round(sum / days.length, 3);
}

function inPeriod(days: readonly DayLevel[], p: Period): readonly DayLevel[] {
  return days.filter((d) => (p.van === undefined || d.dag >= p.van) && (p.tot === undefined || d.dag <= p.tot));
}

function capped(rows: LevelRow[], per: Per): LevelRow[] {
  const cap = MAX_ROWS[per];
  if (cap && rows.length > cap.max) throw inputError(`${rows.length} rows is more than the ${cap.max} that per=${per} gives`, `Use per=${cap.coarser}, or a shorter period with van and tot.`);
  return rows;
}

export const groundwaterSeries = Effect.fn("bodem.groundwaterSeries")(function* (q: GroundwaterQuery): Effect.fn.Return<GroundwaterAnswer, ToolInputError | UpstreamError | SourceUnavailable, Upstream | Cache> {
  const gld = yield* fromPure(() => gldId(q.gld));
  const period = yield* fromPure(() => periodOf(q));
  const per = q.per ?? "jaar";
  const cache = yield* Cache;
  const [days, meta] = yield* Effect.all(
    [
      cache.cached({ source: SOURCE, key: `gld-days:${gld}`, ttlSeconds: DAY_S }, fetchDays(gld)),
      cache.cached({ source: SOURCE, key: `gld-meta:${gld}`, ttlSeconds: DAY_S }, fetchMeta(gld)).pipe(Effect.catchIf((e) => e._tag === "UpstreamError" || e._tag === "SourceUnavailable", () => Effect.succeed(UNREAD))),
    ],
    { concurrency: 2 },
  );
  const shown = inPeriod(days, period);
  const today = dayAt(yield* Clock.currentTimeMillis);
  const cover = { ...period, today, first: days[0]?.dag ?? today, last: days.at(-1)?.dag ?? today, series: days };
  const rows = yield* fromPure(() => capped(buckets(shown, per, cover), per));
  const screen = screenOf(meta.tube, meta.well);
  // the note on PDOK already says why there is no depth
  const depth: Depth = shown.length === 0 || meta.unread ? {} : depthOf(meta, screen, meanLevel(days));
  return {
    soortGegeven: "meting",
    gld,
    gmw: meta.well?.gmw ?? null,
    buis: meta.tube?.buis ?? null,
    ...screen,
    ondiepste: meta.ondiepste,
    functie: meta.well?.functie ?? null,
    kwaliteitsregime: meta.series?.regime ?? null,
    reeksVan: days[0]?.dag ?? null,
    reeksTot: days.at(-1)?.dag ?? null,
    ...period,
    per,
    rijen: withDepth(rows, depth.maaiveld),
    opmerkingen: notes({ gld, meta, days, shown, rows, period, depthNote: depth.note }),
    bron: meta.unread ? [BRON_BRO] : [BRON_BRO, BRON_PUT],
  };
});
