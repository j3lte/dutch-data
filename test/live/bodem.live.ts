/**
 * Live checks against the BRO and the PDOK groundwater API (network; keyless).
 *   CACHE_DIR=$(mktemp -d) bun run test:live bodem
 * Expectations are soft: the registers only grow and older series keep their values.
 */
import { callTool } from "../support/call-tool.ts";
import { assert, rejects, type LiveCase } from "./index.ts";

const UTRECHT = "52.0907,5.1214";
const AMSTERDAM = "52.3731,4.8926";

type Json = Record<string, any>;

const call = async (name: string, input: Json) => (await callTool(name, input)) as Json;

async function layersOf(input: Json): Promise<Json> {
  const r = await call("bodem_drilling", input);
  assert(r.lagen.length > 0, `${input.bhr}: no layers`);
  return r;
}

const DAM = "121400,487300";
/** A 100 m cell on a slope of the Utrechtse Heuvelrug near Rhenen: the model top drops some 20 m to the cell east of it. */
const SLOPE = { x: 168000, y: 441400 };

/** The mean AHN height at four points spread over the 100 m cell of which `x`, `y` is the south-west corner. */
async function heightOfCell(x: number, y: number): Promise<number> {
  const heights: number[] = [];
  for (const [dx, dy] of [[25, 25], [25, 75], [75, 25], [75, 75]] as const) {
    const r = await call("bodem_place", { locatie: `${x + dx},${y + dy}` });
    if (typeof r.maaiveld.mNAP === "number") heights.push(r.maaiveld.mNAP);
  }
  assert(heights.length >= 2, `AHN has a height at ${heights.length} of 4 points only`);
  return heights.reduce((sum, h) => sum + h, 0) / heights.length;
}

export const cases: LiveCase[] = [
  {
    name: "the maps at a rural point",
    async run() {
      const r = await call("bodem_place", { locatie: "140000.25,455000.25" });
      assert(r.bodem.waarde?.[0]?.code === "Rn44C", `soil: ${JSON.stringify(r.bodem)}`);
      const w = r.grondwater;
      assert(w.ghgCmOnderMaaiveld === 21 && w.glgCmOnderMaaiveld === 60 && w.grondwatertrap === "IIa", `model: ${JSON.stringify(w)}`);
      assert(Math.abs(r.maaiveld.mNAP - 2.04) < 0.05, `AHN: ${JSON.stringify(r.maaiveld)}`);
    },
  },
  {
    name: "the maps in built-up area",
    async run() {
      const r = await call("bodem_place", { locatie: "136800,455950" });
      assert(r.bodem.waarde === null && r.bodem.reden === "Bebouwd gebied", `soil: ${JSON.stringify(r.bodem)}`);
      assert(r.grondwater.ghgCmOnderMaaiveld === null && r.grondwater.reden, `model: ${JSON.stringify(r.grondwater)}`);
    },
  },
  {
    name: "the maps at an address",
    async run() {
      const r = await call("bodem_place", { locatie: "Domplein 29, Utrecht" });
      assert(/Domplein 29/.test(r.locatie), r.locatie);
      assert(r.bodem.reden === "Bebouwd gebied", `soil: ${JSON.stringify(r.bodem)}`);
      assert(!r.bodem.fout && !r.grondwater.fout && !r.maaiveld.fout, "a block failed");
      assert(r.maaiveld.mNAP !== null || r.maaiveld.omgeving, "no height and no surroundings");
    },
  },
  {
    name: "the maps at a WGS84 point",
    async run() {
      const r = await call("bodem_place", { locatie: "52.0907,5.1214" });
      assert(!r.bodem.fout && !r.grondwater.fout && !r.maaiveld.fout, "a block failed");
      assert(r.bodem.reden === "Bebouwd gebied", `soil: ${JSON.stringify(r.bodem)}`);
    },
  },
  {
    name: "the height of a building: the surface minus the ground around it",
    async run() {
      const { oppervlak: o } = await call("bodem_place", { locatie: "51.912675,4.482755" });
      assert(Math.abs(o.mNAP - 55.36) < 3, `surface: ${JSON.stringify(o)}`);
      assert(o.maaiveldVan === "omgeving" && o.bovenMaaiveldMinM > 40 && o.bovenMaaiveldMaxM < 60, `above ground: ${JSON.stringify(o)}`);
    },
  },
  {
    // the notes of bodem_place name the version and its years
    name: "the AHN at PDOK is still version 4, flown 2020 to 2022",
    async run() {
      const r = await fetch("https://service.pdok.nl/rws/ahn/wms/v1_0?service=WMS&version=1.3.0&request=GetCapabilities", { signal: AbortSignal.timeout(30_000) });
      const xml = await r.text();
      assert(/versie 4\./.test(xml) && /2020, 2021 en 2022/.test(xml), "another version: change NOTE_SURFACE in src/sources/bodem/place.ts and the docs");
    },
  },
  {
    name: "the surface on bare ground is the ground",
    async run() {
      const { oppervlak: o } = await call("bodem_place", { locatie: "140000.25,455000.25" });
      assert(o.maaiveldVan === "punt" && Math.abs(o.bovenMaaiveldM) < 0.5, `above ground: ${JSON.stringify(o)}`);
    },
  },
  {
    name: "CPTs within 500 m",
    async run() {
      const r = await call("bodem_nearby", { locatie: UTRECHT, soort: "sondering", limit: 3 });
      assert(r.gevonden >= 60, `${r.gevonden} CPTs`);
      assert(r.items.length === 3, `${r.items.length} rows`);
    },
  },
  {
    name: "CPTs and borings of at least 15 m",
    async run() {
      for (const soort of ["sondering", "boring"]) {
        const r = await call("bodem_nearby", { locatie: UTRECHT, soort, minDiepteM: 15, limit: 3 });
        assert(r.items.every((i: Json) => i.einddiepteM >= 15), `${soort}: a row above 15 m`);
        assert(r.items.length > 0 || r.diepste, `${soort}: neither rows nor the deepest one`);
      }
    },
  },
  {
    name: "too many objects is refused",
    async run() {
      await rejects(callTool("bodem_nearby", { locatie: AMSTERDAM, soort: "sondering", straalM: 3000 }), /more than 2000.*straalM/);
    },
  },
  {
    name: "wells near a point",
    async run() {
      const r = await call("bodem_nearby", { locatie: UTRECHT, soort: "put", limit: 3 });
      assert(r.gevonden > 0 && r.reeksen.length > 0, "no wells");
      assert(/^GLD\d{12}$/.test(r.reeksen[0].gld), r.reeksen[0].gld);
    },
  },
  {
    name: "levels of GLD000000013726 per jaar",
    async run() {
      const r = await call("bodem_groundwater", { gld: "GLD000000013726" });
      const year = r.rijen.find((x: Json) => x.periode === "2022");
      assert(year && Math.abs(year.gemMNAP - 0.51) < 0.1, `2022: ${JSON.stringify(year)}`);
      assert(year.maanden === 12, `${year.maanden} months`);
    },
  },
  {
    name: "a boring with two logs",
    async run() {
      const r = await layersOf({ bhr: "BHR000000374113" });
      assert(r.andereBeschrijvingen !== undefined, "the second log is not mentioned");
    },
  },
  {
    name: "a pedological and a geological boring",
    async run() {
      const p = await layersOf({ bhr: "BHR000000003842" });
      assert(p.register === "BHR-P", p.register);
      const g = await layersOf({ bhr: "BHR000000390516" });
      assert(g.register === "BHR-G", g.register);
    },
  },
  {
    name: "GeoTOP at the Dam",
    async run() {
      const r = await call("bodem_geotop", { locatie: DAM });
      assert(/^\d+\.\d+/.test(r.model.versie), `version: ${r.model.versie}`);
      assert(r.model.cel.xVan === 121400 && r.model.cel.yVan === 487300, `cell: ${JSON.stringify(r.model.cel)}`);
      const peat = r.lagen.some((l: Json) => l.grondsoort.includes("veen") && l.vanMNAP > -6 && l.totMNAP < -2);
      assert(peat, `no peat between -2 and -6 m NAP: ${JSON.stringify(r.lagen.slice(0, 8))}`);
      assert(/disclaimer/.test(r.voorwaarden) && /GeoTOP/.test(r.bron), "terms or citation missing");
    },
  },
  {
    name: "GeoTOP where it is not modelled",
    async run() {
      const r = await call("bodem_geotop", { locatie: "257000,471000" });
      assert(r.lagen.length === 0 && /no model here/.test(r.reden), `Enschede: ${r.reden}, ${r.lagen.length} layers`);
      assert(r.model.cel !== undefined && /disclaimer/.test(r.voorwaarden), "cell or terms missing");
    },
  },
  {
    name: "GeoTOP outside its grid",
    async run() {
      const r = await call("bodem_geotop", { locatie: "176000,317500" });
      assert(r.lagen.length === 0 && /outside the grid/.test(r.reden), `Maastricht: ${r.reden}`);
      assert(/disclaimer/.test(r.voorwaarden), "terms missing");
    },
  },
  {
    // the coordinates of the file are corners: were it off by a cell, this slope would show it
    name: "GeoTOP's cell is the cell the AHN ground is in",
    async run() {
      const { x, y } = SLOPE;
      const own = await call("bodem_geotop", { locatie: `${x + 50},${y + 50}`, diepteM: 1 });
      const east = await call("bodem_geotop", { locatie: `${x + 150},${y + 50}`, diepteM: 1 });
      const ground = await heightOfCell(x, y);
      const off = Math.abs(own.bovenkantMNAP - ground);
      const nextOff = Math.abs(east.bovenkantMNAP - ground);
      assert(off + 5 < nextOff, `AHN ${ground.toFixed(2)}: own cell ${own.bovenkantMNAP}, the cell east ${east.bovenkantMNAP}`);
    },
  },
];
