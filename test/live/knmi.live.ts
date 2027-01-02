/**
 * Live smoke tests against KNMI's klimatologie script endpoints (www.daggegevens.knmi.nl, keyless). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live knmi [case]`. De Bilt (260) and fixed past dates keep the answers stable.
 * KNMI announced it will retire these endpoints ("stopt binnenkort", checked 2026-12-21): a failing case here that
 * reads "did not answer with data" means the shutdown has happened.
 */
import { rainUrl } from "../../src/sources/knmi/client.ts";
import seed from "../../src/sources/knmi/rain-stations.json" with { type: "json" };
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
    name: "daily: 367 days are refused with a link to KNMI's own CSV, which answers them as a file",
    async run() {
      const error: unknown = await obj("knmi_daily", { stations: ["260"], van: "2024-01-01", tot: "2025-01-01" }).then(
        () => null,
        (e: unknown) => e,
      );
      const url = (error as { hint?: string } | null)?.hint?.split("\n").at(-1) ?? "";
      assert(url.startsWith("https://"), `no link: ${String((error as { hint?: string } | null)?.hint)}`);
      const res = await fetch(url);
      assert(res.status === 200, `status ${res.status}`);
      const disposition = res.headers.get("content-disposition") ?? "";
      assert(disposition.includes("attachment"), `content-disposition: ${disposition}`);
      const lines = (await res.text()).split("\n").filter((l) => l.trim() !== "");
      assert(lines.some((l) => l.startsWith("#")), "no # lines");
      const data = lines.filter((l) => !l.startsWith("#"));
      assert(data.length === 367, `data rows: ${data.length}`);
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
  {
    name: "rain: Winterswijk July 2024 is 121.6 mm",
    async run() {
      const r = await obj("knmi_rain", { stations: ["666"], van: "2024-07" });
      const row = rows(r.rijen)[0];
      assert(row?.rdSom === 121.6 && row.rdMax === 39 && row.rdMaxDatum === "2024-07-13" && row.compleet === true, `row: ${JSON.stringify(row)}`);
    },
  },
  {
    // KNMI sends every row of 733 twice; its whole history is over the endpoint's row cap in one request
    name: "rain: Ritthem (733) counts each day once, also over its whole history",
    async run() {
      const row = rows((await obj("knmi_rain", { stations: ["733"], van: "2024-07" })).rijen)[0];
      assert(row?.rdSom === 112.8 && row.compleet === true, `row: ${JSON.stringify(row)}`);
      const all = await obj("knmi_rain", { stations: ["733"], van: "1855", tot: "2024", per: "periode" });
      const share = Number(rows(all.stations)[0]?.dekking);
      assert(rows(all.rijen).length === 1 && share > 0.5 && share <= 1, `stations: ${JSON.stringify(all.stations)}`);
    },
  },
  {
    name: "rain bij Valkenburg: a gauge within 10 km saw the July 2021 cloudburst",
    async run() {
      const r = await obj("knmi_rain", { bij: "Valkenburg aan de Geul", van: "2021-07-12", tot: "2021-07-16", per: "dag" });
      const st = rows(r.stations)[0];
      assert(Number(st?.afstandKm) < 10 && Number(st?.dekking) >= 0.9, `station: ${JSON.stringify(st)}`);
      assert(rows(r.rijen).some((x) => Number(x.RD) > 40), `rows: ${JSON.stringify(r.rijen)}`);
    },
  },
  {
    name: "rain: the current year ends at KNMI's newest gauge day, at most 60 days ago",
    async run() {
      const year = new Date().toISOString().slice(0, 4);
      const r = await obj("knmi_rain", { stations: ["550"], van: `${Number(year) - 1}`, tot: year, per: "periode" });
      const end = /(?:data tot|run to) (\d{4}-\d\d-\d\d)/.exec(String((r.notities as string[]).join(" ")))?.[1] ?? "";
      const days = (Date.now() - Date.parse(end)) / 86_400_000;
      assert(days > 0 && days < 60, `newest day ${end}`);
    },
  },
  {
    // refresh with `uv run scripts/knmi-rain-stations.py` when this fails
    name: "rain stations: the seed holds exactly the gauges of KNMI's header",
    async run() {
      const body = await (await fetch(rainUrl("ALL", "2024-07-01", "2024-07-01"))).text();
      const head = new Set([...body.matchAll(/^# +(\d+) +\S.*$/gm)].map((m) => Number(m[1])));
      const have = new Set([...seed.stations.map((s) => Number(s[0])), ...seed.empty]);
      assert(head.size > 600, `header lists ${head.size} stations`);
      const fresh = [...head].filter((c) => !have.has(c));
      const gone = [...have].filter((c) => !head.has(c));
      assert(!fresh.length && !gone.length, `not in the seed: ${fresh.join()}; not at KNMI: ${gone.join()}`);
    },
  },
];
