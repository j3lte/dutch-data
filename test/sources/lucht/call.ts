/** Shared by the series and forecast tests: calling a tool through the schema and the runner, a fake Luchtmeetnet. */
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { json, type Route } from "../../support/effect.ts";
import seedFile from "../../../src/sources/lucht/stations-seed.json" with { type: "json" };
import type { Seed } from "../../../src/sources/lucht/stations.ts";

export const HOUR = 3_600_000;
/** Far enough ahead of the wall clock that `drive` never moves the TestClock past it. */
export const NOW = Date.parse("2099-12-21T10:30:00Z");

export type Obj = Record<string, unknown>;

/** Runs `eff` with the TestClock at `now`. */
export function atNow<A, E, R>(eff: Effect.Effect<A, E, R>, now = NOW): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    yield* TestClock.setTime(now);
    return yield* eff;
  });
}

/** Decode like the CLI, then run the handler. */
export function callE(tool: ToolDef, input: Obj = {}): Effect.Effect<Obj, unknown, ToolServices> {
  const decoded = Schema.decodeUnknownEffect(tool.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => tool.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

/** The whole runner: decode, handler, error mapping, TOON text. */
export function viaRunner(tool: ToolDef, input: Obj, format: "toon" | "json" = "json") {
  return runTool(tool, input, { decode: true, deadline: false, format });
}

export function stamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}+00:00`;
}

export function page<T>(data: T[], n: number, last: number): unknown {
  return { pagination: { first_page: 1, prev_page: Math.max(1, n - 1), current_page: n, last_page: last, next_page: Math.min(last, n + 1), page_list: Array.from({ length: last }, (_, i) => i + 1) }, data };
}

export interface Gen {
  /** Formulas an unfiltered /measurements answers with. */
  formulas: string[];
  /** The value of a formula at the hour that ends at `end`; null leaves the hour out. */
  value(formula: string, end: number): number | null;
}

function ends(start: number, end: number): number[] {
  const out: number[] = [];
  // the range is inclusive at both ends, as the API's
  for (let e = Math.ceil(start / HOUR) * HOUR; e <= end; e += HOUR) out.push(e);
  return out;
}

function slice<T>(all: T[], n: number, size: number): unknown {
  const last = Math.max(1, Math.ceil(all.length / size));
  return page(all.slice((n - 1) * size, n * size), n, last);
}

/** A fake /measurements and /lki generated from `g`, paged like the API (1000 and 100 rows per page). */
export function seriesRoute(g: Gen, other: Route = () => undefined): Route {
  return (u, c) => {
    const n = Number(u.searchParams.get("page") ?? 1);
    const start = Date.parse(u.searchParams.get("start") ?? "");
    const end = Date.parse(u.searchParams.get("end") ?? "");
    if (u.pathname === "/open_api/measurements") {
      const only = u.searchParams.get("formula");
      const rows = ends(start, end).flatMap((e) =>
        (only ? [only] : g.formulas).flatMap((f) => {
          const v = g.value(f, e);
          return v === null ? [] : [{ station_number: u.searchParams.get("station_number"), formula: f, value: v, timestamp_measured: stamp(e), timestamp_measured_start: stamp(e - HOUR), timestamp_measured_end: stamp(e) }];
        }),
      );
      return json(slice(rows, n, 1000));
    }
    if (u.pathname === "/open_api/lki") {
      const rows = ends(start, end).flatMap((e) => {
        const v = g.value("LKI", e);
        return v === null ? [] : [{ station_number: u.searchParams.get("station_number"), value: v, timestamp_measured: stamp(e) }];
      });
      return json(slice(rows, n, 100));
    }
    return other(u, c);
  };
}

/** A Locatieserver that finds every place at the Dam in Amsterdam. */
export const pdokDam: Route = (u) =>
  u.hostname === "api.pdok.nl" ? json({ response: { numFound: 1, start: 0, docs: [{ type: "adres", weergavenaam: "Dam 1, 1012JS Amsterdam", centroide_ll: "POINT(4.8926 52.3731)", gemeentecode: "0363" }] } }) : undefined;

/** The station list (the committed (real) seed's numbers, so the index is the seed), then `seriesRoute`. */
export function luchtRoute(g: Gen, other: Route = pdokDam): Route {
  const list: Route = (u) => (u.pathname === "/open_api/stations" ? json(page((seedFile as unknown as Seed).stations.map((s) => ({ number: s.number, location: s.location })), 1, 1)) : undefined);
  const series = seriesRoute(g, other);
  return (u, c) => list(u, c) ?? series(u, c);
}
