/**
 * rws_closures (experimental): waterway closures from the Notices to Skippers (NtS) that vaarweginformatie.nl shows.
 * The `/frp/api` is the website's own, undocumented API (read from its JS bundle, 2026-12-18), so its shape is
 * checked and a change is an UpstreamError, never a defect. Quirks: times are ms epoch; `HINDERANCE` is spelled so;
 * the reason is only in a per-message detail keyed `Rijkswaterstaat-<year>-<number>` (no serial).
 */
import { Clock, Effect } from "effect";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { amsterdamIso } from "../../lib/dates.ts";
import { normalise } from "./catalog.ts";
import { localMs } from "./series.ts";

const FRP = "https://www.vaarweginformatie.nl/frp/api/messages";
const BREAKER = "rws-frp";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 31;
const MAX_WITH_REASON = 20;
const TEXT_MAX = 300;
const EXPERIMENTAL = "Experimental: from vaarweginformatie.nl's own API (undocumented), may change without notice. Check vaarweginformatie.nl before sailing.";
/** The Notices to Skippers on vaarweginformatie.nl (checked 2026-12-20). */
export const NTS_URL = "https://www.vaarweginformatie.nl";
const BRON = "Berichten aan de scheepvaart (NtS), vaarweginformatie.nl";

export interface ClosuresInput {
  van?: string;
  tot?: string;
  vaarweg?: string;
  naam?: string;
  ookHinder: boolean;
  metReden: boolean;
  limit: number;
}

interface Summary {
  ntsSummaryId?: number;
  ntsNumber: { organisation?: string; year?: number; number?: number };
  fairwayName?: string | null;
  locationName?: string | null;
  limitationCode?: string | null;
  startDate: number;
  endDate?: number | null;
  location?: { lat?: number; lon?: number }[] | null;
}

export interface Closure {
  nts: string;
  object: string | null;
  vaarweg: string | null;
  beperking: string | null;
  van: string;
  tot: string | null;
  lat: number | null;
  lon: number | null;
  reden?: string | null;
  tekst?: string | null;
  fout?: string;
}

/** [from, until] in ms: whole hours (so the cache key holds for an hour), default now .. now + 7 days, at most 31 days. */
export function closuresPeriod(van: string | undefined, tot: string | undefined, now: number): [number, number] {
  const from = van === undefined ? Math.floor(now / HOUR_MS) * HOUR_MS : localMs(van, "van");
  const until = tot === undefined ? Math.ceil((from + DEFAULT_DAYS * DAY_MS) / HOUR_MS) * HOUR_MS : localMs(tot, "tot");
  if (until <= from) throw inputError("tot is not after van", "Give tot later than van.");
  if (until - from > MAX_DAYS * DAY_MS) throw inputError("period too long", `At most ${MAX_DAYS} days per call.`);
  return [from, until];
}

function optional(v: unknown, type: "string" | "number"): boolean {
  return v === undefined || v === null || typeof v === type;
}

/** The fields we read, with the types we read them as; an absent or null optional field is fine. */
function isSummary(v: unknown): v is Summary {
  const s = v as Record<string, unknown> | null;
  if (typeof s !== "object" || s === null || typeof s.startDate !== "number") return false;
  if (typeof s.ntsNumber !== "object" || s.ntsNumber === null) return false;
  const texts = optional(s.fairwayName, "string") && optional(s.locationName, "string") && optional(s.limitationCode, "string");
  return texts && optional(s.endDate, "number") && (s.location === undefined || s.location === null || Array.isArray(s.location));
}

function allSummaries(v: unknown): v is Summary[] {
  return Array.isArray(v) && v.every(isSummary);
}

function shapeError(url: string): UpstreamError {
  return new UpstreamError({ source: "rws", status: 200, message: "frp API (vaarweginformatie.nl) answered in an unexpected shape", url, reason: "status" });
}

const summaries = Effect.fn("rws.ntsSummaries")(function* (group: "BLOCKED" | "HINDERANCE", from: number, until: number) {
  const url = `${FRP}/nts/summaries?validFrom=${from}&validUntil=${until}&ntsTypes=FTM&limitationGroup=${group}`;
  const raw = yield* (yield* Upstream).json<unknown>({
    source: "rws",
    url,
    breakerKey: BREAKER,
    throttle: { key: BREAKER, perSecond: 2 },
    cache: { key: url, ttlSeconds: 300, staleSeconds: 3_600, valid: allSummaries },
  });
  if (!allSummaries(raw)) return yield* shapeError(url);
  return raw;
});

function ntsId(s: Summary): string {
  return `${s.ntsNumber.year ?? "?"}-${s.ntsNumber.number ?? "?"}`;
}

/** NtS joins several fairways with a tab ("Middenhaven te Medemblik\tWesterhaven, …"). */
function fairwayMatches(s: Summary, q: string): boolean {
  return (s.fairwayName ?? "").split("\t").some((f) => normalise(f).includes(q));
}

function toClosure(s: Summary): Closure {
  const p = s.location?.[0];
  return {
    nts: ntsId(s),
    object: s.locationName?.trim() || null,
    vaarweg: s.fairwayName?.split("\t").join(" / ") || null,
    beperking: s.limitationCode ?? null,
    van: amsterdamIso(s.startDate),
    tot: typeof s.endDate === "number" ? amsterdamIso(s.endDate) : null,
    lat: typeof p?.lat === "number" ? p.lat : null,
    lon: typeof p?.lon === "number" ? p.lon : null,
  };
}

function selected(all: Summary[], i: ClosuresInput): Summary[] {
  const seen = new Set<string>();
  const vaarweg = i.vaarweg === undefined ? undefined : normalise(i.vaarweg);
  const naam = i.naam === undefined ? undefined : normalise(i.naam);
  const out: Summary[] = [];
  for (const s of all) {
    const key = String(s.ntsSummaryId ?? ntsId(s));
    if (seen.has(key)) continue;
    seen.add(key);
    if (vaarweg !== undefined && !fairwayMatches(s, vaarweg)) continue;
    if (naam !== undefined && !normalise(s.locationName ?? "").includes(naam)) continue;
    out.push(s);
  }
  return out.sort((a, b) => a.startDate - b.startDate);
}

const reason = Effect.fn("rws.ntsReason")(function* (s: Summary) {
  const url = `${FRP}/ftm/${s.ntsNumber.organisation ?? "Rijkswaterstaat"}-${s.ntsNumber.year}-${s.ntsNumber.number}`;
  const d = yield* (yield* Upstream).json<{ reasonCode?: unknown; contents?: unknown } | null>({
    source: "rws",
    url,
    breakerKey: BREAKER,
    throttle: { key: BREAKER, perSecond: 2 },
    cache: { key: url, ttlSeconds: 3_600, valid: (v) => typeof v === "object" && v !== null },
  });
  if (typeof d !== "object" || d === null) return yield* shapeError(url);
  const tekst = typeof d.contents === "string" ? d.contents.replace(/\s+/g, " ").trim().slice(0, TEXT_MAX) || null : null;
  return { reden: typeof d.reasonCode === "string" ? d.reasonCode : null, tekst };
});

/** A failed detail keeps the row: the closure itself is known. */
const withReason = Effect.fn("rws.ntsWithReason")(function* (s: Summary): Effect.fn.Return<Closure, never, Upstream> {
  const row = toClosure(s);
  return yield* reason(s).pipe(
    Effect.map((r): Closure => ({ ...row, ...r })),
    Effect.catch((e) => Effect.succeed<Closure>({ ...row, reden: null, tekst: null, fout: e._tag === "UpstreamError" ? e.message : "source unavailable" })),
  );
});

export const closuresAt = Effect.fn("rws.closuresAt")(function* (i: ClosuresInput, now: number): Effect.fn.Return<
  { aantal: number; stremmingen: Closure[]; let: string[]; bron: string; url: string },
  ToolInputError | UpstreamError | SourceUnavailable,
  Upstream
> {
  const [from, until] = yield* fromPure(() => closuresPeriod(i.van, i.tot, now));
  const groups: ("BLOCKED" | "HINDERANCE")[] = i.ookHinder ? ["BLOCKED", "HINDERANCE"] : ["BLOCKED"];
  const lists = yield* Effect.forEach(groups, (g) => summaries(g, from, until), { concurrency: 2 });
  const rows = selected(lists.flat(), i);
  // metReden is one request per row: at most 20 rows, whatever limit says
  const limit = i.metReden ? Math.min(i.limit, MAX_WITH_REASON) : i.limit;
  const page = rows.slice(0, limit);
  const stremmingen = i.metReden ? yield* Effect.forEach(page, withReason, { concurrency: 2 }) : page.map(toClosure);
  const clamped = limit < i.limit && rows.length > limit ? [`metReden shows at most ${MAX_WITH_REASON} notices; ${rows.length} match: narrow with vaarweg, naam or the period.`] : [];
  return { aantal: rows.length, stremmingen, let: [EXPERIMENTAL, ...clamped], bron: BRON, url: NTS_URL };
});

export const closures = Effect.fn("rws.closures")(function* (i: ClosuresInput) {
  return yield* closuresAt(i, yield* Clock.currentTimeMillis);
});
