/**
 * Live smoke tests against open.overheid.nl (keyless, undocumented JSON API). Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live woo [case]`. About 12 requests; ids are found at run time.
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

/** The newest hit of a search whose text must be readable. */
async function firstId(input: Record<string, unknown>): Promise<string> {
  const hit = rows((await obj("woo_search", { ...input, limit: 1 })).documenten)[0];
  assert(hit !== undefined, `no hit for ${JSON.stringify(input)}`);
  return String(hit.id);
}

async function readable(id: string): Promise<void> {
  const d = await obj("woo_document", { id, max: 1000 });
  assert(d.id === id && typeof d.titel === "string" && String(d.link).endsWith(id), `metadata ${JSON.stringify([d.id, d.titel])}`);
  assert(typeof d.tekst === "string" && d.tekst.trim().length > 50 && !/<html/i.test(d.tekst), `no text: ${JSON.stringify(d.notes)}`);
}

export const cases: LiveCase[] = [
  {
    name: "search: a name resolves, rows carry id and link, newest first without zoek",
    async run() {
      const r = await obj("woo_search", { organisatie: "Utrecht", limit: 5 });
      assert(JSON.stringify(r.gefilterd) === JSON.stringify({ organisatie: ["gemeente Utrecht"] }), `gefilterd ${JSON.stringify(r.gefilterd)}`);
      const d = rows(r.documenten);
      assert(Number(r.totaal) > 100 && d.length === 5 && r.volgende === 5, `totaal ${String(r.totaal)}, rows ${d.length}`);
      assert(d.every((x) => x.publisher === "gemeente Utrecht" && !/_\d+$/.test(String(x.id)) && String(x.link).endsWith(String(x.id))), "row shape");
      assert(String(d[0]?.datum) >= String(d[4]?.datum), "not newest first");
    },
  },
  {
    name: "a publisher with a comma in its name finds its documents",
    async run() {
      const r = await obj("woo_search", { organisatie: "VWS", limit: 1 });
      assert(Number(r.totaal) > 10_000, `totaal ${String(r.totaal)}`);
    },
  },
  {
    name: "groepeerOp categorie: the Woo decisions are counted, dates narrow",
    async run() {
      const all = await obj("woo_search", { groepeerOp: "categorie" });
      const year = await obj("woo_search", { groepeerOp: "categorie", van: "2026-01-01", tot: "2026-01-31" });
      const woo = rows(all.groepen).find((g) => g.naam === "Woo-verzoeken en -besluiten");
      assert(Number(woo?.aantal) > 10_000, `Woo count ${String(woo?.aantal)}`);
      assert(Number(year.totaal) > 0 && Number(year.totaal) < Number(all.totaal), `totaal ${String(year.totaal)} of ${String(all.totaal)}`);
    },
  },
  {
    name: "document text: a Woo decision through the download route",
    async run() {
      await readable(await firstId({ categorie: "Woo-besluiten", soort: "beslissing op Wob-/Woo-verzoek", zoek: "besluit openbaarmaking", organisatie: "BZK" }));
    },
  },
  {
    name: "document text: an officielebekendmakingen record through its file url, not the HTML page",
    async run() {
      const id = await firstId({ organisatie: "gemeente Utrecht", soort: "Gemeenteblad" });
      assert(id.startsWith("oep-"), `not an oep id: ${id}`);
      await readable(id);
    },
  },
  {
    // the search index holds this day as 24-08-2023 (client.ts); upstream alone answers 0 for it
    name: "a one-day search before July 2024 finds that day's document",
    async run() {
      const r = await obj("woo_search", { zoek: "wolf", van: "2023-08-25", tot: "2023-08-25" });
      assert(rows(r.documenten).some((d) => d.id === "79a13671-bbb3-4492-aa92-072ff220f1e3"), `totaal ${String(r.totaal)}`);
    },
  },
  {
    name: "an unknown id is an input error",
    async run() {
      await rejects(callTool("woo_document", { id: "00000000-0000-0000-0000-000000000000" }), /no document/);
    },
  },
  {
    name: "an unknown publisher is refused with names, never 0 results",
    async run() {
      await rejects(callTool("woo_search", { organisatie: "gemeente Utrechd" }), /matches no value/);
    },
  },
];
