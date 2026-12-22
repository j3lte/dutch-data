/**
 * Live smoke tests against RIVM's tables on dataderden.cbs.nl (network). Not part of `bun test`:
 *   CACHE_DIR=$(mktemp -d) bun run test:live rivm
 */
import { CATALOG } from "../../src/sources/rivm/client.ts";
import { FAMILIES, pickEdition, type Family } from "../../src/sources/rivm/edition.ts";
import { assert, callTool, rejects, type LiveCase } from "./index.ts";

interface Figures {
  tabel: string;
  jaar?: string;
  cijfers: Record<string, unknown>[];
  ranglijst?: { code: string; naam: string; waarde: number }[];
  gebieden?: { code: string }[];
  zonder_cijfer?: number;
  aantal_gebieden?: number;
}

async function call<T>(name: string, input: Record<string, unknown>): Promise<T> {
  return (await callTool(name, input)) as T;
}

const newer = (id: string, known: string) => assert(id >= known, `edition ${id} is older than ${known}: catalog titles changed`);

export const cases: LiveCase[] = [
  {
    name: "rivm: every table family is found in the catalog by its title",
    async run() {
      const url = `${CATALOG}?$format=json&$filter=${encodeURIComponent("Catalog eq 'RIVM'")}&$select=Identifier,Title,Modified`;
      const { value } = (await (await fetch(url)).json()) as { value: Record<string, string>[] };
      const renamed = (Object.keys(FAMILIES) as Family[]).filter((f) => pickEdition(value, f).fallback);
      assert(!renamed.length, `no catalog title matches: ${renamed.join(", ")}`);
    },
  },
  {
    name: "rivm_health: a wijk next to its gemeente and Nederland, with figures",
    async run() {
      const r = await call<Figures>("rivm_health", { gebied: "Jordaan (Amsterdam)", marges: true });
      newer(r.tabel, "50150NED");
      assert(r.gebieden?.map((g) => g.code).join() === "WK0363AB,GM0363,NL01", `areas: ${JSON.stringify(r.gebieden)}`);
      assert(r.cijfers.length >= 10 && typeof r.cijfers[0]?.["WK0363AB"] === "number" && typeof r.cijfers[0]["NL01_laag"] === "number", `figures: ${JSON.stringify(r.cijfers[0])}`);
    },
  },
  {
    name: "rivm_health: trend, ranking of buurten and of all wijken",
    async run() {
      const t = await call<{ reeks: unknown[] }>("rivm_health", { gebied: "Utrecht", maat: "roken", trend: true });
      assert(t.reeks.length >= 3, "trend has fewer than 3 years");
      const b = await call<Figures>("rivm_health", { maat: "eenzaam", ranglijst: "buurten", binnen: "Enschede", top: 3 });
      assert(b.ranglijst?.length === 3 && b.ranglijst.every((x) => x.code.startsWith("BU0153") && x.naam !== x.code), JSON.stringify(b.ranglijst));
      const w = await call<Figures>("rivm_health", { maat: "roken", ranglijst: "wijken", top: 3 });
      assert((w.aantal_gebieden ?? 0) > 3000 && w.ranglijst?.every((x) => x.naam !== x.code) === true, JSON.stringify(w));
    },
  },
  {
    name: "rivm_vaccination: overview and ranking of gemeenten",
    async run() {
      const r = await call<Figures>("rivm_vaccination", { regio: "Enschede" });
      newer(r.tabel, "50151NED");
      assert(r.cijfers.some((c) => typeof c["GM0153"] === "number" && typeof c["NL01"] === "number"), "no uptake figures");
      const k = await call<Figures>("rivm_vaccination", { vaccin: "BMR basisimmuun", ranglijst: true, top: 5 });
      assert(k.ranglijst?.length === 5 && (k.ranglijst[0]?.waarde ?? 101) <= (k.ranglijst[4]?.waarde ?? 0), JSON.stringify(k.ranglijst));
    },
  },
  {
    name: "rivm_mortality: causes for Nederland and a gemeente, life expectancy",
    async run() {
      const nl = await call<Figures>("rivm_mortality", { geslacht: "mannen" });
      newer(nl.tabel, "50153NED");
      assert(nl.cijfers.length >= 5, `causes: ${nl.cijfers.length}`);
      const gm = await call<Figures>("rivm_mortality", { regio: "Enschede", oorzaak: "kanker" });
      assert(gm.cijfers.some((c) => c["regio"] === "GM0153" && typeof c["direct_gestandaardiseerd"] === "number"), JSON.stringify(gm.cijfers));
      const le = await call<Figures>("rivm_mortality", { regio: "Enschede", wat: "levensverwachting", marges: true });
      assert(le.cijfers.length === 2 && le.cijfers.every((c) => (c["jaren"] as number) > 70), JSON.stringify(le.cijfers));
    },
  },
  {
    name: "rivm_mortality: detailed causes for Nederland, yearly and four-year",
    async run() {
      const y = await call<Figures>("rivm_mortality", { oorzaak: "longkanker" });
      newer(y.tabel, "50155NED");
      assert(typeof y.cijfers[0]?.["per_10000"] === "number", JSON.stringify(y.cijfers));
      const f = await call<Figures>("rivm_mortality", { oorzaak: "zelfdoding", jaar: "2021-2024" });
      assert(typeof f.cijfers[0]?.["direct_gestandaardiseerd"] === "number", JSON.stringify(f.cijfers));
      const age = await call<Figures>("rivm_health", { gebied: "Enschede", maat: "broze gezondheid" });
      assert(typeof age.cijfers[0]?.["GM0153"] === "number", JSON.stringify(age));
    },
  },
  {
    name: "rivm_care_costs: labelled care types with euro figures",
    async run() {
      const r = await call<Figures>("rivm_care_costs", { gebied: "Enschede" });
      newer(r.tabel, "50149NED");
      const ggz = r.cijfers.find((c) => c["gebied"] === "GM0153" && String(c["zorg"]).startsWith("GGZ"));
      assert(typeof ggz?.["kosten_per_10000"] === "number", JSON.stringify(r.cijfers.slice(0, 3)));
      assert(r.cijfers.filter((c) => c["gebied"] === "GM0153").length >= 13, "care types missing: the column descriptions changed");
      await rejects(callTool("rivm_care_costs", { jaar: 2014 }), /no care figures/);
    },
  },
];
