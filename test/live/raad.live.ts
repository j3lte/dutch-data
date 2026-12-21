/**
 * Live smoke tests against openbesluitvorming.nl. Network, 60 requests a minute for everyone.
 * `CACHE_DIR=$(mktemp -d) bun run test:live raad [case]`. Four requests in total: sources, status and dcat (one `raad_sources`
 * call), then one search.
 */
import { callTool } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown>): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

export const cases: LiveCase[] = [
  {
    name: "sources: councils with state and period",
    async run() {
      const out = await obj("raad_sources", { organisatie: "Utrecht" });
      const rows = out.bronnen as Row[];
      assert(rows.some((r) => r.key === "utrecht"), "no utrecht key");
      assert(rows.some((r) => r.key === "provincie-utrecht"), "no provincie-utrecht key");
      const utrecht = rows.find((r) => r.key === "utrecht") as Row;
      assert(utrecht.cbsCode === "GM0344", `cbsCode ${String(utrecht.cbsCode)}`);
      assert(typeof utrecht.status === "string", "no status");
      assert(Number(utrecht.documenten) > 1000, `documenten ${String(utrecht.documenten)}`);
      assert(out.fout === undefined, `dcat failed: ${String(out.fout)}`);
      assert(/^\d{4}-\d{2}-\d{2}$/.test(String(utrecht.vanaf)), `vanaf ${String(utrecht.vanaf)}`);
    },
  },
  {
    name: "search: a council by name, rows with a pdf link",
    async run() {
      const out = await obj("raad_search", { zoek: "warmtenet", organisatie: "Utrecht", limit: 5 });
      const rows = out.resultaten as Row[];
      assert(rows.length === 5, `got ${rows.length} rows`);
      assert(Number(out.totaal) > 10, `totaal ${String(out.totaal)}`);
      assert((out.organisatie as Row).key === "utrecht", "council not resolved");
      const doc = rows.find((r) => r.soort === "document");
      assert(doc !== undefined, "no document hit");
      assert(String(doc.pdf).startsWith("https://openbesluitvorming.nl/api/entities/document%3A"), `pdf ${String(doc.pdf)}`);
      assert(/^\d{4}-\d{2}-\d{2}$/.test(String(doc.datum)), `datum ${String(doc.datum)}`);
    },
  },
];
