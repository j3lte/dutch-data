/**
 * Live smoke tests against Rijkswaterstaat: the DD-API (water), the BRON WFS (accidents), GDR (roads, assets), FIS
 * and the NtS frp API (waterways). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live rws [case]`.
 *
 * The accident counts are the 2024 release as published on 2026-12-18; a new BRON release can change them.
 */
import { callTool } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;
const HOUR_MS = 3_600_000;

async function obj(name: string, input: Record<string, unknown>): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), "expected an array");
  return x as Row[];
}

async function expectError(name: string, input: Record<string, unknown>, re: RegExp): Promise<void> {
  try {
    await callTool(name, input);
  } catch (err) {
    const e = err as Error & { hint?: string };
    assert(re.test(`${e.message}\n${e.hint ?? ""}`), `${e.name}: "${e.message}" does not match ${re}`);
    return;
  }
  throw new Error("expected an error");
}

function inNl(r: Row): boolean {
  const lat = Number(r.lat);
  const lon = Number(r.lon);
  return lat > 50.7 && lat < 53.7 && lon > 3.2 && lon < 7.3;
}

export const cases: LiveCase[] = [
  {
    name: "water now hoekvanholland",
    async run() {
      const r = await obj("rws_water_now", { locaties: ["hoekvanholland"] });
      const meting = rows(r.waarnemingen).find((w) => w.procestype === "meting");
      assert(meting !== undefined, "no measured series");
      assert(meting.eenheid === "cm" && meting.hoedanigheid === "NAP", `unit ${String(meting.eenheid)} ${String(meting.hoedanigheid)}`);
      assert(Date.now() - Date.parse(String(meting.tijd)) < 2 * HOUR_MS, `stale: ${String(meting.tijd)}`);
    },
  },
  {
    name: "water now Lobith",
    async run() {
      // two Lobith gauges measure WATHTE (haven, Tolkamer): the error lists both codes instead of guessing
      await expectError("rws_water_now", { locaties: ["Lobith"] }, /lobith\.bovenrijn\.tolkamer/);
      const r = await obj("rws_water_now", { locaties: ["lobith.bovenrijn.tolkamer"] });
      assert(rows(r.waarnemingen).length > 0, "no observations for Lobith Tolkamer");
    },
  },
  {
    name: "series verwachting",
    async run() {
      const r = await obj("rws_water_series", { locatie: "hoekvanholland", soort: "verwachting" });
      assert(rows(r.series).some((s) => rows(s.punten).length > 0), "no forecast points");
    },
  },
  {
    name: "series 7 days hourly",
    async run() {
      const tot = new Date();
      const van = new Date(tot.getTime() - 7 * 24 * HOUR_MS);
      const r = await obj("rws_water_series", { locatie: "hoekvanholland", van: van.toISOString().slice(0, 10), tot: tot.toISOString().slice(0, 10) });
      assert(rows(r.series).some((s) => s.resolutie === "uur"), `resolutie ${rows(r.series).map((s) => String(s.resolutie)).join(",")}`);
    },
  },
  {
    name: "series year summary with exceedance",
    async run() {
      const r = await obj("rws_water_series", { locatie: "lobith.bovenrijn.tolkamer", van: "2024-01-01", tot: "2025-01-01", boven: 1400 });
      const s = rows(r.series)[0] as { samenvatting?: { n?: number }; boven?: { dagenMetOverschrijding?: number } } | undefined;
      assert((s?.samenvatting?.n ?? 0) > 50_000, `n ${String(s?.samenvatting?.n)}`);
      assert((s?.boven?.dagenMetOverschrijding ?? 0) > 0, "no days above 1400 cm in 2024");
    },
  },
  {
    name: "series without data",
    async run() {
      await expectError("rws_water_series", { locatie: "hoekvanholland", soort: "verwachting", van: "2020-01-01", tot: "2020-01-02" }, /no observations/);
    },
  },
  {
    name: "locations haringvliet",
    async run() {
      const r = await obj("rws_locations", { query: "haringvliet" });
      assert(rows(r.locaties).length > 1, "expected several Haringvliet locations");
    },
  },
  {
    name: "count Utrecht 2024 dodelijk",
    async run() {
      const r = await obj("rws_accident_count", { gemeente: "Utrecht", jaar: 2024, afloop: "dodelijk" });
      assert(r.aantal === 7, `aantal ${String(r.aantal)}`);
    },
  },
  {
    name: "count Den Haag 2024",
    async run() {
      const r = await obj("rws_accident_count", { gemeente: "Den Haag", jaar: 2024 });
      assert(r.aantal === 5093, `aantal ${String(r.aantal)}`);
    },
  },
  {
    name: "count per year, fatal",
    async run() {
      const r = await obj("rws_accident_count", { jaar: 2022, jaarTot: 2024, afloop: "dodelijk", groepeerOp: "jaar" });
      assert(rows(r.groepen).length === 3 && Number(r.totaal) > 0, "expected three years");
    },
  },
  {
    name: "count per provincie per 100k",
    async run() {
      const r = await obj("rws_accident_count", { jaar: 2024, groepeerOp: "provincie", perInwoners: true });
      const g = rows(r.groepen);
      assert(g.length === 12 && g.every((x) => Number(x.inwoners) > 0 && typeof x.per100k === "number"), "every provincie has inwoners and a per100k");
      assert(g.every((x, i) => i === 0 || Number(g[i - 1]?.per100k) >= Number(x.per100k)), "sorted by per100k, highest first");
      assert(Number(r.inwoners) > 17_000_000 && typeof r.per100k === "number", `national ${String(r.inwoners)}`);
    },
  },
  {
    name: "accidents Utrecht",
    async run() {
      const r = await obj("rws_accidents", { gemeente: "Utrecht", afloop: "letsel", limit: 10 });
      const list = rows(r.ongevallen);
      assert(list.length === 10 && Number(r.totaal) > 10, `rows ${list.length}, totaal ${String(r.totaal)}`);
      assert(list.every(inNl), "a row outside NL bounds (axis order?)");
    },
  },
  {
    name: "jaar 2021 refused",
    async run() {
      await expectError("rws_accident_count", { jaar: 2021 }, /2021|jaar|2022/);
    },
  },
  {
    name: "road A2",
    async run() {
      const r = await obj("rws_road", { wegnummer: "A2" });
      const b = rows(r.beheerders);
      assert(b.length >= 3, `beheerders ${b.length}`);
      assert(Math.abs(Number(r.vanKm) - 30.4) < 1 && Number(r.totKm) > 270, `range ${String(r.vanKm)}-${String(r.totKm)}`);
    },
  },
  {
    name: "road A2 km 45",
    async run() {
      const r = await obj("rws_road", { wegnummer: "A2", km: 45 });
      const banen = rows(r.banen);
      assert(banen.length === 2 && banen.every(inNl), `banen ${JSON.stringify(banen)}`);
      const s = banen[0]?.maxSnelheid as Row | null;
      assert(s?.overdag === 100 && s.buiten === 130, `speed ${JSON.stringify(s)}`);
    },
  },
  {
    name: "road N2 is not the A2",
    async run() {
      // A2 and N2 share NWB wegnummer 002: the N2 has no km 45, the A2 does
      await expectError("rws_road", { wegnummer: "N2", km: 45 }, /N2 has no carriageway at km 45/);
    },
  },
  {
    name: "assets movable bridges A7",
    async run() {
      const count = await obj("rws_assets", { soort: "brug_beweegbaar", wegnummer: "A7", alleenAantal: true });
      assert(Number(count.aantal) >= 1, `aantal ${String(count.aantal)}`);
      const list = await obj("rws_assets", { soort: "brug_beweegbaar", wegnummer: "A7", limit: 50 });
      assert(rows(list.objecten).some((o) => String(o.naam).includes("Stevin")), "no Stevin bridge on the A7");
    },
  },
  {
    name: "assets viaducts gemeente Utrecht",
    async run() {
      const r = await obj("rws_assets", { soort: "viaduct", gemeente: "Utrecht", limit: 5 });
      assert(Number(r.aantal) > 0 && rows(r.objecten).every(inNl), `aantal ${String(r.aantal)}`);
    },
  },
  {
    name: "waterway Erasmusbrug",
    async run() {
      const r = await obj("rws_waterway_objects", { soort: "brug", naam: "Erasmusbrug" });
      assert(rows(r.objecten).some((o) => o.vaarweg === "Nieuwe Maas"), JSON.stringify(r.objecten));
    },
  },
  {
    name: "waterway locks Maas",
    async run() {
      const r = await obj("rws_waterway_objects", { soort: "sluis", vaarweg: "Maas" });
      assert(Number(r.aantal) > 1, `aantal ${String(r.aantal)}`);
    },
  },
  {
    name: "waterway bridges Zwolle with hours",
    async run() {
      const r = await obj("rws_waterway_objects", { soort: "brug", bij: "Zwolle", metBedieningstijden: true, limit: 10 });
      assert(rows(r.objecten).some((o) => o.bedieningstijden), "no bridge near Zwolle with operating hours");
    },
  },
  {
    name: "closures next 7 days",
    async run() {
      const r = await obj("rws_closures", {});
      const list = rows(r.stremmingen);
      assert(list.length > 0 && list.every((c) => /^\d{4}-\d+$/.test(String(c.nts))), "no notices or bad nts ids");
    },
  },
];
