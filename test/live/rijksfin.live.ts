/**
 * Live smoke tests against Rijksfinanciën (www.rijksfinancien.nl/open-data/api, keyless, throttled to 10/s). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live rijksfin [case]`. About 15 requests, a few MB (whole-year fetches only for names).
 */
import { looksLikePerson } from "../../src/sources/rijksfin/privacy.ts";
import { assert, callTool, rejects, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown> = {}): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x), "expected an array");
  return x as Row[];
}

/** The U total of one phase of a result's `totaal`. */
function total(r: Row, fase: string): number {
  return Number((r.totaal as Row)[fase]);
}

export const cases: LiveCase[] = [
  {
    name: "unit: Defensie (X) 2025 OWB U is 10-15 bn euro, stated in x € 1 000",
    async run() {
      const r = await obj("rijksfin_budget", { jaar: 2025, hoofdstuk: "X", fase: "OWB" });
      const t = total(r, "OWB");
      assert(t >= 10_000_000 && t <= 15_000_000, `X 2025 OWB U ${t} (x € 1 000)`);
      assert(String(r.eenheid).includes("1 000"), `eenheid ${String(r.eenheid)}`);
      assert((r.hoofdstuk as Row).code === "X" && (r.hoofdstuk as Row).naam === "Defensie", `hoofdstuk ${JSON.stringify(r.hoofdstuk)}`);
    },
  },
  {
    name: "unit: Gemeentefonds (B) 2024 OWB U is 35-50 bn euro, found by name",
    async run() {
      const r = await obj("rijksfin_budget", { jaar: 2024, hoofdstuk: "Gemeentefonds", fase: "OWB" });
      const t = total(r, "OWB");
      assert(t >= 35_000_000 && t <= 50_000_000, `Gemeentefonds 2024 OWB U ${t}`);
    },
  },
  {
    name: "OWB and JV are both present for 2025, with a verschil",
    async run() {
      const r = await obj("rijksfin_budget", { jaar: 2025, hoofdstuk: "X" });
      const t = r.totaal as Row;
      assert(typeof t.OWB === "number" && typeof t.JV === "number", `totaal ${JSON.stringify(t)}`);
      assert(t.verschil === Number(t.JV) - Number(t.OWB), `verschil ${String(t.verschil)}`);
      const first = rows(r.rijen)[0] as Row;
      assert(first.OWB !== undefined && first.JV !== undefined && first.verschil !== undefined && typeof first.code === "string", `row ${JSON.stringify(first)}`);
    },
  },
  {
    name: "hoofdstuk overview: all hoofdstukken with codes, no grand total",
    async run() {
      const r = await obj("rijksfin_budget", { jaar: 2025, fase: "OWB" });
      const h = rows(r.rijen);
      assert(h.length >= 25, `${h.length} hoofdstukken`);
      const codes = h.map((x) => String(x.code));
      assert(["VII", "X", "A", "B"].every((c) => codes.includes(c)), `codes ${codes.join(",")}`);
      assert(r.totaal === undefined, "a grand total over hoofdstukken");
    },
  },
  {
    name: "a year without data is an input error",
    async run() {
      await rejects(callTool("rijksfin_budget", { jaar: 2060, hoofdstuk: "X" }), /no budget for 2060/);
      await rejects(callTool("rijksfin_instruments", { jaar: 2010 }), /no instrument data for 2010/);
    },
  },
  {
    name: "instruments: ontvangers 2024 lists organisations, biggest first, whole euros",
    async run() {
      const r = await obj("rijksfin_instruments", { jaar: 2024, top: 10 });
      const a = rows(r.rijen);
      assert(a.length > 0 && Number(r.aantal) > 10_000, `aantal ${String(r.aantal)}`);
      assert(Number((a[0] as Row).bedrag) >= Number((a[a.length - 1] as Row).bedrag), "not biggest first");
      assert(String(r.eenheid).includes("hele euro"), `eenheid ${String(r.eenheid)}`);
    },
  },
  {
    name: "instruments: drill-down for Universiteit Utrecht 2024 gives its regelingen",
    async run() {
      const r = await obj("rijksfin_instruments", { jaar: 2024, ontvanger: "Universiteit Utrecht" });
      assert(r.lijst === "regelingen", `lijst ${String(r.lijst)}`);
      const t = Number(r.totaal);
      assert(t > 500_000_000 && t < 2_000_000_000, `totaal ${t}`);
      assert(rows(r.rijen).some((x) => /onderwijsdeel wo/i.test(String(x.naam))), "no Onderwijsdeel wo");
    },
  },
  {
    name: "privacy: a surname search shows organisations only, without an amount for what is hidden",
    async run() {
      const r = await obj("rijksfin_instruments", { jaar: 2024, zoek: "jansen" });
      const shown = rows(r.rijen).map((x) => String(x.naam));
      assert(shown.every((n) => !looksLikePerson(n)), "a person-like name is listed");
      const hidden = r.nietGetoond as Row | undefined;
      if (hidden) assert(hidden.bedrag === undefined && r.totaal === undefined && r.aantal === undefined, `amounts next to hidden names: ${JSON.stringify(hidden)}`);
    },
  },
  {
    name: "privacy: a person's name is refused as ontvanger and as zoek",
    async run() {
      await rejects(callTool("rijksfin_instruments", { jaar: 2024, ontvanger: "J.P.M. Voorbeeld" }), /persoonsnaam/);
      await rejects(callTool("rijksfin_instruments", { jaar: 2024, zoek: "Jan Voorbeeld" }), /persoonsnaam/);
    },
  },
];
