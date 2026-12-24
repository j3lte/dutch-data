/**
 * Live smoke tests against RDW open data (opendata.rdw.nl, Socrata). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live rdw [case]`. The plate is discovered at run time (one Tesla row from the
 * dataset itself), never hard-coded: plates belong to people.
 */
import { inPoly, parseWkt } from "../../src/lib/geo.ts";
import { callTool } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown> = {}): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

async function garages(gemeente: string, soort = "garage"): Promise<Row[]> {
  return rows((await obj("rdw_parking", { gemeente, soort, limit: 200 })).gebieden);
}

function has(list: Row[], areaId: string): boolean {
  return list.some((g) => g.areaId === areaId);
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), "expected an array");
  return x as Row[];
}

/** One Tesla plate: a plain Socrata request for a single row. */
async function discoverPlate(): Promise<string> {
  const url = "https://opendata.rdw.nl/resource/m9d7-ebf2.json?$select=kenteken&$limit=1&$where=merk%3D%27TESLA%27%20AND%20voertuigsoort%3D%27Personenauto%27";
  const res = await fetch(url);
  const body = (await res.json()) as { kenteken?: string }[];
  const plate = body[0]?.kenteken;
  assert(typeof plate === "string" && plate.length > 0, "no plate discovered");
  return plate;
}

/** Fresh readings only: free places within the capacity, measured in the last hour. */
async function liveRows(gemeente: string): Promise<Row[]> {
  const list = rows((await obj("rdw_parking_now", { gemeente })).plaatsen);
  assert(list.length >= 5, `only ${list.length} live rows in ${gemeente}`);
  assert(list.every((p) => Number(p.vrij) >= 0 && Number(p.vrij) <= Number(p.capaciteit)), "free places outside the capacity");
  assert(list.every((p) => Date.now() - Date.parse(String(p.gemeten)) < 61 * 60_000), "a reading older than an hour among the rows");
  return list;
}

async function zonesOf(gemeente: string, extra: Row = {}): Promise<Row> {
  return obj("rdw_parking", { gemeente, soort: "betaald", limit: 200, ...extra });
}

export const cases: LiveCase[] = [
  {
    name: "vehicle by kenteken",
    async run() {
      const plate = await discoverPlate();
      const r = await obj("rdw_vehicle", { kentekens: [plate] });
      const v = rows(r.voertuigen);
      assert(v.length === 1 && v[0]?.kenteken === plate && v[0]?.merk === "TESLA", "vehicle not returned");
    },
  },
  {
    name: "vehicle unknown plate goes to nietGevonden",
    async run() {
      const r = await obj("rdw_vehicle", { kentekens: ["ZZZZZZ"] });
      assert(rows(r.voertuigen).length === 0 && Array.isArray(r.nietGevonden) && r.nietGevonden.length === 1, "ZZZZZZ should be unknown");
    },
  },
  {
    name: "apk history of a kenteken",
    async run() {
      const plate = await discoverPlate();
      const r = await obj("rdw_apk", { kenteken: plate, max: 5 });
      assert(r.kenteken === plate && Array.isArray(r.keuringen) && Array.isArray(r.terugroepacties), "apk shape");
    },
  },
  {
    name: "fleet count Teslas per year, never plates",
    async run() {
      const r = await obj("rdw_fleet_count", { merk: "TESLA", voertuigsoort: "Personenauto", groupBy: ["jaarEersteToelating"] });
      const g = rows(r.groepen);
      assert(g.length > 0 && g.every((x) => Number(x.aantal) > 0), "no Tesla groups");
      assert(!JSON.stringify(r).includes('"kenteken"'), "a kenteken key leaked into a fleet count");
    },
  },
  {
    name: "fleet count electric registrations",
    async run() {
      const r = await obj("rdw_fleet_count", { dataset: "brandstof", brandstof: "Elektriciteit", hybride: "geen" });
      assert(Number(r.totaal) > 100_000, `electric count too low: ${String(r.totaal)}`);
    },
  },
  {
    name: "parking garages Utrecht",
    async run() {
      const g = await garages("Utrecht");
      assert(g.length >= 5 && g.every((x) => x.gebruik === "GARAGEP" || x.gebruik === "PARKEREN"), "no Utrecht garages");
    },
  },
  {
    name: "parking garages Rotterdam, under general parking, once each",
    async run() {
      const g = await garages("Rotterdam");
      assert(has(g, "MEENT") && has(g, "OUDEHAVE"), "Meent or Oude Haven missing");
      const names = g.map((x) => String(x.naam));
      assert(new Set(names).size === names.length, "a garage name is listed twice");
    },
  },
  {
    name: "parking garages Zwolle and Amersfoort",
    async run() {
      const zwolle = await garages("Zwolle");
      assert(zwolle.length >= 8, `only ${zwolle.length} Zwolle garages`);
      assert(has(await garages("Amersfoort"), "GARSTAD"), "the garage of Parkeren Amersfoort BV is missing");
    },
  },
  {
    name: "parking garages Almere (34): none of Utrecht's (344_…)",
    async run() {
      const g = await garages("Almere");
      assert(g.length > 0 && !g.some((x) => String(x.areaId).startsWith("34") && !String(x.areaId).startsWith("34_")), "another gemeente's garages under Almere");
    },
  },
  {
    name: "parking P+R Rotterdam, Kralingse Zoom once",
    async run() {
      const g = await garages("Rotterdam", "parkride");
      assert(g.filter((x) => /kralingse zoom/i.test(String(x.naam))).length === 1, "Kralingse Zoom not listed once");
    },
  },
  {
    name: "parking paid zones Breda with a point in Breda",
    async run() {
      const z = rows((await zonesOf("Breda")).gebieden);
      const at = z.filter((x) => x.lat !== null);
      assert(at.length > z.length / 2, `only ${at.length} of ${z.length} Breda zones have a point`);
      assert(at.every((x) => Number(x.lat) > 51.4 && Number(x.lat) < 51.7 && Number(x.lon) > 4.6 && Number(x.lon) < 4.95), "a point outside Breda");
    },
  },
  {
    name: "parking paid zone ZN2 of Zwolle: its shape parses and holds its point",
    async run() {
      const r = await zonesOf("Zwolle", { zoek: "ZN2", vorm: true });
      const zone = rows(r.gebieden).find((x) => x.areaId === "ZN2");
      assert(zone?.locatie === "vlak", `ZN2 not located in its shape: ${String(zone?.locatie)}`);
      const shape = parseWkt(String(zone.vorm));
      assert(shape !== null && inPoly(Number(zone.lon), Number(zone.lat), shape), "the point is not in the shape");
    },
  },
  {
    name: "parking garages Rotterdam have entrance points",
    async run() {
      const g = await garages("Rotterdam");
      const at = g.filter((x) => x.locatie === "ingang");
      assert(at.length >= g.length * 0.8, `only ${at.length} of ${g.length} Rotterdam garages have an entrance`);
    },
  },
  {
    name: "parking a gemeente without paid zones says so",
    async run() {
      // Ameland registers no BETAALDP area, but others such as ONTHEF (2026-12-24)
      const r = await zonesOf("Ameland");
      const noot = String(r.noot);
      assert(r.totaal === 0 && noot.includes("Ameland has no paid zones registered"), `unexpected: ${noot}`);
      assert(/other usage codes: [A-Z]/.test(noot), `no other usage codes: ${noot}`);
    },
  },
  {
    name: "parking free spaces in Rotterdam and Amsterdam now",
    async run() {
      for (const gemeente of ["Rotterdam", "Amsterdam"]) await liveRows(gemeente);
    },
  },
  {
    // none of Ameland's areas has an NPR id that publishes readings (2026-12-24)
    name: "parking free spaces of a gemeente without live facilities",
    async run() {
      const r = await obj("rdw_parking_now", { gemeente: "Ameland" });
      assert(rows(r.plaatsen).length === 0 && String(r.noot).includes("has a public live feed"), `unexpected: ${String(r.noot)}`);
    },
  },
];
