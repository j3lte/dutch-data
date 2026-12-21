/**
 * Live smoke tests against TenderNed (www.tenderned.nl/papi/tenderned-rs-tns/v2, undocumented, throttled to 5/s). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live tenderned [case]`. About 30 requests; ids are found at run time.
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
    name: "search: newest first, a large total, uniform rows",
    async run() {
      const r = await obj("tenderned_search", { limit: 5 });
      const a = rows(r.aanbestedingen);
      assert(Number(r.totaal) > 100_000, `totaal ${String(r.totaal)}`);
      assert(a.length === 5, `rows ${a.length}`);
      assert(a.every((x) => /^\d+$/.test(String(x.publicatieId)) && String(x.url).startsWith("https://www.tenderned.nl/")), "row shape");
      assert(String(a[0]?.publicatieDatum) >= String(a[4]?.publicatieDatum), "not newest first");
    },
  },
  {
    name: "buyer name resolves to Gemeente Utrecht and filters",
    async run() {
      const r = await obj("tenderned_search", { opdrachtgever: ["Utrecht"], van: "2024", limit: 3 });
      const b = rows(r.opdrachtgevers);
      assert(b.length === 1 && b[0]?.naam === "Gemeente Utrecht", `buyers ${JSON.stringify(b)}`);
      assert(Number(r.totaal) > 10 && rows(r.aanbestedingen).every((x) => x.opdrachtgever === "Gemeente Utrecht"), "rows are not Utrecht's");
    },
  },
  {
    name: "cpv includes descendants: the parent counts at least the child",
    async run() {
      const parent = await obj("tenderned_count", { cpv: ["72000000"] });
      const child = await obj("tenderned_count", { cpv: ["72200000"] });
      assert(Number(parent.totaal) >= Number(child.totaal) && Number(child.totaal) > 0, `${String(parent.totaal)} vs ${String(child.totaal)}`);
    },
  },
  {
    name: "tender: first open tender in full, with documents",
    async run() {
      const s = await obj("tenderned_search", { open: true, publicatieType: ["AAO"], limit: 1 });
      const first = rows(s.aanbestedingen)[0];
      assert(first !== undefined, "no open tender");
      const t = await obj("tenderned_tender", { publicatieId: String(first.publicatieId) });
      assert(t.publicatieId === first.publicatieId && Array.isArray(t.documenten) && Array.isArray(t.cpv), "tender shape");
      assert(t.fout === undefined, `fout ${JSON.stringify(t.fout)}`);
    },
  },
  {
    name: "tender text has no e-mail address",
    async run() {
      const s = await obj("tenderned_search", { publicatieType: ["AGO"], van: "2026", limit: 1 });
      const t = await obj("tenderned_tender", { publicatieId: String(rows(s.aanbestedingen)[0]?.publicatieId), tekst: true, chars: 20_000 });
      assert(typeof t.tekst === "string" && !/\S+@\S+/.test(t.tekst), "text missing or has an address");
    },
  },
  {
    name: "count by publicatieType is close to the total",
    async run() {
      const r = await obj("tenderned_count", { groupBy: "publicatieType", van: "2025", tot: "2025" });
      const sum = rows(r.groepen).reduce((n, g) => n + Number(g.aantal), 0);
      assert(sum > 1000 && Math.abs(sum - Number(r.totaal)) <= Number(r.totaal) * 0.05, `sum ${sum} vs ${String(r.totaal)}`);
    },
  },
  {
    name: "count per year",
    async run() {
      const r = await obj("tenderned_count", { groupBy: "jaar", van: "2023", tot: "2025", publicatieType: ["AAO"] });
      assert(rows(r.groepen).length === 3 && Number(r.totaal) > 3000, `groups ${rows(r.groepen).length}, totaal ${String(r.totaal)}`);
    },
  },
  {
    // COVERAGE_FROM (src/sources/tenderned/search.ts) is 2021-07-01 because the counts jump there (2021-06 1 363, 2021-07 2 180,
    // against 287 in 2020-07). If TenderNed keeps a rolling window, the jump moves and this case notices.
    name: "coverage: 2021-07 has far more publications than 2020-07",
    async run() {
      const after = await obj("tenderned_count", { van: "2021-07", tot: "2021-07" });
      const before = await obj("tenderned_count", { van: "2020-07", tot: "2020-07" });
      assert(Number(after.totaal) > 4 * Number(before.totaal) && Number(after.totaal) > 1000, `2021-07 ${String(after.totaal)} vs 2020-07 ${String(before.totaal)}`);
      assert(JSON.stringify(before.notes).includes("2021-07-01"), "no coverage note for 2020");
    },
  },
  {
    name: "buyers: Den Haag",
    async run() {
      const r = await obj("tenderned_buyers", { naam: "Den Haag" });
      assert(rows(r.opdrachtgevers).some((b) => b.naam === "Gemeente Den Haag" && /^[0-9a-f]{32}$/.test(String(b.id))), "no Gemeente Den Haag");
    },
  },
  {
    name: "errors: unknown id and invalid code are input errors",
    async run() {
      await rejects(callTool("tenderned_tender", { publicatieId: "999999999" }), /No TenderNed publication/);
      await rejects(callTool("tenderned_search", { procedure: ["NOPE"] }), /procedure/i);
    },
  },
];
