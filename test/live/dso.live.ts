/**
 * Live smoke tests against the two DSO APIs (Presenteren v8 and Ruimtelijke plannen v4) and PDOK. Network. They need
 * DSO_API_KEY and DSO_PLANNEN_API_KEY. `CACHE_DIR=$(mktemp -d) bun run test:live dso [case]`. Every request is checked
 * to be a read: a GET, or a POST to a `_zoek` search. Public buildings only; nothing that changes by the day is asserted.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UpstreamError } from "../../src/core/errors.ts";
import { ownTools } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

const STADSPLATEAU = "Stadsplateau 1, Utrecht";
const UTRECHT_PLAN = "/akn/nl/act/gm0344/2020/omgevingsplan";
const KANTOOR = "NL.IMRO.0344.BPSTADSKANTOVTERM-0601";
const PDF_PLANS = ["NL.IMRO.03440000VIGBPH11-", "NL.IMRO.09950000BPPP17-"];
const DSO_HOST = /(^|\.)omgevingswet\.overheid\.nl$/;
const BOTH = { all: ["DSO_API_KEY", "DSO_PLANNEN_API_KEY"] } as const;

/** A `fetch` that keeps every request to a DSO host as "METHOD path". */
function watching(seen: string[]): typeof globalThis.fetch {
  const real = globalThis.fetch;
  const fake = (input: Parameters<typeof real>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (DSO_HOST.test(url.hostname)) seen.push(`${init?.method ?? (input instanceof Request ? input.method : "GET")} ${url.pathname}`);
    return real(input, init);
  };
  return fake as typeof globalThis.fetch;
}

async function obj(name: string, input: Row): Promise<Row> {
  const seen: string[] = [];
  const tools = ownTools(process.env, watching(seen));
  try {
    return (await tools.call(name, input)) as Row;
  } finally {
    await tools.close();
    const writes = seen.filter((r) => !(r.startsWith("GET ") || (r.startsWith("POST ") && r.endsWith("/_zoek"))));
    assert(writes.length === 0, `a request that is no read: ${writes.join(", ")}`);
  }
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x) && x.length > 0, `expected rows, got ${JSON.stringify(x)}`);
  return x as Row[];
}

const show = (x: unknown) => JSON.stringify(x).slice(0, 400);
const notes = (r: Row) => (Array.isArray(r.let_op) ? r.let_op.join(" ") : "");
const place = (r: Row) => r.plaats as { naam: string; rd: string; perceel?: string };

/** The key of a case is made up here, never a real one; one request, on a cache of its own. */
async function refused(variable: "DSO_API_KEY" | "DSO_PLANNEN_API_KEY", document: string): Promise<void> {
  const cache = mkdtempSync(join(tmpdir(), "dd-live-dso-"));
  const seen: string[] = [];
  const env = { ...process.env, [`DUTCH_DATA_${variable}`]: randomUUID(), CACHE_DIR: cache, DUTCH_DATA_CACHE_DIR: cache };
  const tools = ownTools(env, watching(seen));
  try {
    await tools.call("dso_text", { document });
  } catch (e) {
    assert(e instanceof UpstreamError && e.reason === "refused" && e.message.includes(`refused the key in ${variable}`), `wrong error: ${(e as Error).message}`);
    assert(seen.length === 1 && seen[0]?.startsWith("GET "), `expected one GET, got ${show(seen)}`);
    return;
  } finally {
    await tools.close();
    rmSync(cache, { recursive: true, force: true });
  }
  throw new Error("a made-up key was accepted");
}

export const cases: LiveCase[] = [
  {
    name: "documents: an address with its parcel, then its coordinate",
    needsKey: BOTH,
    async run() {
      const r = await obj("dso_documents", { locatie: STADSPLATEAU });
      assert(/\(\d+ m2\)/.test(place(r).perceel ?? ""), `no parcel: ${show(r.plaats)}`);
      assert(rows(r.regels).some((d) => d.id === UTRECHT_PLAN), show(r.regels));
      assert(rows(r.oude_plannen).some((p) => p.id === KANTOOR), show(r.oude_plannen));
      const xy = await obj("dso_documents", { locatie: place(r).rd });
      assert(rows(xy.regels).some((d) => d.id === UTRECHT_PLAN), show(xy));
    },
  },
  {
    name: "documents: drafts at an address and for a gemeente",
    needsKey: "DSO_API_KEY",
    async run() {
      for (const locatie of [STADSPLATEAU, "gemeente Utrecht"]) {
        const r = await obj("dso_documents", { locatie, soort: "ontwerp" });
        assert(/Searched: drafts/.test(notes(r)), `${locatie}: ${show(r.let_op)}`);
      }
    },
  },
  {
    name: "rules: the omgevingsplan at an address and a coordinate",
    needsKey: "DSO_API_KEY",
    async run() {
      const r = await obj("dso_rules", { locatie: STADSPLATEAU });
      assert((r.document as Row).id === UTRECHT_PLAN && (r.hier_specifiek ?? r.hele_gebied), show(r));
      const xy = await obj("dso_rules", { locatie: place(r).rd, max: 5 });
      assert((xy.document as Row).id === UTRECHT_PLAN, show(xy));
    },
  },
  {
    name: "zoning: bestemming and height at an address and a coordinate",
    needsKey: "DSO_PLANNEN_API_KEY",
    async run() {
      const r = await obj("dso_zoning", { locatie: STADSPLATEAU, plan: KANTOOR });
      const [plan] = rows(r.plannen);
      assert(rows(plan?.bestemming).some((b) => b.naam === "Kantoor"), show(plan));
      assert(rows(plan?.maten).some((m) => /bouwhoogte/.test(String(m.naam)) && String(m.waarde) === "90"), show(plan?.maten));
      const xy = await obj("dso_zoning", { locatie: place(r).rd });
      assert(rows(xy.plannen).length > 0, show(xy));
    },
  },
  {
    name: "text: a search in the omgevingsplan, and one of its articles",
    needsKey: "DSO_API_KEY",
    async run() {
      const contents = await obj("dso_text", { document: UTRECHT_PLAN });
      assert(rows(contents.inhoud).length > 0, show(contents));
      const found = await obj("dso_text", { document: UTRECHT_PLAN, zoek: "geluid" });
      const article = rows(found.treffers).map((t) => String(t.onderdeel)).find((o) => o.startsWith("artikel "));
      assert(article, show(found.treffers));
      const r = await obj("dso_text", { document: UTRECHT_PLAN, onderdeel: article });
      assert(String(r.tekst ?? "").length > 0 || r.meerdere, show(r));
    },
  },
  {
    name: "text: an article of an old plan, and plans that are only a PDF",
    needsKey: "DSO_PLANNEN_API_KEY",
    async run() {
      const r = await obj("dso_text", { document: KANTOOR, onderdeel: "artikel 3" });
      assert(/kantoor/i.test(String(r.tekst)), show(r));
      for (const document of PDF_PLANS) {
        const pdf = await obj("dso_text", { document });
        assert(/only a PDF/.test(notes(pdf)) && pdf.link, show(pdf));
      }
    },
  },
  {
    name: "a made-up key is refused by Presenteren",
    needsKey: "DSO_API_KEY",
    run: () => refused("DSO_API_KEY", UTRECHT_PLAN),
  },
  {
    name: "a made-up key is refused by Ruimtelijke plannen",
    needsKey: "DSO_PLANNEN_API_KEY",
    run: () => refused("DSO_PLANNEN_API_KEY", KANTOOR),
  },
];
