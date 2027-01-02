/**
 * Live smoke tests against dataderden.cbs.nl (Politie tables), api.politie.nl, CBS StatLine and PDOK (network).
 * `bun run test:live politie [case]`. One case per tool, small inputs; checks shapes and a few stable facts.
 */
import { ToolInputError } from "../../src/core/errors.ts";
import { assert, callTool, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown> = {}): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), "expected an array");
  return x as Row[];
}

async function expectInputError(name: string, input: Record<string, unknown>, re: RegExp): Promise<void> {
  try {
    await callTool(name, input);
  } catch (err) {
    assert(err instanceof ToolInputError, `expected ToolInputError, got ${(err as Error).name}: ${(err as Error).message}`);
    assert(re.test(`${err.message}\n${err.hint ?? ""}`), `message "${err.message}" does not match ${re}`);
    return;
  }
  throw new Error("expected an input error");
}

export const cases: LiveCase[] = [
  {
    name: "tables",
    async run() {
      const t = rows(await callTool("politie_tables"));
      assert(t.length === 12, `${t.length} tables`);
      assert(t.some((x) => x.id === "47013NED"), "47013NED listed");
    },
  },
  {
    name: "table_info",
    async run() {
      const o = await obj("politie_table_info", { table: "47013NED" });
      assert(String(o.laatstePeriode).includes("MM"), `laatstePeriode ${o.laatstePeriode}`);
      assert(rows(o.onderwerpen).some((x) => x.key === "GeregistreerdeMisdrijven_1"), "topic");
    },
  },
  {
    name: "methodology section",
    async run() {
      const o = await obj("politie_methodology", { table: "47025NED", section: 1 });
      assert(String(o.tekst).includes("TOELICHTING"), String(o.tekst).slice(0, 80));
    },
  },
  {
    name: "find_region wijk",
    async run() {
      const found = await callTool("politie_find_region", { query: "jordaan" });
      // a cut list comes as {totaal, let, regios}
      const r = rows((found as { regios?: unknown }).regios ?? found);
      assert(r[0]?.code === "WK0363AB", `first ${JSON.stringify(r[0])}`);
    },
  },
  {
    name: "crime_types",
    async run() {
      const f = await obj("politie_crime_types", { query: "fraude" });
      const r = rows(f.soorten);
      assert(r.length === 3, `${r.length} fraude types`);
      assert(f.tabel === "47013NED" && String(f.bron).includes("47013NED"), `source ${f.tabel} ${f.bron}`);
      const o = rows((await obj("politie_crime_types", { dataset: "overlast" })).soorten);
      assert(o.some((x) => x.code === "E33"), "E33 verward persoon");
    },
  },
  {
    name: "area eenheid",
    async run() {
      const o = await obj("politie_area", { region: "Amsterdam (RE)" });
      assert(rows(o.gemeenten).length === 6, `gemeenten ${JSON.stringify(o.gemeenten)}`);
      assert((o.inwoners as number) > 1_000_000, `inwoners ${o.inwoners}`);
    },
  },
  {
    name: "area gemeente",
    async run() {
      const o = await obj("politie_area", { region: "Utrecht" });
      assert(o.code === "GM0344", `code ${o.code}`);
      assert(String(o.eenheid).includes("RE03"), `eenheid ${o.eenheid}`);
    },
  },
  {
    name: "address",
    async run() {
      const o = await obj("politie_address", { location: "Dam 1, Amsterdam" });
      assert(o.buurt === "BU0363AE02", `buurt ${o.buurt}`);
      assert(String(o.eenheid).includes("RE05"), `eenheid ${o.eenheid}`);
    },
  },
  {
    name: "crimes",
    async run() {
      const o = await obj("politie_crimes", { regions: "Amsterdam,Rotterdam", category: "1.1.1", period: "2025" });
      const r = rows(o.rijen);
      assert(r.length === 2, `${r.length} rows`);
      assert(o.tabel === "47013NED", `tabel ${o.tabel}`);
    },
  },
  {
    name: "crimes perInhabitant eenheid",
    async run() {
      const o = await obj("politie_crimes", { regions: "RE05", period: "2025", perInhabitant: true });
      const r = rows(o.rijen)[0] as Row;
      assert((r.geregistreerde_misdrijven_per_1000 as number) > 0, `rate ${r.geregistreerde_misdrijven_per_1000}`);
    },
  },
  {
    name: "crimes wijk",
    async run() {
      const o = await obj("politie_crimes", { regions: "Jordaan", period: "laatste:2" });
      assert(o.tabel === "47022NED", `tabel ${o.tabel}`);
      assert(rows(o.rijen).length === 2, "2 months");
    },
  },
  {
    name: "crimes woonplaats",
    async run() {
      const o = await obj("politie_crimes", { regions: "WP1182", period: "2025" });
      assert(o.tabel === "47015NED", `tabel ${o.tabel}`);
    },
  },
  {
    name: "nuisance",
    async run() {
      const o = await obj("politie_nuisance", { regions: "Utrecht", category: "alle", period: "2025" });
      assert(rows(o.rijen).length === 9, `${rows(o.rijen).length} rows`);
    },
  },
  {
    name: "clearance",
    async run() {
      const o = await obj("politie_clearance", { regions: "NL01", period: "2023" });
      assert(((rows(o.rijen)[0] as Row).ophelderingen_pct as number) > 0, JSON.stringify(rows(o.rijen)[0]));
    },
  },
  {
    name: "response_times",
    async run() {
      const o = await obj("politie_response_times", { regions: "Tholen", period: "2025" });
      assert(((rows(o.rijen)[0] as Row).totaal as number) > 0, JSON.stringify(rows(o.rijen)[0]));
    },
  },
  {
    name: "trend perInhabitant",
    async run() {
      const o = await obj("politie_trend", { regions: "Utrecht (PV)", category: "woning", from: "2022", perInhabitant: true });
      const jaren = rows((rows(o.reeksen)[0] as Row).jaren);
      assert(jaren.length >= 4, `${jaren.length} years`);
      assert(typeof (jaren[1] as Row).verschilPct === "number", "verschilPct");
    },
  },
  {
    name: "year_to_date rolling",
    async run() {
      const o = await obj("politie_year_to_date", { regions: "Amsterdam", rolling: true });
      assert(((rows(o.rijen)[0] as Row).nu as number) > 0, "nu > 0");
    },
  },
  {
    name: "breakdown wijk",
    async run() {
      const o = await obj("politie_breakdown", { region: "Jordaan", period: "2025", top: 3 });
      assert(rows((rows(o.perioden)[0] as Row).soorten).length === 3, "3 soorten");
    },
  },
  {
    name: "ranking",
    async run() {
      const o = await obj("politie_ranking", { category: "woning", period: "2025", top: 3 });
      assert(rows(o.ranking).length === 3, "3 rows");
    },
  },
  {
    name: "ranking within perInhabitant",
    async run() {
      const o = await obj("politie_ranking", { within: "Gelderland", period: "2025", perInhabitant: true, top: 3 });
      assert((o.aantalGebieden as number) >= 45, `aantalGebieden ${o.aantalGebieden}`);
      assert(o.filter === "Gelderland", `filter ${o.filter}`);
      assert(typeof (rows(o.ranking)[0] as Row).per1000 === "number", "per1000");
    },
  },
  {
    name: "ranking buurt",
    async run() {
      const o = await obj("politie_ranking", { level: "buurt", within: "Amsterdam", period: "2025", top: 3 });
      assert((rows(o.ranking)[0] as Row).gemeente === "Amsterdam", JSON.stringify(rows(o.ranking)[0]));
    },
  },
  {
    name: "ranking compareTo",
    async run() {
      const o = await obj("politie_ranking", { level: "provincie", period: "2025", compareTo: "2024", top: 3 });
      assert("verschilPct" in (rows(o.ranking)[0] as Row), "verschilPct");
    },
  },
  {
    name: "ranking reactietijd",
    async run() {
      const o = await obj("politie_ranking", { dataset: "reactietijd", topic: "relatief", period: "2025", ascending: true, top: 3 });
      const r = rows(o.ranking);
      assert(r.length === 3, "3 rows");
      assert((r[0]?.nu as number) <= (r[1]?.nu as number), "ascending");
    },
  },
  {
    name: "ranking reactietijd over months",
    async run() {
      // several months: the share of the summed meldingen, never a sum of percentages
      // the year of the newest month: in January the current year has no months yet
      const newest = (await obj("politie_ranking", { dataset: "reactietijd", topic: "relatief", period: "laatste", top: 1 })).periode as string[];
      for (const period of ["laatste:3", String(newest[0]).slice(0, 4)]) {
        const o = await obj("politie_ranking", { dataset: "reactietijd", topic: "relatief", period, top: 500 });
        const r = rows(o.ranking);
        assert((o.aantalGebieden as number) > 200, `${period}: ${o.aantalGebieden} gemeenten`);
        assert(r.every((x) => (x.nu as number) >= 0 && (x.nu as number) <= 100 && (x.basis as number) >= 20), `${period}: % out of range`);
      }
    },
  },
  {
    name: "names that look like codes",
    async run() {
      const r = rows((await obj("politie_crimes", { regions: "Renkum", period: "2025" })).rijen);
      assert(r[0]?.code === "GM0274", `Renkum ${r[0]?.code}`);
      const f = rows((await obj("politie_crimes", { regions: "Friesland", period: "2025" })).rijen);
      assert(f[0]?.code === "PV21", `Friesland ${f[0]?.code}`);
      await expectInputError("politie_crimes", { regions: "Centrum", level: "wijk", period: "2025" }, /Centrum in .+\(WK/);
      // Amsterdam's Centrum is a stadsdeel, not a wijk: Alkmaar has one
      const c = rows((await obj("politie_crimes", { regions: "Centrum (Alkmaar)", level: "wijk", period: "2025" })).rijen);
      assert(String(c[0]?.code).startsWith("WK0361"), `Centrum (Alkmaar) ${c[0]?.code}`);
    },
  },
  {
    name: "name with its gemeente in brackets",
    async run() {
      // the wijk Rijswijk in Altena (GM1959), not the gemeente Rijswijk (ZH.) (GM0603)
      const r = rows((await obj("politie_crimes", { regions: "Rijswijk (Altena)", period: "2025" })).rijen);
      assert(String(r[0]?.code).startsWith("WK1959"), `Rijswijk (Altena) ${r[0]?.code}`);
      // an exact title (woonplaats or wijk "Rijswijk (NB)"), not the gemeente with the same base name
      const nb = rows((await obj("politie_crimes", { regions: "Rijswijk (NB)", period: "2025" })).rijen);
      assert(nb[0]?.code !== "GM0603", `Rijswijk (NB) ${nb[0]?.code}`);
      // Haren in the gemeente Groningen: its wijken/buurten (ambiguous), not the woonplaats Haren elsewhere
      await expectInputError("politie_crimes", { regions: "Haren (Groningen)", period: "2025" }, /Haren.+\(WK0014|BU0014/);
    },
  },
  {
    name: "ranking one category",
    async run() {
      // 'alle' ranks the total row only, never the total plus every sub-type
      const all = await obj("politie_ranking", { level: "provincie", period: "2025", category: "alle", top: 12 });
      const tot = await obj("politie_ranking", { level: "provincie", period: "2025", top: 12 });
      assert(all.soort === "Totaal misdrijven", `soort ${all.soort}`);
      assert(JSON.stringify(all.ranking) === JSON.stringify(tot.ranking), "alle = the total");
      await expectInputError("politie_ranking", { level: "provincie", period: "2025", category: "1.4" }, /1\.4\.1 Zedendelicten/);
    },
  },
  {
    name: "neighbourhood_profile",
    async run() {
      const o = await obj("politie_neighbourhood_profile", { location: "Dam 1, Amsterdam" });
      assert(rows(o.vergelijking).length === 3, "buurt, wijk, gemeente");
      assert(typeof (rows(o.vergelijking)[2] as Row).per1000 === "number", "gemeente per1000");
    },
  },
  {
    name: "geojson",
    async run() {
      const o = await obj("politie_geojson", { within: "Utrecht (PV)", period: "2025", perInhabitant: true });
      const fs = rows(o.features);
      assert(fs.length === 26, `${fs.length} features`);
      assert(JSON.stringify(o).length < 400_000, `size ${JSON.stringify(o).length}`);
      assert(/gebiedsindelingen\/\d{4} /.test(String((o.metadata as Row).grenzen)), `grenzen ${(o.metadata as Row).grenzen}`);
    },
  },
  {
    name: "geojson capped",
    async run() {
      const o = await obj("politie_geojson", { level: "buurt", within: "Amsterdam", period: "2025", maxFeatures: 10 });
      const m = o.metadata as Row;
      assert(rows(o.features).length === 10, "10 features");
      assert((m.featuresTotaal as number) > 400, `featuresTotaal ${m.featuresTotaal}`);
    },
  },
  {
    name: "wanted near",
    async run() {
      const o = await obj("politie_wanted", { near: "Eindhoven", radiusKm: 5, top: 3 });
      assert(rows(o.items).length > 0, "items");
      assert(o.straalKm === 5, `straal ${o.straalKm}`);
    },
  },
  {
    name: "missing + case",
    async run() {
      const o = await obj("politie_missing", { top: 2 });
      const items = rows(o.items);
      assert(items.length === 2, "2 items");
      const c = await obj("politie_case", { uuid: items[0]?.uuid as string });
      assert(typeof c.tekst === "string" || c.tekst === null, "tekst");
      assert(Array.isArray(c.signalementen), "signalementen");
    },
  },
  {
    name: "news",
    async run() {
      const o = await obj("politie_news", { query: "inbraak", top: 3 });
      assert(rows(o.items).length === 3, "3 items");
    },
  },
  {
    name: "community_officer",
    async run() {
      const o = await obj("politie_community_officer", { location: "Dam 1, Amsterdam" });
      assert(rows(o.wijkagenten).some((w) => w.verantwoordelijk === true), "a responsible wijkagent");
    },
  },
  {
    name: "stations",
    async run() {
      const o = await obj("politie_stations", { location: "3511AB", top: 2 });
      assert(rows(o.bureaus).length > 0, "bureaus");
    },
  },
  {
    name: "urgent",
    async run() {
      const o = await obj("politie_urgent");
      assert(Array.isArray(o.items), "items array");
    },
  },
  {
    name: "raw",
    async run() {
      const o = await obj("politie_raw", { table: "47013NED", entity: "Perioden", limit: 2 });
      assert(rows(o.rijen).length === 2, "2 rows");
      assert(o.afgekapt === true, "afgekapt");
    },
  },
  {
    name: "input errors",
    async run() {
      await expectInputError("politie_crimes", { regions: "Bergen" }, /ambiguous/);
      await expectInputError("politie_raw", { table: "83765NED" }, /not in the Politie catalog/);
      await expectInputError("politie_crimes", { regions: "Amsterdam", period: "2025-13x" }, /bad period/);
    },
  },
];
