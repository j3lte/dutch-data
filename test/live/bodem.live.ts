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
];
