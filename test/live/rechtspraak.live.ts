/**
 * Live smoke tests against data.rechtspraak.nl and openrechtspraak.nl (network). `bun run test:live rechtspraak [case]`.
 * Sequential, through the source throttle (8/s), so the run stays under the service's 10 requests/s.
 */
import { ToolInputError } from "../../src/core/errors.ts";
import { callTool } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown>): Promise<Row> {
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
    name: "info",
    async run() {
      const o = await obj("rechtspraak_info", {});
      assert((o.eclis_totaal as number) > 3_000_000, `eclis_totaal ${o.eclis_totaal}`);
      assert((o.met_tekst as number) > 900_000, `met_tekst ${o.met_tekst}`);
    },
  },
  {
    name: "search",
    async run() {
      const o = await obj("rechtspraak_search", { limit: 3 });
      assert(rows(o.uitspraken).length === 3, "3 hits");
      assert((o.totaal as number) > 900_000, `totaal ${o.totaal}`);
    },
  },
  {
    name: "search filters",
    async run() {
      const o = await obj("rechtspraak_search", { court: ["Rechtbank Amsterdam"], area: ["civiel recht"], date: "2025", limit: 5 });
      for (const u of rows(o.uitspraken)) {
        assert(String(u.ecli).startsWith("ECLI:NL:RBAMS:2025:"), `ecli ${u.ecli}`);
        assert(String(u.datum).startsWith("2025"), `datum ${u.datum}`);
      }
    },
  },
  {
    name: "search place",
    async run() {
      const o = await obj("rechtspraak_search", { court: ["Utrecht"], limit: 1 });
      assert(String(rows(o.uitspraken)[0]?.ecli).includes(":RBMNE:"), "Utrecht → RBMNE");
    },
  },
  {
    name: "search summaryRegex",
    async run() {
      const o = await obj("rechtspraak_search", { court: ["RBAMS"], date: "2025", summaryRegex: "ontruiming", limit: 3 });
      const r = rows(o.uitspraken);
      assert(r.length === 3, `${r.length} hits`);
      for (const u of r) assert(/ontruiming/i.test(`${u.samenvatting} ${u.zaaknummer}`), `no match in ${u.ecli}`);
    },
  },
  {
    name: "search conclusie HR",
    async run() {
      const o = await obj("rechtspraak_search", { court: ["HR"], type: "conclusie", limit: 2 });
      for (const u of rows(o.uitspraken)) assert(String(u.ecli).includes(":PHR:"), `ecli ${u.ecli}`);
    },
  },
  {
    name: "search withMetadata",
    async run() {
      const o = await obj("rechtspraak_search", { court: ["HR"], date: "2024-07-02", limit: 2, withMetadata: true });
      for (const u of rows(o.uitspraken)) assert(Array.isArray(u.rechtsgebieden), `no rechtsgebieden on ${u.ecli}`);
    },
  },
  {
    name: "search ljn",
    async run() {
      const o = await obj("rechtspraak_search", { ljn: "AA1005", includeWithoutText: true });
      assert(rows(o.uitspraken)[0]?.ecli === "ECLI:NL:RBARN:1998:AA1005", "LJN → ECLI");
    },
  },
  {
    name: "search oldestFirst",
    async run() {
      const o = await obj("rechtspraak_search", { oldestFirst: true, limit: 1, includeWithoutText: true });
      assert(String(rows(o.uitspraken)[0]?.gewijzigd) < "2014", "oldest modified first");
    },
  },
  {
    name: "count",
    async run() {
      const o = await obj("rechtspraak_count", { area: ["strafrecht"], date: "2024" });
      assert((o.totaal as number) > 1000, `totaal ${o.totaal}`);
    },
  },
  {
    name: "count per year",
    async run() {
      const o = await obj("rechtspraak_count", { court: ["HR"], date: "2022..2024", groupBy: "year" });
      const g = rows(o.groepen);
      assert(g.length === 3 && g.every((x) => (x.aantal as number) > 100), JSON.stringify(g));
    },
  },
  {
    name: "count per area",
    async run() {
      const o = await obj("rechtspraak_count", { date: "2025", groupBy: "area" });
      assert(rows(o.groepen).length === 4, "4 main areas");
    },
  },
  {
    name: "count per court",
    async run() {
      const o = await obj("rechtspraak_count", { court: ["gerechtshoven"], date: "2025", groupBy: "court" });
      assert(rows(o.groepen).length === 4, "4 gerechtshoven");
    },
  },
  {
    name: "count without text",
    async run() {
      const o = await obj("rechtspraak_count", { court: ["TGZCTG"] });
      assert(o.totaal === 0 && /includeWithoutText/.test(String(o.let)), JSON.stringify(o));
    },
  },
  {
    name: "ruling",
    async run() {
      const o = await obj("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], chars: 500 });
      assert(o.instantie === "Hoge Raad", "instantie");
      assert(rows(o.relaties)[0]?.ecli === "ECLI:NL:PHR:2024:482", "relation to the conclusie");
      assert((o.tekens as number) > 1000 && String(o.tekst).length < 600, "text truncated");
    },
  },
  {
    name: "ruling match",
    async run() {
      const o = await obj("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], match: "cassatie" });
      assert(rows(o.fragmenten).length > 0, "fragments");
    },
  },
  {
    name: "ruling metaOnly several",
    async run() {
      const r = rows(await callTool("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000", "ECLI:NL:PHR:2024:482"], metaOnly: true }));
      assert(r.length === 2 && r[1]?.type === "Conclusie", JSON.stringify(r.map((x) => x.type)));
    },
  },
  {
    name: "ruling by link",
    async run() {
      // hash route of the uitspraken app and linkeddata.overheid.nl's ext-id: both resolve to the ECLI
      const links = [
        "https://uitspraken.rechtspraak.nl/#!/details?id=ECLI:NL:HR:2019:2006",
        "https://linkeddata.overheid.nl/front/portal/document-viewer?ext-id=ECLI:NL:HR:2019:2006",
      ];
      for (const link of links) {
        const o = await obj("rechtspraak_ruling", { ecli: [link], metaOnly: true });
        assert(o.ecli === "ECLI:NL:HR:2019:2006", `${link} → ${o.ecli}`);
        assert(o.instantie === "Hoge Raad", `instantie ${o.instantie}`);
      }
    },
  },
  {
    name: "ruling 404",
    async run() {
      const o = await obj("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:1900:99999"] });
      assert(o.fout === "niet gevonden", JSON.stringify(o));
    },
  },
  {
    name: "ruling part",
    async run() {
      const o = await obj("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], part: "beslissing" });
      assert(o.deel === "beslissing" && /De Hoge Raad/.test(String(o.tekst)), "beslissing text");
      assert((o.tekens as number) < 2000, `tekens ${o.tekens}`);
      assert(o.publicatiedatum === "2024-07-02", `publicatiedatum ${o.publicatiedatum}`);
    },
  },
  {
    name: "ruling verwijzingen",
    async run() {
      const o = await obj("rechtspraak_ruling", { ecli: ["ECLI:NL:CRVB:2005:AS2010"], metaOnly: true });
      assert(o.publicatiedatum === "2005-01-11", `publicatiedatum ${o.publicatiedatum}`);
      assert(rows(o.verwijzingen).some((v) => String(v.url).startsWith("https://wetten.overheid.nl/jci")), "law link");
    },
  },
  {
    name: "chain",
    async run() {
      const o = await obj("rechtspraak_chain", { ecli: "ECLI:NL:HR:2024:1000" });
      assert(rows(o.documenten).length >= 2, "≥ 2 documents");
    },
  },
  {
    name: "judges",
    async run() {
      const o = await obj("rechtspraak_judges", { name: "V. van den Brink" });
      assert(o.totaal === 1, `totaal ${o.totaal}`);
      assert(rows(rows(o.rechters)[0]?.functies).length > 0, "functies");
    },
  },
  {
    name: "judge rulings",
    async run() {
      const o = await obj("rechtspraak_judge_rulings", { judge: "V. van den Brink", limit: 3 });
      const r = rows(o.uitspraken);
      assert(r.length === 3 && (o.totaal as number) > 1000, `${r.length} of ${o.totaal}`);
      for (const u of r) assert(/^ECLI:NL:/.test(String(u.ecli)) && /^\d{4}-\d\d-\d\d$/.test(String(u.datum)), JSON.stringify(u));
    },
  },
  {
    name: "judge ambiguous",
    async run() {
      await expectInputError("rechtspraak_judge_rulings", { judge: "brink" }, /more precise name/);
    },
  },
  {
    name: "values courts",
    async run() {
      const o = await obj("rechtspraak_values", { list: "courts", filter: "gerechtshof" });
      assert((o.aantal as number) >= 4, `aantal ${o.aantal}`);
    },
  },
  {
    name: "values areas",
    async run() {
      assert(rows(await callTool("rechtspraak_values", { list: "areas" })).length > 25, "> 25 areas");
    },
  },
  {
    name: "values procedures",
    async run() {
      assert(rows(await callTool("rechtspraak_values", { list: "procedures", filter: "cassatie" })).length >= 2, "≥ 2 procedures");
    },
  },
  {
    name: "raw",
    async run() {
      const o = await obj("rechtspraak_raw", { path: "uitspraken/zoeken?max=1" });
      assert(String(o.xml).includes("<feed"), "feed XML");
    },
  },
  {
    name: "bad date",
    async run() {
      await expectInputError("rechtspraak_search", { date: "2024-13" }, /bad date/);
    },
  },
  {
    name: "bad area",
    async run() {
      await expectInputError("rechtspraak_search", { area: ["huurrecht"] }, /summaryRegex/);
    },
  },
];
