/**
 * Live smoke tests against openbesluitvorming.nl. Network, 60 requests a minute for everyone.
 * `CACHE_DIR=$(mktemp -d) bun run test:live raad [case]`. Seven requests in total: sources, status and dcat (one `raad_sources`
 * call), a search, a transcript search in one council, then the motion and its meeting.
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
  {
    name: "search: what was said in one council",
    async run() {
      const out = await obj("raad_search", { zoek: "rondweg", soort: "opname", organisatie: "Putten", limit: 5 });
      const rows = out.resultaten as Row[];
      assert(rows.length > 0, "no transcript hits");
      assert(rows.every((r) => String(r.id).startsWith("meeting:")), `ids ${rows.map((r) => String(r.id)).join()}`);
    },
  },
  {
    name: "document: a motion with its votes per fractie, then its meeting",
    async run() {
      const id = "motion:ibabs:gemeente:houten:46eea4d8-6d60-4d2a-ba78-719df44322fa";
      const motion = await obj("raad_document", { id, max: 500 });
      const motie = motion.motie as Row;
      assert(motie.uitkomst === "aangenomen", `uitkomst ${String(motie.uitkomst)}`);
      assert(Number(motie.voor) > 0, `voor ${String(motie.voor)}`);
      assert((motie.perFractie as Row[]).length > 3, "no perFractie");
      assert(typeof motion.vergadering === "string", "no meeting id");
      const meeting = await obj("raad_document", { id: String(motion.vergadering) });
      assert(meeting.soort === "vergadering", `soort ${String(meeting.soort)}`);
      assert((meeting.agenda as Row[]).length > 5, "no agenda");
      assert((meeting.moties as Row[]).some((m) => m.id === id), "motion not in its meeting");
    },
  },
];
