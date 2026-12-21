/**
 * Live smoke tests against the Algoritmeregister (algoritmes.overheid.nl/api, keyless, unofficial JSON API). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live algoritmes [case]`. About 12 requests; a LARS code is found at run time.
 */
import { assert, callTool, rejects, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown> = {}): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), "expected an array");
  return x as Row[];
}

export const cases: LiveCase[] = [
  {
    name: "search by organisation name: Belastingdienst resolves and every row is its own",
    async run() {
      const r = await obj("algoritmes_search", { organisatie: "Belastingdienst", top: 5 });
      const org = r.organisatie as Row;
      assert(org.orgId === "189378" && org.naam === "Belastingdienst", `organisatie ${JSON.stringify(org)}`);
      const a = rows(r.algoritmes);
      assert(Number(r.totaal) > 20 && a.length === 5, `totaal ${String(r.totaal)}, rows ${a.length}`);
      assert(a.every((x) => x.organisatie === "Belastingdienst" && /^\d{6,10}$/.test(String(x.lars)) && String(x.url).startsWith("https://algoritmes.overheid.nl/nl/algoritme/")), "row shape");
      assert(String(a[0]?.geregistreerd) >= String(a[4]?.geregistreerd), "not newest first");
    },
  },
  {
    name: "detail: the first hit in full, sections as text, built url",
    async run() {
      const first = rows((await obj("algoritmes_search", { zoek: "fraude", top: 1 })).algoritmes)[0];
      assert(first !== undefined, "no hit for fraude");
      const d = await obj("algoritmes_detail", { lars: String(first.lars) });
      assert(d.lars === first.lars && d.naam === first.naam && d.url === first.url, `identity ${JSON.stringify([d.lars, d.naam])}`);
      assert(typeof d.doel === "string" && !String(d.doel).includes("<p>"), "doel is not plain text");
    },
  },
  {
    name: "detail of an unknown LARS code is an input error",
    async run() {
      await rejects(callTool("algoritmes_detail", { lars: "99999999" }), /no algorithm with LARS code/);
    },
  },
  {
    name: "groepeerOp organisatietype: gemeente is the biggest group; key and label of the regional bodies differ",
    async run() {
      const r = await obj("algoritmes_search", { groepeerOp: "organisatietype" });
      const g = rows(r.groepen);
      assert(Number(r.totaal) > 1500, `totaal ${String(r.totaal)}`);
      assert(g[0]?.waarde === "gemeente" && Number(g[0]?.aantal) > 800, `first group ${JSON.stringify(g[0])}`);
      const vr = g.find((x) => x.waarde === "veiligheidsregio");
      assert(vr !== undefined && vr.label === "Regionaal samenwerkingsorgaan", `veiligheidsregio ${JSON.stringify(vr)}`);
    },
  },
  {
    name: "ministerie: Sociale Zaken en Werkgelegenheid finds the related bodies' algorithms",
    async run() {
      const r = await obj("algoritmes_search", { ministerie: "Sociale Zaken en Werkgelegenheid", top: 3 });
      assert(Number(r.totaal) > 20 && rows(r.algoritmes).length === 3, `totaal ${String(r.totaal)}`);
    },
  },
  {
    name: "Utrecht is the gemeente; organisatietype provincie steers it to the provincie",
    async run() {
      const g = (await obj("algoritmes_search", { organisatie: "Utrecht", top: 1 })).organisatie as Row;
      const p = (await obj("algoritmes_search", { organisatie: "Utrecht", organisatietype: "provincie", top: 1 })).organisatie as Row;
      assert(g.orgId === "gm0344", `gemeente ${JSON.stringify(g)}`);
      assert(p.orgId === "pv26", `provincie ${JSON.stringify(p)}`);
    },
  },
  {
    name: "an org id passes through; a mistyped filter value is resolved (IAMA short form, categorie case)",
    async run() {
      const byId = await obj("algoritmes_search", { organisatie: "gm0344", top: 1 });
      assert(Number(byId.totaal) > 10, `gm0344 totaal ${String(byId.totaal)}`);
      const iama = await obj("algoritmes_search", { impacttoets: "IAMA", categorie: "verkeer", top: 1 });
      assert(Number(iama.totaal) >= 0 && iama.algoritmes !== undefined, "iama + verkeer answered");
      const onlyIama = await obj("algoritmes_search", { impacttoets: "iama", top: 1 });
      assert(Number(onlyIama.totaal) > 20, `iama totaal ${String(onlyIama.totaal)}`);
    },
  },
  {
    name: "a bad filter value is refused before any request, listing the choices",
    async run() {
      await rejects(callTool("algoritmes_search", { categorie: "auto" }), /Verkeer/);
    },
  },
];
