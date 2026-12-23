/**
 * rdw_parking: what to say when a gemeente has no area of the asked soort. Gemeenten also register permits and blue
 * zones under codes of their own (BEWONERP, VERGUNALG, BLAUWEZ, BZONE, …): naming those is safer than widening a soort,
 * as other gemeenten register one area under several codes.
 */
import { Effect } from "effect";
import type { AppConfig } from "../../core/config.ts";
import type { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { Row } from "./client.ts";
import { rdwDate } from "./dates.ts";
import { textOrNull } from "./fields.ts";
import { firstRound, gebiedRows, type Scope } from "./parking-query.ts";
import { entriesOf, newest, rowPair } from "./parking-rows.ts";

const CODES_MAX = 12;
const FREE = "That does not mean parking is free: see the gemeente's website or the verordening in bekendmakingen_search.";
/** Codes a soort already asks for: they are no other name for what was asked. */
const OWN_SOORT: ReadonlySet<string> = new Set(["GARAGEP", "PARKRIDE", "PARKEREN", "BETAALDP", "VERGUNP", "VERGUNZ"]);
const NONE: ReadonlyMap<string, string> = new Map([
  ["betaald", `This gemeente registers no paid zones with RDW. ${FREE}`],
  ["vergunning", `This gemeente registers no permit zones with RDW. ${FREE}`],
]);

/** Current areas per usage id that no soort asks for, most first. */
export function otherCodes(areas: readonly Row[], gebied: readonly Row[], today: string): [string, number][] {
  const periods = newest(gebied, "startdatearea");
  const count = new Map<string, number>();
  for (const r of areas) {
    const code = textOrNull(r.usageid);
    const end = rdwDate(periods.get(rowPair(r))?.enddatearea);
    if (code === null || OWN_SOORT.has(code) || (end !== null && end < today)) continue;
    count.set(code, (count.get(code) ?? 0) + 1);
  }
  return [...count].sort(([a, n], [b, m]) => m - n || a.localeCompare(b));
}

/** The sentence that there are none; nothing for a soort that needs none. */
export function noneNote(soort: string): string[] {
  const none = NONE.get(soort);
  return none ? [none] : [];
}

function codesText(codes: readonly [string, number][]): string[] {
  const [first] = codes;
  if (!first) return [];
  const listed = codes.slice(0, CODES_MAX).map(([code, n]) => `${code} ${n}`);
  const rest = codes.length - listed.length;
  return [`Registered under other codes: ${listed.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}; soort alle with zoek ${first[0]} (or another of these codes) lists them.`];
}

/** The sentence naming the other usage codes of the scope. */
export const codesNote = Effect.fn("rdw.parking.codes")(function* (scope: Scope, today: string): Effect.fn.Return<string[], UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const areas = yield* firstRound(scope, []);
  const gebied = yield* gebiedRows([...entriesOf(areas).values()]);
  return codesText(otherCodes(areas, gebied, today));
});
