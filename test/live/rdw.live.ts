/**
 * Live smoke tests against RDW open data (opendata.rdw.nl, Socrata). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live rdw [case]`. The plate is discovered at run time (one Tesla row from the
 * dataset itself), never hard-coded: plates belong to people.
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

/** One Tesla plate: a plain Socrata request for a single row. */
async function discoverPlate(): Promise<string> {
  const url = "https://opendata.rdw.nl/resource/m9d7-ebf2.json?$select=kenteken&$limit=1&$where=merk%3D%27TESLA%27%20AND%20voertuigsoort%3D%27Personenauto%27";
  const res = await fetch(url);
  const body = (await res.json()) as { kenteken?: string }[];
  const plate = body[0]?.kenteken;
  assert(typeof plate === "string" && plate.length > 0, "no plate discovered");
  return plate;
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
      const r = await obj("rdw_parking", { gemeente: "Utrecht", soort: "garage", limit: 20 });
      const g = rows(r.gebieden);
      assert(g.length >= 1 && g.every((x) => x.gebruik === "GARAGEP"), "no Utrecht garages");
    },
  },
];
