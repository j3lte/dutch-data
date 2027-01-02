/**
 * Debat Direct (debatdirect.tweedekamer.nl): the Tweede Kamer's video of plenary and commissie debates.
 *
 * EXPERIMENTAL: this is the undocumented API behind the Debat Direct apps, read from the web app's bundle (app
 * version 12.25.2, 2026-12-17). The Kamer runs it, but it has no public docs and can change without notice; the live
 * tests (test/live/tk.live.ts, "video …") catch that. Read-only GETs on the CDN mirror of
 * api.debatdirect.tweedekamer.nl. The `stream-share` MP4 renderer is deliberately not used: it submits a job.
 *
 * Verified 2026-12-17: /agenda/{day} back to at least 2012; video is one HLS stream per room per day, and the web
 * app's own trick (`&start=…&end=…` on that playlist) makes the server return a playlist cut to the range, no auth,
 * also across midnight (an 11.9 h overnight debate stays on its start day's stream).
 */
import { Effect } from "effect";
import { inputError, UpstreamError } from "../../core/errors.ts";
import { lacking, NO_ROWS } from "../../core/http/count.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { addDays, today } from "../../lib/dates.ts";
import { SOURCE_ID, type Tk, type TkError } from "./odata.ts";

export const DD_API = "https://cdn.debatdirect.tweedekamer.nl/api";
export const DD_SITE = "https://debatdirect.tweedekamer.nl";
/** Licentievoorwaarden Audiovisueel Materiaal Tweede Kamer: research/journalism use, attribution, edit notice. */
export const LICENTIE = "https://www.tweedekamer.nl/contact-en-bezoek/persinformatie/audiovisuele-vergaderbeelden-afnemen";

export interface DdEvent {
  eventStart: string;
  eventType: string;
  objectId?: string;
}

export interface DdDebate {
  id: string;
  name: string;
  slug: string;
  debateType?: string;
  debateDate: string;
  /** Debat Direct writes "2026-12-16T10:02:08+0100": parse with ddMs, never Date.parse. */
  startedAt?: string | null;
  endedAt?: string | null;
  startsAt?: string;
  endsAt?: string;
  locationId: string;
  locationName: string;
  categoryIds?: string[];
  dossierIds?: string[];
  events?: DdEvent[];
  video?: { catchup?: { url?: string; vodUrl?: string } };
}

export interface DdPerson {
  naam: string;
  fractie: string | null;
  functie: string | null;
}

interface DdActors {
  politicians?: { id: string; name?: string; partyId?: string; title?: string | null }[];
  parties?: { id: string; shorthand?: string }[];
}

// a different server from the gegevensmagazijn: its own throttle, and its own breaker (an experimental API that
// fails must not cut off the OData tools)
const THROTTLE = { key: "tk-debatdirect", perSecond: 5 } as const;
export const DD_BREAKER = "tk-debatdirect";
/**
 * A day still running (TTL a quarter of an hour) changes by the minute: a stored copy stands in for an hour at most,
 * not the day its TTL class would allow. Settled days keep the default.
 */
export const DD_LIVE_STALE_S = 3600;
const COMPACT_OFFSET = /([+-]\d\d)(\d\d)$/;
const WEEK = 7 * 86_400;
const QUARTER_HOUR = 900;

/** Epoch ms of a Debat Direct ("+0100") or ISO ("+01:00") timestamp; NaN when it is not one. */
export function ddMs(stamp: string): number {
  return Date.parse(stamp.replace(COMPACT_OFFSET, "$1:$2"));
}

/** Cache TTL for a day's data: settled after two days (a week), else a quarter of an hour (debates run late). */
export function ddTtl(date: string): number {
  return date < addDays(today(), -2) ? WEEK : QUARTER_HOUR;
}

/** The lists an answer must hold; `filled`: the server never sends one of them empty. */
interface Lists<R> {
  lists: readonly R[];
  filled?: boolean;
}

function whole<T extends object>(answer: T | null, { lists, filled = false }: Lists<keyof T>): boolean {
  return lists.every((name) => {
    const rows = answer?.[name];
    return Array.isArray(rows) && !(filled && rows.length === 0);
  });
}

/**
 * GET `path`; an answer without the lists it must hold is refused and not stored.
 * Errors name Debat Direct: "tk upstream error" alone reads as the gegevensmagazijn, which is still fine.
 */
const get = Effect.fn("tk.get")(
  function* <T extends object, R extends keyof T = never>(path: string, ttl: number, need: Lists<R> = { lists: [] }): Effect.fn.Return<T & { [K in R]-?: NonNullable<T[K]> }, TkError, Upstream> {
    const up = yield* Upstream;
    const url = `${DD_API}${path}`;
    const cache = { key: `dd:${path}`, ttlSeconds: ttl, ...(ttl <= QUARTER_HOUR ? { staleSeconds: DD_LIVE_STALE_S } : {}), valid: (v: T) => whole(v, need) };
    const answer = yield* up.json<T>({ source: SOURCE_ID, url, throttle: THROTTLE, timeoutMs: 20_000, breakerKey: DD_BREAKER, cache });
    if (!whole(answer, need)) return yield* lacking(NO_ROWS, url, SOURCE_ID);
    return answer as T & { [K in R]-?: NonNullable<T[K]> };
  },
  Effect.mapError(named),
);

function named<E>(err: E): E | UpstreamError {
  if (!(err instanceof UpstreamError)) return err;
  const message = `Debat Direct (experimental API): ${err.message}`;
  return new UpstreamError({ source: err.source, status: err.status, message, reason: err.reason, ...(err.url === undefined ? {} : { url: err.url }) });
}

/** The day's debates (all rooms), as on the Debat Direct agenda. */
export function ddAgenda(date: string): Tk<DdDebate[]> {
  return Effect.map(get<{ debates?: DdDebate[] }, "debates">(`/agenda/${date}`, ddTtl(date), { lists: ["debates"] }), (r) => r.debates);
}

/** One debate with its events, dossiers and video URLs. An unknown id is bad input. */
export function ddDebate(id: string, date?: string): Tk<DdDebate> {
  return get<DdDebate>(`/debates/${encodeURIComponent(id)}`, date ? ddTtl(date) : QUARTER_HOUR).pipe(
    Effect.catchIf(
      (err) => err instanceof UpstreamError && err.status === 404,
      () => Effect.fail(inputError(`Debat Direct has no debate ${id}`, 'List a day\'s debates with tk_video date "YYYY-MM-DD".')),
    ),
  );
}

/**
 * Politicians of a day by Debat Direct id, with their fractie (shorthand) or, for bewindspersonen, their title. Neither
 * list is ever empty: a day without debates gives everybody too (2027-01-02).
 */
export function ddPeople(date: string): Tk<Map<string, DdPerson>> {
  return Effect.map(get<DdActors, "politicians" | "parties">(`/actors/${date}`, ddTtl(date), { lists: ["politicians", "parties"], filled: true }), people);
}

function people(a: Required<DdActors>): Map<string, DdPerson> {
  const party = new Map<string, string>();
  for (const p of a.parties) if (p.shorthand) party.set(p.id, p.shorthand);
  const out = new Map<string, DdPerson>();
  for (const p of a.politicians) {
    const functie = p.title && p.title !== "Tweede Kamerlid" ? p.title : null;
    out.set(p.id, { naam: p.name ?? "?", fractie: (p.partyId && party.get(p.partyId)) || null, functie });
  }
  return out;
}

/** The Debat Direct page of a debate; `at` (a timestamp) makes the player seek there. */
export function pageUrl(d: DdDebate, at?: string): string {
  const url = `${DD_SITE}/${d.debateDate}/${d.categoryIds?.[0] ?? "overig"}/${d.locationId}/${d.slug}`;
  return at ? `${url}?pdt=${encodeURIComponent(at)}&auto=1` : url;
}

/**
 * HLS playlist of [start, end] of the debate's room stream: the VOD playlist once the debate ended, else the live
 * catchup playlist (from start, no end). Null when Debat Direct has no video for it.
 */
export function clipUrl(d: DdDebate, start: string, end?: string | null): string | null {
  const c = d.video?.catchup;
  const base = d.endedAt ? (c?.vodUrl ?? c?.url) : c?.url;
  if (!base) return null;
  const range = `start=${encodeURIComponent(start)}${end ? `&end=${encodeURIComponent(end)}` : ""}`;
  return `${base}${base.includes("?") ? "&" : "?"}${range}`;
}
