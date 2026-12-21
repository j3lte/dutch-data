/**
 * Live smoke tests against KNMI's klimatologie script endpoints (www.daggegevens.knmi.nl, keyless). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live knmi [case]`. De Bilt (260) and fixed past dates keep the answers stable.
 * KNMI announced it will retire these endpoints ("stopt binnenkort", checked 2026-12-21): a failing case here that
 * reads "did not answer with data" means the shutdown has happened.
 */
import { callTool } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown> = {}): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), "expected an array");
  return x as Row[];
}

export const cases: LiveCase[] = [
  {
    name: "stations: De Bilt (260) with data since 1901",
    async run() {
      const r = await obj("knmi_stations", {});
      const list = rows(r.stations);
      const bilt = list.find((s) => s.code === 260);
      assert(bilt, `no station 260 in ${list.length} stations`);
      assert(bilt.sinds === 1901 && bilt.tot === null && bilt.actief === true, `De Bilt: ${JSON.stringify(bilt)}`);
      assert(list.some((s) => s.actief === false), "no closed station listed");
    },
  },
  {
    name: "daily: De Bilt December 2025 has 31 days with TG and a legend",
    async run() {
      const r = await obj("knmi_daily", { stations: ["260"], van: "2025-12" });
      const list = rows(r.rijen);
      assert(list.length === 31, `rows: ${list.length}`);
      assert(list.every((x) => typeof x.TG === "number" && x.station === 260), "a day without TG");
      assert(typeof (r.variabelen as Row).TG === "string", "legend lacks TG");
    },
  },
  {
    name: "hourly: De Bilt 2025-12-10 has 24 hours, local time",
    async run() {
      const r = await obj("knmi_hourly", { stations: ["260"], van: "2025-12-10" });
      const list = rows(r.rijen);
      assert(list.length === 24, `rows: ${list.length}`);
      assert(String(list[0]?.tijd).startsWith("2025-12-10T01:00:00+01:00"), `first tijd: ${String(list[0]?.tijd)}`);
      assert(typeof list[0]?.T === "number", "no T");
    },
  },
  {
    name: "summary: De Bilt per year 2020-2024 has 5 rows",
    async run() {
      const r = await obj("knmi_summary", { stations: ["260"], van: "2020", tot: "2024", per: "jaar" });
      const list = rows(r.rijen);
      assert(list.length === 5, `rows: ${list.length}`);
      assert(list.map((x) => x.periode).join() === "2020,2021,2022,2023,2024", `periodes: ${list.map((x) => x.periode).join()}`);
      const t = Number(list[0]?.tgGem);
      assert(t > 8 && t < 13, `tgGem 2020: ${t}`);
    },
  },
  {
    name: "bij Maastricht: nearest station is 380",
    async run() {
      const r = await obj("knmi_daily", { bij: "Maastricht", van: "2025-12-01", tot: "2025-12-03" });
      const st = rows(r.stations);
      assert(st[0]?.code === 380, `station: ${JSON.stringify(st)}`);
      const s = await obj("knmi_stations", { bij: "Maastricht", limit: 3 });
      assert(rows(s.stations)[0]?.code === 380, "knmi_stations bij Maastricht");
    },
  },
];
