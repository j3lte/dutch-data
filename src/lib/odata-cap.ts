/**
 * The v3 row cap of the CBS OData platform: ODataApi answers HTTP 500 "…less than 10000 records…" above 10 000 rows.
 */
import { UpstreamError } from "../core/errors.ts";

/** v3 ODataApi row cap (HTTP 500 above). */
export const V3_CAP = 10_000;

const CAP_MESSAGE = /less than 10000 records/;

/** Whether the raw 500 body is the row cap (dataderden's plain text can be longer than the parsed message keeps). */
export function isRowCap(body: string): boolean {
  return CAP_MESSAGE.test(body);
}

/** The row-cap 500 where nothing falls back to the Feed: a refusal of `source` (never retried, never a stale fallback). */
export function capAsUpstream(source: string, body: string, message: string): UpstreamError | undefined {
  return isRowCap(body) ? new UpstreamError({ source, status: 500, message, reason: "refused" }) : undefined;
}
