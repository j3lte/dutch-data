/**
 * Live smoke tests against NDW's open DATEX II feeds (opendata.ndw.nu), with VILD (GDR) and FIS for names, and the
 * charging points of DOT-NL. Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live ndw [case]`. The CLI cases download the big feeds (12 + 13.5 MB gzip):
 * opendata.ndw.nu answers 429 after a few big downloads within minutes, so keep one case per command and reuse the
 * CACHE_DIR when rerunning within the hour.
 */
import { roadKey } from "../../src/lib/roads.ts";
import { callCommand, callTool } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown> = {}): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), "expected an array");
  return x as Row[];
}

const SOORTEN = new Set(["file", "ongeval", "werk", "evenement", "overig"]);

export const cases: LiveCase[] = [
  {
    name: "matrix signs A2",
    async run() {
      const r = await obj("ndw_matrix_signs", { wegnummer: "A2", ookLeeg: true, limit: 100 });
      const list = rows(r.portalen);
      assert(list.length > 0 && list.every((g) => g.weg === "A2" && Array.isArray(g.banen)), "no A2 gantries with lanes");
    },
  },
  {
    // CLI only; one download of the 12 MB planning feed (opendata.ndw.nu answers 429 to repeated big downloads)
    name: "roadworks planned (CLI)",
    async run() {
      const r = (await callCommand("ndw", "roadworks-planned", ["--limit", "20"])) as Row;
      assert(Number(r.aantal) > 0, "no planned situations in the next 14 days");
      assert(rows(r.rijen).every((x) => x.soort === "werk" || x.soort === "evenement" || x.soort === "overig"), "unexpected soort");
    },
  },
  {
    name: "travel times (CLI)",
    async run() {
      const r = (await callCommand("ndw", "travel-times", ["--min-delay", "0", "--limit", "50"])) as Row;
      const list = rows(r.rijen);
      assert(list.length === 50 && list.every((x) => Number(x.reistijdS) > 0), "no segments with a travel time");
      assert(String(r.bron).startsWith("NDW reistijden, 20"), `bron: ${r.bron}`);
    },
  },
  {
    name: "traffic now",
    async run() {
      const r = await obj("ndw_traffic_now", { limit: 50 });
      assert(Number(r.totaalLandelijk) > 0, "no situations in the whole country");
      const list = rows(r.situaties);
      assert(list.length > 0 && list.every((x) => SOORTEN.has(String(x.soort))), "rows without a known soort");
      assert(String(r.bron).startsWith("NDW actueel beeld, 20"), `bron: ${r.bron}`);
    },
  },
  {
    name: "traffic A2",
    async run() {
      const list = rows((await obj("ndw_traffic_now", { wegnummer: "A2", limit: 100 })).situaties);
      assert(list.every((x) => roadKey(String(x.weg)) === "A2" || roadKey(String(x.ookWeg ?? "")) === "A2"), "a row off the A2");
    },
  },
  {
    name: "traffic bij Utrecht",
    async run() {
      const list = rows((await obj("ndw_traffic_now", { bij: "Utrecht", limit: 100 })).situaties);
      const d = list.map((x) => Number(x.afstandKm));
      assert(d.every((x, i) => x <= 15 && (i === 0 || x >= (d[i - 1] ?? 0))), `distances not within 15 km or unsorted: ${d}`);
    },
  },
  {
    name: "bridge openings",
    async run() {
      const r = await obj("ndw_bridge_openings", { limit: 100 });
      const list = rows(r.bruggen);
      assert(list.length > 0, "no bridges");
      for (const b of list) {
        const o = rows(b.openingen).map((x) => String(x.van));
        assert(o.length > 0 && o.length <= 5 && o.every((v, i) => i === 0 || v >= (o[i - 1] ?? "")), `openings unsorted: ${o}`);
      }
      const open = list.map((b) => b.nuOpen === true);
      assert(open.every((v, i) => i === 0 || !v || (open[i - 1] ?? false)), "an open bridge after a closed one");
    },
  },
  {
    name: "bridge openings bij Haarlem",
    async run() {
      const list = rows((await obj("ndw_bridge_openings", { bij: "Haarlem", limit: 50 })).bruggen);
      assert(list.every((b) => Number((b.brug as Row).afstandKm) <= 15), "a bridge further than 15 km");
    },
  },
  {
    // the gemeente has over 1 000 charging points: more than one request, and nothing may be missing
    name: "charging gebied Utrecht",
    async run() {
      const r = await obj("ndw_charging", { gebied: "Utrecht", minKw: 50, limit: 100 });
      assert(Number(r.aantal) > 0 && Number(r.totaalInGebied) > 1000, `aantal ${r.aantal} of ${r.totaalInGebied}`);
      assert(!String(r.let ?? "").includes("incomplete"), `incomplete: ${r.let}`);
      assert(rows(r.locaties).every((l) => rows(l.aansluitingen).every((a) => Number(a.kw) >= 50)), "a connector under 50 kW");
      assert(String(r.bron).startsWith("NDW DOT-NL, 20"), `bron: ${r.bron}`);
    },
  },
  {
    name: "raw actueel_beeld limit 1",
    async run() {
      const r = await obj("ndw_raw", { feed: "actueel_beeld", limit: 1 });
      assert(Number(r.situaties) > 0 && r.getoond === 1, `situaties ${r.situaties}, getoond ${r.getoond}`);
      assert(String(r.xml).startsWith("<sit:situation "), "xml is no situation");
    },
  },
];
