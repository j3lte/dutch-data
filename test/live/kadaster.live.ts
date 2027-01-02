/**
 * Live smoke tests of the BAG history (Kadaster) with PDOK. Network, about 23 requests to the BAG a run. They need
 * KADASTER_BAG_API_KEY. `CACHE_DIR=$(mktemp -d) bun run test:live kadaster [case]`. Every request to the BAG is checked
 * to be a GET and is paced at two a second. Public buildings and rows of the register that are long closed only.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UpstreamError } from "../../src/core/errors.ts";
import { ownTools } from "../support/call-tool.ts";
import { assert, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

const KEY = "KADASTER_BAG_API_KEY";
const BAG_HOST = "api.bag.kadaster.nl";
const GAP_MS = 500;

let free = 0;

/** A `fetch` that keeps the method of every request to the BAG, and lets one start per `GAP_MS`. */
function paced(seen: string[]): typeof globalThis.fetch {
  const real = globalThis.fetch;
  const fake = async (input: Parameters<typeof real>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === BAG_HOST) {
      seen.push(init?.method ?? (input instanceof Request ? input.method : "GET"));
      const wait = Math.max(0, free - Date.now());
      free = Date.now() + wait + GAP_MS;
      await Bun.sleep(wait);
    }
    return real(input, init);
  };
  return fake as typeof globalThis.fetch;
}

async function history(input: Row): Promise<Row> {
  const seen: string[] = [];
  const tools = ownTools(process.env, paced(seen));
  try {
    return (await tools.call("kadaster_history", input)) as Row;
  } finally {
    await tools.close();
    assert(seen.every((m) => m === "GET"), `a request that is no read: ${seen.join(", ")}`);
  }
}

function rows(x: unknown): Row[] {
  assert(Array.isArray(x) && x.length > 0, `expected rows, got ${JSON.stringify(x)}`);
  return x as Row[];
}

const show = (x: unknown) => JSON.stringify(x)?.slice(0, 600);

function has(list: unknown, expected: Row): void {
  const found = rows(list).some((row) => Object.entries(expected).every(([k, v]) => row[k] === v));
  assert(found, `no row ${show(expected)} in ${show(list)}`);
}

/** The key is made up here, never a real one; one request, on a cache of its own. */
async function refused(): Promise<void> {
  const cache = mkdtempSync(join(tmpdir(), "dd-live-kadaster-"));
  const seen: string[] = [];
  const env = { ...process.env, [`DUTCH_DATA_${KEY}`]: randomUUID(), CACHE_DIR: cache, DUTCH_DATA_CACHE_DIR: cache };
  const tools = ownTools(env, paced(seen));
  try {
    await tools.call("kadaster_history", { adres: "0344010000144874" });
  } catch (e) {
    assert(e instanceof UpstreamError && e.reason === "refused" && e.message.includes(KEY), `wrong error: ${(e as Error).message}`);
    assert(seen.length === 1 && seen[0] === "GET", `expected one GET, got ${show(seen)}`);
    return;
  } finally {
    await tools.close();
    rmSync(cache, { recursive: true, force: true });
  }
  throw new Error("a made-up key was accepted");
}

export const cases: LiveCase[] = [
  {
    name: "history of an object: industry and offices that became a home",
    needsKey: KEY,
    async run() {
      const r = await history({ adres: "0344010000144874" });
      has(r.tijdlijn, { vanaf: "2010-06-10", tot: "2019-10-15", oppervlakteM2: 200 });
      has(r.tijdlijn, { vanaf: "2019-10-15", tot: "2020-01-10", oppervlakteM2: 93, gebruiksdoelen: "kantoorfunctie" });
      has(r.tijdlijn, { vanaf: "2020-01-10", oppervlakteM2: 152, gebruiksdoelen: "woonfunctie" });
    },
  },
  {
    name: "state on a date: Dam 1 with its placeholder area",
    needsKey: KEY,
    async run() {
      const r = await history({ adres: "Dam 1, Amsterdam", datum: "2012-07-01" });
      const then = (r.opDatum as Row).object as Row | null;
      assert(then?.oppervlakteM2 === 1 && then.gebruiksdoelen === "winkelfunctie", show(r.opDatum));
    },
  },
  {
    name: "split: one home that became five",
    needsKey: KEY,
    async run() {
      const r = await history({ adres: "0344010000063882" });
      const entry = rows(r.wijzigingen).find((w) => w.datum === "2020-07-10");
      assert(entry?.soort === "splitsing", show(r.wijzigingen));
      has(entry.objecten, { identificatie: "0344010000063882", wasM2: 308 });
      assert(rows(entry.objecten).length >= 6, show(entry));
    },
  },
  {
    name: "demolished: a pand, and what stands there now",
    needsKey: KEY,
    async run() {
      const r = await history({ adres: "0344100000131504" });
      has(r.panden, { vanaf: "2018-03-13", status: "Pand gesloopt" });
      const now = rows(r.nuOpDezePlek).find((row) => row.identificatie === "0344100000143616");
      assert(typeof now?.aandeelPct === "number" && now.aandeelPct >= 80, show(r.nuOpDezePlek));
    },
  },
  {
    name: "demolished: a pand of 1893",
    needsKey: KEY,
    async run() {
      const r = await history({ adres: "0344100000130004" });
      has(r.panden, { vanaf: "2017-02-03", status: "Pand gesloopt", bouwjaar: 1893 });
    },
  },
  {
    name: "renamed street: Arena boulevard",
    needsKey: KEY,
    async run() {
      const r = await history({ adres: "Johan Cruijff Boulevard, Amsterdam" });
      has(r.straten, { identificatie: "0363300000001212", tot: "2020-06-24", naam: "Arena boulevard" });
      has(r.straten, { vanaf: "2020-06-24", naam: "Johan Cruijff Boulevard" });
    },
  },
  {
    name: "a made-up key is refused",
    needsKey: KEY,
    run: refused,
  },
];
