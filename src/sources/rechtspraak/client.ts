/**
 * HTTP access for Open Data van de Rechtspraak (data.rechtspraak.nl, XML) and Open Rechtspraak
 * (openrechtspraak.nl, JSON). Retries, backoff and the User-Agent come from src/http-client.ts.
 *
 * Service rules (rechtspraak.nl open-data page): "niet mogelijk meer dan 10 requests/calls per seconde" and no
 * full-set downloads. One module-level throttle (8/s) covers every request of this source, Open Rechtspraak
 * included (it documents no limit; sharing the throttle keeps us polite), and the tools cap pages and documents
 * per call (SCAN_MAX, DOC_MAX).
 */
import { UpstreamError } from "../../errors.ts";
import { fetchJson, readText, request, Throttle } from "../../http-client.ts";

export const SOURCE = "rechtspraak";
export const BASE = "https://data.rechtspraak.nl";
export const ORS_BASE = "https://openrechtspraak.nl/api/v1";

/** Server maximum for `max` on /uitspraken/zoeken. */
export const PAGE_MAX = 1000;
/** Max search pages per call (5 000 ECLIs): no bulk downloads. */
export const SCAN_MAX = 5;
/** Max documents fetched per call. */
export const DOC_MAX = 50;
/** Open Rechtspraak's maximum `limit`. */
export const ORS_PAGE_MAX = 100;
/** Requests per second, under the service's 10/s. */
export const REQUESTS_PER_SECOND = 8;
/**
 * In-flight requests per tool call (`pool` limit); the throttle spaces their starts. The service is not sized for
 * spikes. The pool only keeps the throttle queue short: a request's timeout starts before it waits for its slot.
 */
export const CONCURRENCY = 4;

export const HOUR_S = 3_600;
export const DAY_S = 86_400;
/** Value lists change a few times a year. */
export const LIST_TTL = 30 * DAY_S;
/** A ruling's metadata and text rarely change after publication. */
export const DOC_TTL = 30 * DAY_S;
/** Search pages and counts: new rulings arrive daily. */
export const SEARCH_TTL = HOUR_S;
/** Open Rechtspraak (judges, linked rulings) lags months behind anyway. */
export const ORS_TTL = DAY_S;

/** Deep `from` offsets take 7–10 s and a page of 1000 entries is ~550 KB: more than the 15 s default allows. */
const TIMEOUT_MS = 60_000;

export const throttle = new Throttle(REQUESTS_PER_SECOND);

const BOM = /^\uFEFF/;

/** `application/problem+json` body of a 400 → its validation messages ("The value '2024-13-45' is not valid."). */
function problemMessage(body: string): string {
  try {
    const j = JSON.parse(body) as { errors?: Record<string, string[]>; title?: string };
    if (j.errors) return Object.values(j.errors).flat().join("; ");
    if (j.title) return j.title;
  } catch {
    // not JSON
  }
  return body.trim().slice(0, 300);
}

/**
 * GET an XML resource of data.rechtspraak.nl. Throws UpstreamError (status 404 for an unknown ECLI; 400 with the
 * service's validation message).
 */
export async function getXml(url: string): Promise<string> {
  const res = await request(url, {
    source: SOURCE,
    throttle,
    timeoutMs: TIMEOUT_MS,
    headers: { accept: "application/xml, application/atom+xml" },
    allowStatus: [400],
  });
  const body = await readText(res, { source: SOURCE });
  if (res.status === 400) throw new UpstreamError(SOURCE, 400, problemMessage(body), url);
  return body.replace(BOM, "");
}

/** GET a JSON route of Open Rechtspraak (`path` relative to /api/v1). Uncached: callers cache parsed results. */
export function getOrsJson<T>(path: string): Promise<T> {
  return fetchJson<T>(`${ORS_BASE}/${path}`, { source: SOURCE, throttle, timeoutMs: TIMEOUT_MS });
}

export function isNotFound(err: unknown): boolean {
  return err instanceof UpstreamError && err.status === 404;
}
