/**
 * The v3 row cap of the CBS OData platform (opendata.cbs.nl, dataderden.cbs.nl): ODataApi answers HTTP 500
 * "…less than 10000 records…" above 10 000 rows; the ODataFeed variant of the same URL pages by 10 000 via
 * `odata.nextLink`. Shared with politie (dataderden) through lib.ts.
 */
import { Data, Effect } from "effect";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { followNextLinks, getJson, type ODataSpec, type PageLike } from "../../core/http/odata.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { RawRow } from "../../lib/odata.ts";

/** v3 ODataApi row cap (HTTP 500 above). */
export const V3_CAP = 10_000;

const CAP_MESSAGE = /less than 10000 records/;

/** v3 ODataApi refused a result over 10 000 rows: retry on the ODataFeed. */
export class CapError extends Data.TaggedError("CapError")<{ message: string }> {}

/** The row-cap 500 as a CapError (`refuse` of getJson: failed without a retry, the Feed answers it). */
export function capRefusal(body: string, message: string): CapError | undefined {
  // the raw body: dataderden's plain-text cap message can be longer than the parsed message keeps
  return CAP_MESSAGE.test(body) ? new CapError({ message }) : undefined;
}

/** The row-cap 500 where nothing falls back to the Feed: a refusal of `source` (never retried, never a stale fallback). */
export function capAsUpstream(source: string, body: string, message: string): UpstreamError | undefined {
  return CAP_MESSAGE.test(body) ? new UpstreamError({ source, status: 500, message, reason: "refused" }) : undefined;
}

export interface V3Options extends Omit<ODataSpec, "refuse"> {
  /** Go straight to the ODataFeed (needed for $skip and above the cap). */
  feed?: boolean;
  /** Stop following Feed pages once this many rows are in. */
  max?: number;
}

type V3Error = UpstreamError | SourceUnavailable;

/** Rows of a v3 ODataApi URL; above the row cap (or with `feed`) the ODataFeed pages of 10 000 instead. */
export function v3Fetch<T = RawRow>(url: string, v: V3Options): Effect.Effect<T[], V3Error, Upstream> {
  return Effect.gen(function* () {
    const { feed, max, ...spec } = v;
    // the fallback below depends on the cap being recognised, whatever options the caller passes
    const o: ODataSpec<CapError> = { ...spec, refuse: capRefusal };
    const feedUrl = url.replace("/ODataApi/", "/ODataFeed/");
    const viaFeed = getJson<PageLike<T>, CapError>(feedUrl, o);
    const first = feed ? viaFeed : getJson<PageLike<T>, CapError>(url, o).pipe(Effect.catchTag("CapError", () => viaFeed));
    const page = yield* first.pipe(Effect.catchTag("CapError", (e) => Effect.fail(capToUpstream(spec.source, e, feedUrl))));
    const rest = yield* followNextLinks<T>(page["odata.nextLink"], { ...spec, max: max ?? Number.POSITIVE_INFINITY, seed: page.value ?? [] });
    return rest.rows;
  });
}

/** A cap refusal from the Feed itself (it pages, so it should not happen): a refusal, not a defect. */
function capToUpstream(source: string, e: CapError, url: string): UpstreamError {
  return new UpstreamError({ source, status: 500, message: e.message, url, reason: "refused" });
}
