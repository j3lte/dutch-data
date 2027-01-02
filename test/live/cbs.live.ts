/**
 * Live smoke tests for the cbs_* tools (network). `bun run test:live cbs [name filter]`.
 */
import { ToolInputError } from "../../src/core/errors.ts";
import type { Result } from "../../src/sources/cbs/types.ts";
import { assert, callForFile, callTool, type LiveCase } from "./index.ts";

type Obj = Record<string, unknown>;

async function result(name: string, input: Obj): Promise<Result> {
  return (await callTool(name, input)) as Result;
}

export const cases: LiveCase[] = [
  {
    name: "search",
    async run() {
      const r = (await callTool("cbs_search_tables", { query: "bevolking leeftijd regio" })) as { id: string }[] | { tabellen: { id: string }[] };
      const hits = Array.isArray(r) ? r : r.tabellen;
      assert(hits.some((x) => x.id === "03759ned"), `03759ned not in ${hits.map((x) => x.id).join(",")}`);
    },
  },
  {
    name: "search english",
    async run() {
      const r = (await callTool("cbs_search_tables", { query: "population nationality", english: true })) as { id: string }[] | { tabellen: { id: string }[] };
      const hits = Array.isArray(r) ? r : r.tabellen;
      assert(hits[0]?.id.endsWith("ENG"), `first hit ${hits[0]?.id}`);
    },
  },
  {
    name: "search descriptions",
    async run() {
      const r = (await callTool("cbs_search_tables", { query: "werkloosheid", deep: true })) as { id: string }[] | { tabellen: { id: string }[] };
      const hits = Array.isArray(r) ? r : r.tabellen;
      assert(hits.length >= 2, `only ${hits.length} hits`);
    },
  },
  {
    name: "search politie catalog",
    async run() {
      const r = (await callTool("cbs_search_tables", { query: "misdrijven", catalog: "Politie", limit: 100 })) as { id: string; api: string }[] | { tabellen: { id: string; api: string }[] };
      const hits = Array.isArray(r) ? r : r.tabellen;
      assert(hits.length > 0 && hits.every((h) => h.api === "v3"), "no v3 Politie tables");
    },
  },
  {
    name: "region year 2005 (v3)",
    async run() {
      const r = (await callTool("cbs_region", { name: "Utrecht", year: "2005" })) as Obj;
      const text = JSON.stringify(r);
      assert(/GM\d{4}/.test(text) && /PV\d{2}/.test(text), `no GM/PV codes in ${text.slice(0, 300)}`);
    },
  },
  {
    name: "aggregateTo provincie 2010 sums to NL",
    async run() {
      const q = { table: "03759ned", measures: "M000352", period: "2010", aggregateTo: "provincie" };
      const rows = (await result("cbs_query", q)).rijen;
      const sum = rows.reduce((t, x) => t + Number(x.bevolking_op_1_januari), 0);
      const nl = await result("cbs_query", { table: "03759ned", measures: "M000352", period: "2010", region: "NL01" });
      const total = Number(nl.rijen[0]?.bevolking_op_1_januari);
      assert(rows.length === 12 && sum === total, `${rows.length} rows, sum ${sum} vs NL ${total}`);
    },
  },
  {
    name: "info",
    async run() {
      const r = (await callTool("cbs_table_info", { table: "03759ned" })) as { api: string; dimensies: unknown[] };
      assert(r.api === "v4" && r.dimensies.length === 5, `api ${r.api}, ${r.dimensies.length} dims`);
    },
  },
  {
    name: "info derden",
    async run() {
      const r = (await callTool("cbs_table_info", { table: "47013NED" })) as { api: string };
      assert(r.api === "v3", `api ${r.api}`);
    },
  },
  {
    name: "codes",
    async run() {
      const r = (await callTool("cbs_codes", { table: "85458NED", dimension: "Herkomstland", search: "turkije" })) as { codes: { id: string }[] };
      assert(r.codes.some((c) => c.id === "H008766"), "Turkije H008766 missing");
    },
  },
  {
    name: "codes Measure",
    async run() {
      const r = (await callTool("cbs_codes", { table: "37259ned", dimension: "Measure", search: "migratie" })) as { tabel: string; totaal: number; codes: unknown[] };
      assert(r.tabel === "37259ned" && r.codes.length >= 1 && r.totaal === r.codes.length, `measures ${JSON.stringify(r).slice(0, 200)}`);
      const capped = (await callTool("cbs_codes", { table: "37259ned", dimension: "Measure", limit: 2 })) as { totaal: number; codes: unknown[] };
      assert(capped.codes.length === 2 && capped.totaal > 2, `capped ${capped.codes.length}/${capped.totaal}`);
    },
  },
  {
    name: "methodology",
    async run() {
      const r = (await callTool("cbs_methodology", { table: "37259ned", section: 1 })) as { tekst: string; secties: string[] };
      assert(r.tekst.length > 200 && r.tekst.startsWith("1. "), `text ${r.tekst.slice(0, 40)}`);
      assert(r.secties.length >= 2, `${r.secties.length} sections`);
    },
  },
  {
    name: "query",
    async run() {
      const r = await result("cbs_query", { table: "03759ned", region: "Amsterdam,Rotterdam", period: "2020..2025", measures: "Bevolking op 1 januari" });
      assert(r.rijen.length === 12, `${r.rijen.length} rows`);
    },
  },
  {
    name: "query top",
    async run() {
      const r = await result("cbs_query", { table: "03759ned", filters: { RegioS: "gemeenten" }, period: "2025", measures: "M000352", top: 3 });
      assert(r.rijen[0]?.RegioS === "GM0363", `first ${r.rijen[0]?.RegioS}`);
    },
  },
  {
    // 627 buurten of Amsterdam: one URL of about 11.9 k characters gave HTTP 414 (limit about 8 000)
    name: "query many listed codes (URL length)",
    async run() {
      const r = await result("cbs_query", { table: "86165NED", filters: { WijkenEnBuurten: "@GM0363" }, measures: "Aantal inwoners", maxRows: 5_000 });
      assert(r.rijen.length > 100, `${r.rijen.length} rows`);
    },
  },
  {
    name: "query within provincie",
    async run() {
      const r = await result("cbs_query", { table: "03759ned", level: "gemeente", within: "Utrecht (PV)", period: "2025", measures: "M000352" });
      assert(r.rijen.length === 26, `${r.rijen.length} gemeenten`);
    },
  },
  {
    name: "query within veiligheidsregio",
    async run() {
      const r = await result("cbs_query", { table: "37259ned", level: "gemeente", within: "VR13", period: "2025", measures: "Immigratie" });
      assert(r.rijen.length === 6, `${r.rijen.length} gemeenten`);
    },
  },
  {
    name: "query count split",
    async run() {
      // split on Geslacht, one code per request: each request must still select Geslacht (or men and women merge)
      const r = (await callTool("cbs_query", {
        table: "03759ned",
        filters: { RegioS: "gemeenten", Leeftijd: "*", Geslacht: "3000,4000" },
        measures: "M000352",
        countOnly: true,
      })) as { requests: number; urls?: string[] };
      assert(r.requests >= 2, `${r.requests} requests`);
      assert(r.urls?.every((u) => (new URL(u).searchParams.get("$select") ?? "").split(",").includes("Geslacht")), "a chunk lacks Geslacht in $select");
    },
  },
  {
    name: "query v4 lags",
    async run() {
      // v4 lagged v3 here (2026-12: v4 2021+2023, v3 2021+2023+2025) → served from v3; passes too once v4 catches up
      const r = await result("cbs_query", { table: "85322NED", filters: { Marges: "MW00000", RegioS: "NL01" }, period: "laatste", measures: "Totaal slachtoffers" });
      const year = Number(r.vast.Perioden?.match(/\((\d{4})JJ00\)/)?.[1]);
      assert(year >= 2025, `latest period ${r.vast.Perioden}`);
    },
  },
  {
    name: "query v3",
    async run() {
      const r = await result("cbs_query", { table: "03759ned", v3: true, region: "Utrecht", period: "2020..2022", measures: "Bevolking op 1 januari" });
      assert(r.api === "v3" && r.rijen.length === 3, `api ${r.api}, ${r.rijen.length} rows`);
    },
  },
  {
    name: "query derden",
    async run() {
      const r = await result("cbs_query", { table: "47013NED", region: "Amsterdam", period: "2025", filters: { SoortMisdrijf: "1.1.1" } });
      const v = r.rijen[0]?.geregistreerde_misdrijven;
      assert(typeof v === "number" && v > 0, `geregistreerde_misdrijven ${v}`);
    },
  },
  {
    name: "raw",
    async run() {
      const r = (await callTool("cbs_raw", { path: "CBS/03759ned/Dimensions" })) as { rijen: unknown[] };
      assert(r.rijen.length === 5, `${r.rijen.length} dimensions`);
      // no $top: one row beyond the limit, not a page of 100 000 observations
      const o = (await callTool("cbs_raw", { path: "CBS/03759ned/Observations", limit: 5 })) as { url: string; rijen: unknown[]; afgekapt?: boolean };
      assert(o.url.endsWith("$top=6") && o.rijen.length === 5 && o.afgekapt === true, `observations ${o.url} ${o.rijen.length}`);
      const p = (await callTool("cbs_raw", { path: "CBS/03759ned/Properties" })) as { waarde?: unknown };
      assert(!!p.waarde, "Properties is no collection: no $top");
    },
  },
  {
    name: "population bands",
    async run() {
      const r = await result("cbs_population", { regions: "Utrecht (PV)", ageBands: "0-17,18-64,65+", period: "2025" });
      assert(r.rijen.length === 3, `${r.rijen.length} rows`);
      const sum = r.rijen.reduce((a, x) => a + (typeof x.pct === "number" ? x.pct : 0), 0);
      assert(Math.abs(sum - 100) < 0.1, `pct sums to ${sum}`);
    },
  },
  {
    name: "population overlapping and tot bands",
    async run() {
      const r = await result("cbs_population", { ageBands: "65+,80+,0 tot 15", period: "2025" });
      const [p65, p80, kids] = r.rijen.map((x) => x.bevolking_op_1_januari as number);
      assert(r.rijen.map((x) => x.leeftijd).join() === "65+,80+,0-14", `labels ${r.rijen.map((x) => x.leeftijd).join()}`);
      assert((p65 ?? 0) > 3_000_000 && (p80 ?? 0) > 800_000 && (p80 ?? 0) < (p65 ?? 0) / 2, `65+ ${p65}, 80+ ${p80}`);
      assert((kids ?? 0) > 2_500_000 && (kids ?? 0) < 3_000_000, `0-14 ${kids}`);
      // the same band twice (also spelled differently) is one row with the single count, not doubled
      const dup = await result("cbs_population", { ageBands: "65+,65+,0-14,0 tot 15", period: "2025" });
      assert(dup.rijen.map((x) => x.leeftijd).join() === "65+,0-14", `labels ${dup.rijen.map((x) => x.leeftijd).join()}`);
      assert(dup.rijen[0]?.bevolking_op_1_januari === p65 && dup.rijen[1]?.bevolking_op_1_januari === kids, `65+ ${dup.rijen[0]?.bevolking_op_1_januari}`);
    },
  },
  {
    name: "population average age: NL01 near 42, every gemeente in one call",
    async run() {
      const nl = await result("cbs_population", { gemiddeldeLeeftijd: true, period: "2025" });
      const mean = nl.rijen[0]?.gemiddeldeLeeftijd as number;
      assert(mean > 41 && mean < 44.5, `NL01 mean age ${mean}`);
      // 1988: single years stop at 94, 95+ is the open class (no one dropped: the count is the table's total)
      const old = await result("cbs_population", { gemiddeldeLeeftijd: true, period: "1988" });
      const m88 = old.rijen[0]?.gemiddeldeLeeftijd as number;
      assert(m88 > 34 && m88 < 38 && String(old.let).includes("95+"), `1988 mean age ${m88}, let ${old.let}`);
      const gm = await result("cbs_population", { level: "gemeente", gemiddeldeLeeftijd: true });
      assert(gm.rijen.length > 300 && gm.rijen.every((x) => typeof x.gemiddeldeLeeftijd === "number"), `${gm.rijen.length} gemeenten`);
    },
  },
  {
    name: "compareTo: all gemeenten, 2015 vs latest, top 10 by verschil_pct in one call",
    async run() {
      const r = await result("cbs_query", { table: "03759ned", level: "gemeente", compareTo: "2015", measures: "M000352", top: 10, sortBy: "verschil_pct" });
      const pcts = r.rijen.map((x) => x.verschil_pct as number);
      assert(r.rijen.length === 10 && pcts.every((v, i) => typeof v === "number" && (i === 0 || v <= (pcts[i - 1] as number))), `rows ${JSON.stringify(pcts)}`);
      assert(r.vergelekenMet === "2015 (2015JJ00)" && String(r.let).includes("herindelingen"), `vergelekenMet ${r.vergelekenMet}, let ${r.let}`);
      // 2014 has only "95 jaar of ouder" above 94: 90+ counts it (without it, 2014 → 2015 looked like +27 %)
      const old = await result("cbs_population", { ageBands: "90+", period: "2015", compareTo: "2014" });
      const p90 = old.rijen[0]?.verschil_pct as number;
      assert(p90 > 0 && p90 < 10 && String(old.let).includes("2014"), `90+ 2014 → 2015 ${p90}%, let ${old.let}`);
      const grijs = await result("cbs_query", { table: "37296ned", measures: "Grijze druk", compareTo: "2015" });
      assert(grijs.kolommen.verschil?.eenheid === "procentpunt", `grijze druk verschil ${JSON.stringify(grijs.kolommen.verschil)}`);
      const age = await result("cbs_population", { level: "gemeente", gemiddeldeLeeftijd: true, compareTo: "2015", top: 5, sortBy: "verschil" });
      assert(age.rijen.length === 5 && typeof age.rijen[0]?.verschil === "number", `mean age change ${JSON.stringify(age.rijen[0])}`);
    },
  },
  {
    name: "period the table lacks",
    async run() {
      try {
        await callTool("cbs_query", { table: "03759ned", period: "2024-03" });
      } catch (e) {
        assert(e instanceof ToolInputError && /Available periods: years/.test(e.hint ?? ""), `got ${(e as Error).message}`);
        return;
      }
      throw new Error("expected an input error for 2024-03");
    },
  },
  {
    name: "region suffix picks the type",
    async run() {
      const r = (await callTool("cbs_region", { name: "Utrecht (VR)" })) as Obj;
      assert(r.code === "VR09", `code ${r.code}`);
    },
  },
  {
    name: "population ranking",
    async run() {
      const r = await result("cbs_population", { level: "gemeente", within: "Zeeland", ageBands: "65+", top: 3, sortBy: "pct" });
      assert(r.rijen.length === 3 && typeof r.rijen[0]?.pct === "number", "no ranking");
      assert((r.rijen[0]?.pct as number) >= (r.rijen[2]?.pct as number), "not sorted");
    },
  },
  {
    name: "age pyramid",
    async run() {
      const r = (await callTool("cbs_age_pyramid", { regions: "Utrecht", bandWidth: 10 })) as { piramides: { groepen: unknown[] }[] };
      assert(r.piramides[0]?.groepen.length === 11, `${r.piramides[0]?.groepen.length} bands`);
    },
  },
  {
    name: "origin",
    async run() {
      const r = await result("cbs_origin", { regions: "Rotterdam" });
      assert(r.rijen.find((x) => x.Herkomstland === "T001040")?.pct === 100, "total is not 100%");
    },
  },
  {
    name: "migration",
    async run() {
      const r = await result("cbs_migration", { regions: "Amsterdam", period: "2023..2024" });
      assert(r.rijen.length === 2 && typeof r.rijen[0]?.saldo_buitenlandse_migratie === "number", "no saldo");
    },
  },
  {
    name: "migration by country",
    async run() {
      const r = await result("cbs_migration_by_country", { period: "2024" });
      assert(r.rijen.length > 5, `${r.rijen.length} rows`);
    },
  },
  {
    name: "neighbourhood profile",
    async run() {
      const r = await result("cbs_neighbourhood", { areas: "Jordaan" });
      const v = r.rijen[0]?.aantal_inwoners;
      assert(typeof v === "number" && v > 1000, `aantal_inwoners ${v}`);
    },
  },
  {
    name: "neighbourhood ranking",
    async run() {
      const r = await result("cbs_neighbourhood", { within: "Utrecht", level: "buurt", rankBy: "Aantal inwoners", top: 3 });
      assert(r.rijen.length === 3, `${r.rijen.length} rows`);
    },
  },
  {
    name: "region",
    async run() {
      const r = (await callTool("cbs_region", { name: "Utrecht" })) as { provincies?: { code: string } };
      assert(r.provincies?.code === "PV26", `provincie ${r.provincies?.code}`);
    },
  },
  {
    name: "region members",
    async run() {
      const r = (await callTool("cbs_region", { name: "VR13" })) as { aantal: number };
      assert(r.aantal === 6, `${r.aantal} gemeenten`);
    },
  },
  {
    // 31,730 observations, so CBS must honour the page size and give a next link, with the values in the order of Id
    name: "file over two pages",
    async run() {
      const files: string[] = [];
      const r = (await callForFile(files, "cbs_query", { table: "03759ned", level: "gemeente", period: "1988..2025", measures: "M000352", asFile: true })) as Result & { rijenTotaal: number };
      const table = files[0]?.split("\r\n\r\n")[0]?.split("\r\n").slice(1) ?? [];
      assert(table.length === r.rijenTotaal && table.length > 18_000, `${table.length} lines for ${r.rijenTotaal} rows`);
      assert(new Set(table.map((line) => line.split(";", 3).join(";"))).size === table.length, "a region and period twice");
      const inhabitants = table.filter((line) => line.includes(";2025JJ00;")).reduce((sum, line) => sum + Number(line.split(";").at(-1)), 0);
      assert(inhabitants > 17_900_000 && inhabitants < 18_200_000, `${inhabitants} inhabitants in 2025`);
    },
  },
];
