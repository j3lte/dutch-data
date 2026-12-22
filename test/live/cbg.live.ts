/**
 * Live smoke tests against the register file of the Geneesmiddeleninformatiebank (keyless). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live cbg [case]`. One download of ~16 MB for the whole file.
 */
import { assert, callTool, rejects, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function search(input: Row): Promise<Row> {
  return (await callTool("cbg_search", input)) as Row;
}

async function medicine(middel: string): Promise<Row> {
  return (await callTool("cbg_medicine", { middel })) as Row;
}

const rows = (x: unknown) => x as Row[];
const brief = (r: Row) => JSON.stringify(r).slice(0, 400);

export const cases: LiveCase[] = [
  {
    name: "the whole register, with its date",
    async run() {
      const r = await search({ max: 1 });
      assert(Number(r.totaal) > 15_000 && /^\d{4}-\d\d-\d\d$/.test(String((r.bron as Row).bestandVan)), brief(r));
    },
  },
  {
    name: "paracetamol, ibuprofen without prescription, vaccines, a name with a strength",
    async run() {
      const p = await search({ tekst: "paracetamol", max: 3 });
      assert(Number(p.totaal) > 200 && rows(p.rows).length === 3 && p.meer, brief(p));
      const i = await search({ stof: ["ibuprofen"], aflevering: "zonder_recept", per: "houder" });
      assert(Number(i.totaal) > 20 && rows(i.rows).every((x) => !String(x.aflevering).includes("recept")), brief(i));
      const v = await search({ atc: "vaccins" });
      assert(Number(v.totaal) > 50, brief(v));
      const o = await search({ tekst: "Ozempic 1 mg" });
      assert(o.totaal === 1 && String(rows(o.rows)[0]?.naam).includes("Ozempic 1 mg"), brief(o));
    },
  },
  {
    name: "without lactose: unfilled lists are counted apart; a misspelt excipient is refused",
    async run() {
      const all = await search({ stof: ["paracetamol"], max: 1 });
      const r = await search({ stof: ["paracetamol"], zonder: ["lactose"], max: 1 });
      const z = r.zonder as Row;
      const unclear = z.onduidelijk as Row;
      assert(Number(r.totaal) + Number(z.bevatHet) + Number(unclear.aantal) + Number(z.hulpstoffenNietIngevuld) === all.totaal && Number(z.bevatHet) > 0, brief(r));
      const g = await search({ stof: ["paracetamol"], zonder: ["gluten"], toonOnduidelijk: true, max: 3 });
      assert(Number(g.totaal) > 0 && rows(g.rows).every((x) => (x.onduidelijkDoor as string[]).length > 0), brief(g));
      assert((r.onvolledig ?? null) === null, `unreadable lines: ${String(r.onvolledig)}`);
      await rejects(search({ zonder: ["lactsoe"] }), /cannot answer for "lactsoe"/);
    },
  },
  {
    name: "what is the allergen is never not listed; a strength per ml is not the amount",
    async run() {
      const p = await search({ tekst: "palforzia", zonder: ["pinda"] });
      const z = p.zonder as Row;
      assert(p.totaal === 0 && z.nietVermeld === 0 && Number(z.bevatHet) >= 1, brief(p));
      const a = await medicine("Abilify 1 mg");
      assert(a.gevonden === false && rows(a.kandidaten).some((c) => String(c.sterkte).includes("/")), brief(a));
    },
  },
  {
    name: "by number: national, parallel import, EU with its strengths, not found",
    async run() {
      const r = await medicine("EU/1/17/1251/002");
      assert(Number(r.totaal) >= 4, brief(r));
      const d = await medicine("RVG 01364");
      const [m] = rows(d.registraties);
      assert(d.totaal === 1 && String(m?.naam).includes("Lanoxin") && (m?.parallelImports as Row | undefined), brief(d));
      assert(String(m?.bijsluiter).startsWith("https://www.geneesmiddeleninformatiebank.nl/bijsluiters/"), brief(d));
      const x = await medicine("RVG 999999");
      assert(x.gevonden === false, brief(x));
    },
  },
  {
    name: "a short name lists its registrations",
    async run() {
      const r = await medicine("Lanoxin");
      assert(r.gevonden === true && Number(r.totaal) >= 4 && /registrations with this name/.test(String(r.melding)), brief(r));
    },
  },
  {
    name: "a misspelt name is no hit",
    async run() {
      const r = await medicine("Ozempik");
      assert(r.gevonden === false && (r.bedoelde as string[]).includes("ozempic"), brief(r));
    },
  },
];
