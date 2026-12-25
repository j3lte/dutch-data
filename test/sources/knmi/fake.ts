/** A fake KNMI klimatologie endpoint and a tool call like the CLI's, for the knmi tool tests. */
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { addDays } from "../../../src/lib/dates.ts";
import { source } from "../../../src/sources/knmi/index.ts";
import { text, type Route } from "../../support/effect.ts";
import { fixtureText } from "./helpers.ts";

/** 2026-12-21 12:00 UTC: today 2026-12-21, latest data 2026-12-19. */
export const NOW = Date.parse("2026-12-21T12:00:00Z");

/** A cell of the generated answer; null = empty. */
export type Cell = (stn: number, datum: string, hour: number | null, code: string) => number | null;

export function defaultCell(stn: number, datum: string, hour: number | null, code: string): number {
  return 100 + (stn % 10) * 3 + Number(datum.slice(8, 10)) + (hour ?? 0) + code.length;
}

const HEADER = fixtureText("all-daily.csv")
  .split("\n")
  .filter((l) => l.startsWith("#") && !/^#\s*STN,YYYYMMDD/.test(l))
  .join("\n");

function rowsOf(stns: number[], codes: string[], days: string[], hours: boolean, cell: Cell): string[] {
  const out: string[] = [];
  for (const stn of stns) {
    for (const day of days) {
      for (const h of hours ? Array.from({ length: 24 }, (_, i) => i + 1) : [null]) {
        const values = codes.map((c) => String(cell(stn, day, h, c) ?? "").padStart(5));
        const hh = h === null ? "" : `${String(h).padStart(3)},`;
        out.push(`${String(stn).padStart(5)},${day.replaceAll("-", "")},${hh}${values.join(",")}`);
      }
    }
  }
  return out;
}

function daysFrom(a: string, b: string): string[] {
  const out: string[] = [];
  const iso = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  for (let d = iso(a); d <= iso(b); d = addDays(d, 1)) out.push(d);
  return out;
}

/** The endpoint: `stns=ALL` answers the real fixture, everything else a generated answer for the URL asked. */
export function knmiRoute(cell: Cell = defaultCell): Route {
  return (u) => {
    if (u.hostname !== "www.daggegevens.knmi.nl") return undefined;
    const q = u.searchParams;
    if (q.get("stns") === "ALL") return text(fixtureText("all-daily.csv"));
    const hourly = u.pathname.endsWith("/uurgegevens");
    const codes = (q.get("vars") ?? "").split(":");
    const stns = (q.get("stns") ?? "").split(":").map(Number);
    const days = daysFrom((q.get("start") ?? "").slice(0, 8), (q.get("end") ?? "").slice(0, 8));
    const column = `# STN,YYYYMMDD,${hourly ? "HH," : ""}${codes.map((c) => c.padStart(5)).join(",")}`;
    return text([HEADER, column, ...rowsOf(stns, codes, days, hourly, cell)].join("\n"));
  };
}

export function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** The tool as a run: decode the input, then the handler, on a clock set to `now`. */
export function callE(name: string, input: Record<string, unknown> = {}, now = NOW): Effect.Effect<Record<string, unknown>, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.andThen(TestClock.setTime(now), Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Record<string, unknown>, unknown, ToolServices>));
}

export function rows(r: Record<string, unknown>): Record<string, unknown>[] {
  return r.rijen as Record<string, unknown>[];
}

export function notes(r: Record<string, unknown>): string {
  return ((r.notities as string[] | undefined) ?? []).join(" | ");
}

/** `route`, but the profile answer (`stns=ALL`) shows these stations without any SQ value: they measure no zon. */
export function withoutSun(base: Route, codes: readonly number[]): Route {
  return (u, c) => {
    const r = base(u, c);
    if (u.searchParams.get("stns") !== "ALL" || !r) return r;
    return Promise.resolve(r).then(async (res) => {
      if (!res) return res;
      const body = (await res.text())
        .split("\n")
        .map((l) => {
          const f = l.split(",");
          return !l.startsWith("#") && codes.includes(Number(f[0])) && f.length > 4 ? [...f.slice(0, 4), "     ", ...f.slice(5)].join(",") : l;
        })
        .join("\n");
      return text(body);
    });
  };
}

/** `route`, but without the rows of these stations ("all": the header alone, as during a fault at KNMI). */
export function withoutRows(base: Route, stations: (u: URL) => readonly number[] | "all"): Route {
  return async (u, c) => {
    const r = await base(u, c);
    if (!r) return r;
    const gone = stations(u);
    const keep = (l: string) => l.startsWith("#") || (gone !== "all" && !gone.includes(Number(l.split(",", 1)[0])));
    return text((await r.text()).split("\n").filter(keep).join("\n"));
  };
}
