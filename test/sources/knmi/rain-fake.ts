/** A fake `monv/reeksen` (rain gauges): the live answer's shape, with generated rows. */
import { addDays } from "../../../src/lib/dates.ts";
import { RAIN_STATIONS } from "../../../src/sources/knmi/rain-stations.ts";
import { text, type Route } from "../../support/effect.ts";
import { fixtureText } from "./helpers.ts";

/** RD in tenths of mm; null = a row with an empty cell; undefined = no row at all (how the service shows most gaps). */
export type Rain = (stn: number, datum: string) => number | null | undefined;

/** The newest published day in the fake, as on 2026-12-21. */
export const RAIN_END = "2026-11-30";
export const TOO_MANY = "<html><body>De query geeft te veel resultaten terug. Pas uw parameters aan!</body></html>";

const HEADER = fixtureText("rain.csv").split("\n").filter((l) => l.startsWith("#")).join("\n");
const iso = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;

export function rainDay(_stn: number, datum: string): number {
  return Number(datum.slice(8, 10));
}

/**
 * `stns=ALL` answers for two gauges, enough to tell the newest day. `unknown` codes answer a 500, as the
 * service does; it sends every row of 733 twice, as the service does too. */
export function rainRoute(rain: Rain = rainDay, o: { end?: string; unknown?: readonly number[] } = {}): Route {
  const end = o.end ?? RAIN_END;
  const known = new Set(RAIN_STATIONS.map((s) => s.code));
  return (u) => {
    if (u.hostname !== "www.daggegevens.knmi.nl" || !u.pathname.endsWith("/monv/reeksen")) return undefined;
    const q = u.searchParams;
    const all = q.get("stns") === "ALL";
    const stns = all ? [550, 666] : (q.get("stns") ?? "").split(":").map(Number);
    if (stns.some((s) => !known.has(s) || o.unknown?.includes(s))) return text("<html>Internal Server Error</html>", 500, "text/html");
    const out: string[] = [];
    for (const s of stns) {
      for (let d = iso(q.get("start") ?? ""); d <= iso(q.get("end") ?? ""); d = addDays(d, 1)) {
        const v = d > end ? undefined : all ? 1 : rain(s, d);
        if (v === undefined) continue;
        const line = `${String(s).padStart(5)},${d.replaceAll("-", "")},${String(v ?? "").padStart(5)}`;
        out.push(line);
        if (s === 733) out.push(line);
      }
    }
    return out.length > 100_000 ? text(TOO_MANY, 200, "text/html") : text([HEADER, ...out].join("\n"));
  };
}
