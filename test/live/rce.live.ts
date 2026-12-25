/**
 * Live smoke tests against the SPARQL endpoint of the Rijksdienst voor het Cultureel Erfgoed (keyless) and PDOK. Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live rce [case]`. About 37 register requests at 4/s.
 */
import { assert, callTool, rejects, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Row = {}): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), `expected an array, got ${JSON.stringify(x)}`);
  return x as Row[];
}

export const cases: LiveCase[] = [
  {
    name: "monument: by number and by address; a status without protection",
    async run() {
      const r = await obj("rce_monument", { nummer: "518422" });
      const [m] = rows(r.monumenten);
      assert(r.rijksmonument === true && m?.naam === "Industria" && m.gemeente === "Amsterdam" && m.omschrijving, JSON.stringify(r).slice(0, 300));
      const dam = await obj("rce_monument", { adres: "Dam 9 Amsterdam" });
      const numbers = rows(dam.monumenten).map((x) => x.nummer);
      assert(dam.rijksmonument === true && numbers.includes("518312"), `Dam 9: ${JSON.stringify(numbers)}`);
      // 18883 is on four subjects, only one of them the monument
      const shared = await obj("rce_monument", { nummer: "18883" });
      assert(shared.rijksmonument === true, `18883: ${JSON.stringify(shared.melding)}`);
      const geen = await obj("rce_monument", { nummer: "531006" });
      assert(geen.rijksmonument === false && /NOT protected/.test(String(geen.melding)), JSON.stringify(geen.melding));
    },
  },
  {
    name: "count: the provinces add up to the total, gemeente Enschede",
    async run() {
      const r = await obj("rce_count");
      const sum = rows(r.rows).reduce((n, x) => n + Number(x.aantal), 0);
      assert(Number(r.totaal) > 60_000 && sum + Number(r.zonderProvincie ?? 0) === r.totaal && Number(r.zonderGemeente) > 0, `${sum} of ${String(r.totaal)}`);
      const e = await obj("rce_count", { gemeente: "Enschede", per: "functie", top: 3 });
      assert(Number(e.totaal) > 100 && Number(e.totaal) < 250, `Enschede ${String(e.totaal)}`);
      await rejects(callTool("rce_count", { gemeente: "Bergen" }), /Bergen \(L\); Bergen \(NH\)/);
    },
  },
  {
    name: "search: molens in Zuid-Holland, words, construction years",
    async run() {
      const r = await obj("rce_search", { functie: "molens", provincie: "Zuid-Holland", limit: 5 });
      assert(Number(r.totaal) > 150 && rows(r.rows).length === 5 && rows(r.rows).every((x) => x.adres || x.naam), JSON.stringify(r).slice(0, 300));
      const t = await obj("rce_search", { tekst: "watertoren", bouwjaarVan: 1880, bouwjaarTot: 1930, limit: 2 });
      assert(Number(t.totaal) > 10, `watertorens ${String(t.totaal)}`);
    },
  },
  {
    name: "search: near an address, and by architect",
    async run() {
      const r = await obj("rce_search", { bij: "Domplein 1 Utrecht", straalM: 200, limit: 5 });
      const d = rows(r.rows).map((x) => Number(x.afstandM));
      assert(Number(r.totaal) > 50 && d.length === 5 && d.every((x, i) => x <= 200 && x >= (d[i - 1] ?? 0)), JSON.stringify(d));
      const c = await obj("rce_search", { architect: "Cuypers", limit: 2 });
      assert(Number(c.totaal) > 40 && rows(c.architecten).every((a) => /cuypers/i.test(String(a.naam))), JSON.stringify(c.architecten));
    },
  },
  {
    name: "monument: a protected building without a BAG address is no flat no; a complex number",
    async run() {
      const r = await obj("rce_monument", { adres: "Prinsengracht 263 Amsterdam" });
      assert(r.rijksmonument === null && rows(r.kandidaten).some((k) => k.nummer === "4296"), JSON.stringify(r).slice(0, 400));
      const c = await obj("rce_monument", { nummer: "530907" });
      const complex = c.complex as Row;
      assert(c.rijksmonument === null && rows(complex.onderdelen).length >= 3 && String(complex.pagina).endsWith("/complexen/530907"), JSON.stringify(c).slice(0, 400));
    },
  },
  {
    name: "search: an architect of one or several words",
    async run() {
      for (const architect of ["P.J.H. Cuypers", "PJH Cuypers", "Gerrit Rietveld", "Rietveld"]) {
        const r = await obj("rce_search", { architect, limit: 1 });
        assert(Number(r.totaal) > 5, `${architect}: ${String(r.totaal)}`);
      }
    },
  },
  {
    name: "count: each function once, with an architect and with words; a woonplaats in two gemeenten",
    async run() {
      for (const input of [{ architect: "Berlage" }, { tekst: "kerk toren brug huis", bouwjaarVan: 1500 }]) {
        const r = await obj("rce_count", { per: "functie", top: 400, ...input });
        const names = rows(r.rows).map((x) => String(x.naam));
        assert(Number(r.totaal) > 5 && names.length > 5 && new Set(names).size === names.length, `${String(r.totaal)}: ${names.join("; ")}`);
      }
      // the same figures counted here, from the list of these monuments
      const [counts, list] = [await obj("rce_count", { per: "functie", top: 400, architect: "Berlage" }), await obj("rce_search", { architect: "Berlage", limit: 50 })];
      const own: Record<string, number> = {};
      for (const m of rows(list.rows)) for (const f of m.functie ? String(m.functie).split("; ") : []) own[f] = (own[f] ?? 0) + 1;
      const wrong = rows(counts.rows).filter((x) => own[String(x.naam)] !== x.aantal);
      assert(list.totaal === rows(list.rows).length && counts.totaal === list.totaal && !wrong.length && rows(counts.rows).length === Object.keys(own).length, `${JSON.stringify(wrong)} against ${JSON.stringify(own)}`);
      // all of the register per function: selecting the monuments once for the three figures broke here
      const all = await obj("rce_count", { per: "functie", top: 400 });
      assert(Number(all.totaal) > 60_000 && Number(all.groepen) > 500, `${String(all.totaal)} in ${String(all.groepen)}`);
      const laren = await obj("rce_count", { woonplaats: "Laren" });
      assert(/Laren \d+, Lochem \d+/.test(JSON.stringify(laren.notities)), JSON.stringify(laren.notities));
    },
  },
];
