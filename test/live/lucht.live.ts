/**
 * Live smoke tests against Luchtmeetnet (api.luchtmeetnet.nl, 100 requests per 5 minutes). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live lucht [case]`. About 25 requests in total: the station list (5, cached for
 * the other cases), the nationwide now windows (about 5), yesterday and today of one station (about 4), the forecast (5) and the
 * seed drift check (5 list pages, fetched directly because the tools cache them).
 */
import seedFile from "../../src/sources/lucht/stations-seed.json" with { type: "json" };
import { callTool } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

const STATION = "NL49014"; // Amsterdam-Vondelpark: measures NO2, PM10, PM25, O3
const BASE = "https://api.luchtmeetnet.nl/open_api";

async function obj(name: string, input: Record<string, unknown> = {}): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), "expected an array");
  return x as Row[];
}

function ymd(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
}

/** Every station number of the live list, page by page with a pause (the same limit as everyone else). */
async function liveNumbers(): Promise<Set<string>> {
  const out = new Set<string>();
  for (let page = 1, last = 1; page <= last; page++) {
    const res = await fetch(`${BASE}/stations?page=${page}`);
    assert(res.ok, `stations page ${page}: ${res.status}`);
    const body = (await res.json()) as { pagination: { last_page: number }; data: { number: string }[] };
    last = body.pagination.last_page;
    for (const s of body.data) out.add(s.number);
    await new Promise((r) => setTimeout(r, 1000));
  }
  return out;
}

export const cases: LiveCase[] = [
  {
    name: "stations near an address, nearest first",
    async run() {
      const r = await obj("lucht_stations", { bij: "Dam 1, Amsterdam", limit: 3 });
      const s = rows(r.stations);
      assert(s.length === 3 && Number(r.totaal) > 50, `stations: ${s.length} of ${String(r.totaal)}`);
      assert(typeof s[0]?.afstandKm === "number" && Number(s[0].afstandKm) <= Number(s[2]?.afstandKm), "not nearest first");
      assert(r.bronvermelding === "bron: www.luchtmeetnet.nl", "no attribution");
    },
  },
  {
    name: "now at one station",
    async run() {
      const r = await obj("lucht_now", { stations: [STATION] });
      const s = rows(r.stations)[0];
      assert(s?.nummer === STATION && typeof s.tijd === "string", "no row with a time");
      assert(["NO2", "PM10", "PM25", "O3"].some((f) => typeof s[f] === "number"), "no value");
      assert(typeof r.ongevalideerd === "string" && r.bronvermelding === "bron: www.luchtmeetnet.nl", "notes missing");
    },
  },
  {
    name: "series since yesterday is hourly",
    async run() {
      const r = await obj("lucht_series", { station: STATION, stoffen: ["NO2", "LKI"], van: ymd(1) });
      const h = rows(r.uren);
      assert(h.length >= 24, `hours: ${h.length}`);
      assert(h.some((x) => typeof x.NO2 === "number"), "no NO2 values");
      assert(typeof r.lkiNotitie === "string" && r.bronvermelding === "bron: www.luchtmeetnet.nl", "notes missing");
    },
  },
  {
    name: "forecast for an address",
    async run() {
      const r = await obj("lucht_forecast", { plaats: "Coolsingel 40, Rotterdam" });
      const h = rows(r.uren);
      assert(h.length >= 12, `forecast hours: ${h.length}`);
      assert(h.every((x) => typeof x.tijd === "string") && h.some((x) => typeof x.NO2 === "number"), "forecast rows");
      assert(Array.isArray(r.notities) && r.bronvermelding === "bron: www.luchtmeetnet.nl", "notes missing");
    },
  },
  {
    name: "seed against the live station list",
    async run() {
      const live = await liveNumbers();
      const seed = new Set(seedFile.stations.map((s) => s.number));
      const added = [...live].filter((n) => !seed.has(n)).sort();
      const removed = [...seed].filter((n) => !live.has(n)).sort();
      console.error(`seed checked ${seedFile.checked}: ${seed.size} stations, live ${live.size}; new in live: [${added.join(", ")}]; gone from live: [${removed.join(", ")}]`);
      assert(live.size > 50, `live list too small: ${live.size}`);
      assert(added.length + removed.length <= 10, "the seed drifted: run bun scripts/lucht-stations.ts");
    },
  },
];
