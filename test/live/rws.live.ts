/**
 * Live smoke tests against Rijkswaterstaat: the DD-API (water) and the BRON WFS (accidents). Network.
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
];
