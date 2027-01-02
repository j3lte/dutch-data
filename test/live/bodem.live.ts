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
/** The centre of Middelburg: 27 CPTs with electrical conductivity within 10 km on 2027-01-01. */
const MIDDELBURG = "51.4988,3.6110";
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
    name: "electrical conductivity: CPTs near Middelburg",
    async run() {
      const r = await call("bodem_nearby", { locatie: MIDDELBURG, soort: "sondering", geleidbaarheid: true, limit: 3 });
      assert(r.gevonden >= 20, `${r.gevonden} CPTs`);
      assert(r.items.length === 3, `${r.items.length} rows`);
    },
  },
  {
    name: "electrical conductivity: an empty circle names the nearest CPT",
    async run() {
      const r = await call("bodem_nearby", { locatie: "Markt 1, Maastricht", soort: "sondering", geleidbaarheid: true });
      assert(r.gevonden === 0 && /^CPT\d{12}$/.test(r.dichtstbijzijnde?.bron), JSON.stringify(r).slice(0, 300));
    },
  },
  {
    name: "electrical conductivity over depth of CPT000000044567",
    async run() {
      const r = await call("bodem_cpt", { cpt: "CPT000000044567" });
      const g = r.geleidbaarheid;
      assert(Math.abs(g.hoogste - 1.001) < 0.0005 && Math.abs(g.hoogsteOpM - 18.1) < 0.005, JSON.stringify(g));
      assert(r.stappen.length > 10 && r.stappen[0].gem < 0.1, JSON.stringify(r.stappen[0]));
      assert(r.sondeerwaarden.grootheden.length === 3 && r.sondeerwaarden.stappen.length > 10, JSON.stringify(r.sondeerwaarden.grootheden));
    },
  },
  {
    name: "cone resistance and friction of a CPT without electrical conductivity",
    async run() {
      const r = await call("bodem_cpt", { cpt: "CPT000000004594", vanM: 18, totM: 22, stapM: 2 });
      assert(r.geleidbaarheid === null && r.reden && r.stappen.length === 0, JSON.stringify(r).slice(0, 300));
      const [above, below] = r.sondeerwaarden.stappen;
      // the cone goes from a soft into a firm layer at 20 m: about 1.7 and 11.3 MPa on average, at most 17.667
      assert(Math.abs(above.conusGem - 1.69) < 0.02 && Math.abs(below.conusGem - 11.26) < 0.05 && below.conusMax === 17.667, JSON.stringify(r.sondeerwaarden));
      assert(r.pagina.endsWith("?bro-id=CPT000000004594"), r.pagina);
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
  {
    name: "REGIS II in Delft: sand with kh, clay with c, the top without values",
    async run() {
      const r = await call("bodem_regis", { locatie: "84500,447500" });
      assert(r.model.versie === "2.2.3", `version ${r.model.versie}: check the names, the year of the citation and the notes`);
      assert(r.model.cel.xVan === 84500 && r.model.cel.yVan === 447500, `cell: ${JSON.stringify(r.model.cel)}`);
      const [top] = r.lagen;
      assert(r.lagen.every((l: Json) => l.naam !== null), "a unit without a name");
      assert(top.eenheid === "NUhlc" && top.khMPerDag === null && top.cDagen === null && top.totM > 5, JSON.stringify(top));
      const sand = r.lagen.filter((l: Json) => /zandige/.test(l.naam));
      const clay = r.lagen.filter((l: Json) => /kleiige/.test(l.naam));
      assert(sand.length > 2 && sand.every((l: Json) => l.khMPerDag > 0 && l.cDagen === null), JSON.stringify(sand));
      assert(clay.length > 2 && clay.every((l: Json) => l.kvMPerDag > 0 && l.cDagen > 0 && l.khMPerDag === null), JSON.stringify(clay));
      assert(clay.every((l: Json) => Math.abs((l.cDagen * l.kvMPerDag) / (l.totM - l.vanM) - 1) < 0.25 || l.totM - l.vanM < 0.1), "c is no longer thickness / kv");
      assert(/disclaimer/.test(r.voorwaarden) && /REGIS II v2/.test(r.bron), "terms or citation missing");
    },
  },
  {
    name: "REGIS II in Maastricht: limestone has kD only",
    async run() {
      const r = await call("bodem_regis", { locatie: "176050,317550" });
      const stone = r.lagen.filter((l: Json) => /kalksteen/.test(l.naam));
      assert(stone.length > 0 && stone.every((l: Json) => l.kDM2PerDag > 0 && l.khMPerDag === null && l.kvMPerDag === null), JSON.stringify(stone));
    },
  },
  {
    name: "REGIS II at sea: no model",
    async run() {
      const r = await call("bodem_regis", { locatie: "50000,500000" });
      assert(r.lagen.length === 0 && /not modelled/.test(r.reden) && r.model.cel !== undefined, `${r.reden}, ${r.lagen.length} layers`);
    },
  },
  {
    // TNO knows a few such cells since 2017; when this one is mended, the tool needs nothing
    name: "REGIS II where a unit has its top below its bottom",
    async run() {
      const r = await call("bodem_regis", { locatie: "165050,460250" });
      assert(r.lagen.length > 15 && r.lagen.every((l: Json) => l.totMNAP <= l.vanMNAP), `${r.lagen.length} layers`);
    },
  },
  {
    // the coordinates of the file are corners: were it off by a cell, this slope would show it
    name: "REGIS II's cell is the cell the AHN ground is in",
    async run() {
      const { x, y } = SLOPE;
      const [own, east] = [await call("bodem_regis", { locatie: `${x + 50},${y + 50}`, diepteM: 1 }), await call("bodem_regis", { locatie: `${x + 150},${y + 50}`, diepteM: 1 })];
      const ground = await heightOfCell(x, y);
      const [off, nextOff] = [Math.abs(own.bovenkantMNAP - ground), Math.abs(east.bovenkantMNAP - ground)];
      assert(off + 5 < nextOff, `AHN ${ground.toFixed(2)}: own cell ${own.bovenkantMNAP}, the cell east ${east.bovenkantMNAP}`);
    },
  },
  {
    name: "the AHN point cloud: links that exist, and a square that holds the point",
    async run() {
      const r = await call("bodem_pointcloud", { locatie: "92769.9,436407.3" });
      const versions = r.bestanden.map((b: Json) => b.versie).join();
      assert(versions === "AHN6,AHN5,AHN4,AHN3,AHN2", `versions: ${versions}, ${JSON.stringify(r.fout ?? "")}`);
      assert(r.bestanden.every((b: Json) => b.grootteMB > 20), JSON.stringify(r.bestanden));
      const res = await fetch(r.bestanden[0].link, { headers: { range: "bytes=0-588" }, signal: AbortSignal.timeout(30_000) });
      assert(res.status === 206, `no partial reading: ${res.status}`);
      const b = new DataView(await res.arrayBuffer());
      const [maxX, minX, maxY, minY] = [179, 187, 195, 203].map((at) => b.getFloat64(at, true)) as [number, number, number, number];
      const { xVan, xTot, yVan, yTot } = r.tegel;
      assert(minX >= xVan - 1 && maxX <= xTot + 1 && minY >= yVan - 1 && maxY <= yTot + 1, `the file covers ${minX}-${maxX}, ${minY}-${maxY}`);
      assert(minX < 92770 && maxX > 92769 && minY < 436408 && maxY > 436407, "the point is not in the file");
      assert(String.fromCharCode(...[377, 378, 379, 380].map((at) => b.getUint8(at))) === "copc", "no COPC file");
    },
  },
  {
    // the north-east was flown in 2025, whose files have another name than those of 2026
    name: "the AHN6 files of 2025",
    async run() {
      const r = await call("bodem_pointcloud", { locatie: "233500,581500" });
      assert(r.bestanden[0]?.versie === "AHN6" && r.bestanden[0]?.gevlogen === "2025", JSON.stringify(r.bestanden[0]));
    },
  },
  {
    // two squares of the 2027 part of the AHN6 index; a failure means: add the names of 2027 to pointcloud.ts
    name: "the AHN6 files of 2027 are not published yet",
    async run() {
      const names = ["AHN6_2027_C_070000_380000", "AHN6_2027_C_70000_380000", "AHN6_2027_C_187000_326000"];
      const status = await Promise.all(names.map((n) => fetch(`https://basisdata.nl/hwh-ahn/AHN6/01_LAZ/${n}.COPC.LAZ`, { method: "HEAD", signal: AbortSignal.timeout(30_000) }).then((x) => x.status)));
      assert(!status.includes(200), `status ${status.join()}: the files are there, so give pointcloud.ts their names`);
      assert(status.every((s) => s === 403), `the server answers ${status.join()}`);
    },
  },
  {
    // FRD000000000002 has been measured since 2000; older values of a series do not change
    name: "formation resistance: one dossier, fresh above salt",
    async run() {
      const r = await call("bodem_resistivity", { frd: "FRD000000000002" });
      assert(r.gmw === "GMW000000106285" && r.referentie === "NAP", `${r.gmw} ${r.referentie}`);
      assert(r.aantalMetingen >= 46 && r.diepten.length >= 13, `${r.aantalMetingen} measurements, ${r.diepten.length} depths`);
      const [top, bottom] = [r.diepten[0], r.diepten.at(-1)];
      assert(top.hoogteM > bottom.hoogteM && top.ohmm > 10 * bottom.ohmm, JSON.stringify([top, bottom]));
    },
  },
  {
    name: "formation resistance: dossiers near a well, and the owners' lists answer",
    async run() {
      const r = await call("bodem_resistivity", { locatie: "53.294754,5.047524", straalM: 100 });
      assert(r.dossiers[0]?.frd === "FRD000000000002", JSON.stringify(r.dossiers));
      assert(!r.opmerkingen.some((n: string) => n.startsWith("BRO could not be asked")), r.opmerkingen.join(" "));
    },
  },
];
