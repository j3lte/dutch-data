// Offline tool tests: handler output shapes, request parameters, ToolInputError cases, caching, stale fallback and the
// throttle.
import { describe, expect, test } from "bun:test";
import { Clock, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { BUDGETS, wireToolsOf } from "../../../scripts/tool-size.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { runTool } from "../../../src/core/runner.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { formatResult } from "../../../src/format.ts";
import { getXml, REQUESTS_PER_SECOND, SOURCE } from "../../../src/sources/rechtspraak/client.ts";
import { source } from "../../../src/sources/rechtspraak/index.ts";
import { expectParity } from "../../support/parity.ts";
import { type FetchCall, json, type Route, runDriven, runTest, type TestOptions, text, world } from "../../support/effect.ts";
import { fixture, fixtureJson } from "./fixtures.ts";

const byName = new Map(source.tools.map((t) => [t.name, t]));

function tool(name: string): ToolDef {
  const t = byName.get(name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** Decode like the CLI, then run the handler. Results are probed loosely (test-only `any`). */
function callE(name: string, input: Record<string, unknown> = {}): Effect.Effect<any, unknown, ToolServices> {
  const t = tool(name);
  // the helpers in schema.ts build schemas without decoding services
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i));
}

/** One tool call in a fresh world (temp cache, fake fetch over `routes(o)`). */
function call(name: string, input: Record<string, unknown> = {}, o: Options = {}): Promise<any> {
  return runDriven(callE(name, input), { route: routes(o) });
}

/** The ToolInputError a call fails with. */
async function inputError(name: string, input: Record<string, unknown>, o: Options = {}): Promise<ToolInputError> {
  const err = await runDriven(Effect.flip(callE(name, input)), { route: routes(o) });
  expect(err).toBeInstanceOf(ToolInputError);
  return err as ToolInputError;
}

function calls(): FetchCall[] {
  return world().calls;
}

const xml = (body: string) => text(body, 200, "application/xml");

/** A minimal conclusie that links back to the HR ruling (for the chain). */
const PHR_DOC = `<open-rechtspraak><rdf:RDF><rdf:Description>
<dcterms:identifier>ECLI:NL:PHR:2024:482</dcterms:identifier><dcterms:type>Conclusie</dcterms:type>
<dcterms:creator resourceIdentifier="http://standaarden.overheid.nl/owms/terms/Parket_bij_de_Hoge_Raad">Parket bij de Hoge Raad</dcterms:creator>
<dcterms:date>2024-05-28</dcterms:date><psi:zaaknummer>22/01514</psi:zaaknummer>
<dcterms:relation ecli:resourceIdentifier="ECLI:NL:HR:2024:1000" psi:type="http://psi.rechtspraak.nl/conclusie" psi:aanleg="http://psi.rechtspraak.nl/latereAanleg">Arrest Hoge Raad: ECLI:NL:HR:2024:1000</dcterms:relation>
<dcterms:relation ecli:resourceIdentifier="ECLI:NL:GHAMS:2022:1" psi:type="http://psi.rechtspraak.nl/cassatie" psi:aanleg="http://psi.rechtspraak.nl/eerdereAanleg">Cassatie: ECLI:NL:GHAMS:2022:1</dcterms:relation>
</rdf:Description></rdf:RDF></open-rechtspraak>`;

/** Lets the fake fetch's promises and other real macrotasks settle. */
const flush = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 1)));

function countFeed(n: number): string {
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><subtitle type="text">Aantal gevonden ECLI's: ${n}</subtitle></feed>`;
}

interface Options {
  /** Count per request (max=0), default 100. */
  counts?: (u: URL) => number;
  /** Search page body for max>0, default the live feed capture. */
  page?: (u: URL) => string;
}

function dataRoute(u: URL, o: Options): Response | undefined {
  switch (u.pathname) {
    case "/Waardelijst/Instanties":
      return xml(fixture("instanties.xml"));
    case "/Waardelijst/Rechtsgebieden":
      return xml(fixture("rechtsgebieden.xml"));
    case "/Waardelijst/Proceduresoorten":
      return xml(fixture("procedures.xml"));
    case "/uitspraken/zoeken":
      if (u.searchParams.get("max") === "0") return xml(countFeed(o.counts ? o.counts(u) : 100));
      return xml(o.page ? o.page(u) : fixture("feed.xml"));
    case "/uitspraken/content": {
      const id = u.searchParams.get("id");
      const meta = u.searchParams.get("return") === "META";
      if (id === "ECLI:NL:HR:2024:1000") return xml(fixture(meta ? "hr-2024-1000-meta.xml" : "hr-2024-1000.xml"));
      if (id === "ECLI:NL:PHR:2024:482") return xml(PHR_DOC);
      return json({ title: "Not Found", status: 404 }, 404);
    }
  }
  return undefined;
}

function orsRoute(u: URL): Response | undefined {
  if (u.pathname === "/api/v1/person") {
    const q = u.searchParams.get("q");
    if (q === "V. van den Brink") return json(fixtureJson("person.json"));
    if (q === "brink") return json(fixtureJson("person-brink.json"));
    return json({ count: 0, data: [] });
  }
  const m = /^\/api\/v1\/person\/([^/]+)\/verdicts$/.exec(u.pathname);
  if (!m) return undefined;
  const tpl = fixtureJson<{ count: number; data: Record<string, unknown>[] }>("verdicts.json");
  const limit = Number(u.searchParams.get("limit"));
  const offset = Number(u.searchParams.get("offset"));
  const n = Math.max(0, Math.min(limit, tpl.count - offset));
  const data = Array.from({ length: n }, (_, i) => ({ ...tpl.data[i % tpl.data.length], ecli: `ECLI:NL:HR:2026:${offset + i}`, title: `ECLI:NL:HR:2026:${offset + i}, Hoge Raad, 14-07-2026, 24/0${i}` }));
  return json({ count: tpl.count, data });
}

function routes(o: Options = {}): Route {
  return (u) => {
    if (u.host === "data.rechtspraak.nl") return dataRoute(u, o);
    if (u.host === "openrechtspraak.nl") return orsRoute(u);
    return undefined;
  };
}

describe("registry", () => {
  test("tool names, read-only, described fields", () => {
    expect(source.tools.map((t) => t.name)).toEqual([
      "rechtspraak_search",
      "rechtspraak_count",
      "rechtspraak_ruling",
      "rechtspraak_chain",
      "rechtspraak_judges",
      "rechtspraak_judge_rulings",
      "rechtspraak_values",
      "rechtspraak_info",
      "rechtspraak_raw",
    ]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      const props = (inputJsonSchema(t.parameters).properties ?? {}) as Record<string, { description?: string }>;
      expect(Object.keys(props).sort()).toEqual(Object.keys(t.parameters.fields).sort());
      for (const [k, v] of Object.entries(props)) expect({ k, d: v.description?.length ?? 0 }).not.toMatchObject({ d: 0 });
    }
  });
  test("schemas accept the documented examples", () => {
    function decode(name: string, input: unknown): unknown {
      return Schema.decodeUnknownSync(tool(name).parameters as unknown as Schema.Decoder<unknown>)(input);
    }
    expect(() => decode("rechtspraak_search", { court: ["Rechtbank Amsterdam"], area: ["civiel recht"], date: "2026", summaryRegex: "ontruiming|huurachterstand", limit: 10 })).not.toThrow();
    expect(() => decode("rechtspraak_count", { court: ["HR"], date: "2015..2025", groupBy: "year" })).not.toThrow();
    expect(() => decode("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], part: "beslissing" })).not.toThrow();
    expect(() => decode("rechtspraak_values", { list: "courts", filter: "amsterdam" })).not.toThrow();
    expect(() => decode("rechtspraak_count", { groupBy: "jaar" })).toThrow();
  });
  test.each(source.tools.map((t) => [t.name, t] as const))("%s: input schema parity with 0.2.0", (_name, t) => {
    expectParity(t);
  });
  test("tools/list bytes on the wire stay within the source's tool-size budget", async () => {
    const { names, bytes } = await wireToolsOf("rechtspraak");
    expect(names).toEqual(source.tools.map((t) => t.name));
    expect(bytes).toBeLessThanOrEqual(BUDGETS.rechtspraak as number);
  });
  test("deadline: the default 60 s (no observation-sized route here); throttle under the service's 10/s", () => {
    for (const t of source.tools) expect(t.deadlineSeconds).toBeUndefined();
    expect(REQUESTS_PER_SECOND).toBe(8);
  });
});

describe("rechtspraak_search", () => {
  test("resolves names, sends one request, returns uniform rows (TOON table)", async () => {
    const out = await call("rechtspraak_search", { court: ["Rechtbank Amsterdam"], area: ["civiel recht"], date: "2025", limit: 5 });
    const searches = calls().filter((c) => c.url.includes("/uitspraken/zoeken"));
    expect(searches.length).toBe(1);
    const u = new URL(searches[0]?.url ?? "");
    expect(u.searchParams.getAll("creator")).toEqual(["http://standaarden.overheid.nl/owms/terms/Rechtbank_Amsterdam"]);
    expect(u.searchParams.getAll("subject")).toEqual(["http://psi.rechtspraak.nl/rechtsgebied#civielRecht"]);
    expect(u.searchParams.getAll("date")).toEqual(["2025-01-01", "2025-12-31"]);
    expect(u.searchParams.get("return")).toBe("DOC");
    expect(u.searchParams.get("sort")).toBe("DESC");
    expect(u.searchParams.get("max")).toBe("1000"); // aligned page, sliced to the 5 asked for
    expect(out).toMatchObject({ totaal: 4733, getoond: 5, volgende: 5 });
    expect(out.filters).toEqual({
      instanties: ["Rechtbank Amsterdam (RBAMS)"],
      rechtsgebieden: ["Civiel recht (incl. subgebieden)"],
      uitspraakdatum: "2025-01-01 t/m 2025-12-31",
      alleenMetTekst: true,
    });
    expect(formatResult(out, "toon")).toContain("uitspraken[5]{ecli,instantie,datum,zaaknummer,samenvatting,gewijzigd,url}:");
  });
  test("repeated search is served from the cache", async () => {
    await runDriven(Effect.andThen(callE("rechtspraak_search", { limit: 2 }), callE("rechtspraak_search", { limit: 2 })), { route: routes() });
    expect(calls().filter((c) => c.url.includes("/uitspraken/zoeken")).length).toBe(1);
  });
  test("limit > 1000: the first page gives the total, the remaining pages are fetched up to it", async () => {
    const out = await call(
      "rechtspraak_search",
      { limit: 2500 },
      {
        page: (u) => {
          const max = Number(u.searchParams.get("max"));
          const from = Number(u.searchParams.get("from") ?? 0);
          const n = Math.max(0, Math.min(max, 2200 - from));
          const entries = Array.from({ length: n }, (_, i) => `<entry><id>ECLI:NL:HR:2024:${from + i}</id><title>ECLI:NL:HR:2024:${from + i}, Hoge Raad, 01-01-2024, ${i}</title></entry>`);
          return `<feed><subtitle>Aantal gevonden ECLI's: 2200</subtitle>${entries.join("")}</feed>`;
        },
      },
    );
    const pages = calls()
      .filter((c) => c.url.includes("/uitspraken/zoeken"))
      .map((c) => new URL(c.url).searchParams);
    expect(pages.map((p) => [p.get("max"), p.get("from")])).toEqual([
      ["1000", null],
      ["1000", "1000"],
      ["1000", "2000"], // aligned: always a full page, sliced locally
    ]);
    // 2200 rows of ~130 characters pass the ~250 KB output cap: cut, and volgende continues right after the last row
    const n = out.getoond as number;
    expect(n).toBeGreaterThan(1000);
    expect(n).toBeLessThan(2200);
    expect(out.uitspraken).toHaveLength(n);
    expect(out.uitspraken[n - 1].ecli).toBe(`ECLI:NL:HR:2024:${n - 1}`);
    expect(out.volgende).toBe(n);
  });
  test("summaryRegex scans pages of 1000 client-side and resumes after the last match", async () => {
    const out = await call("rechtspraak_search", { summaryRegex: "ontruiming", limit: 1 }, { page: () => fixture("feed-synthetic.xml") });
    expect(new URL(calls().at(-1)?.url ?? "").searchParams.get("max")).toBe("1000");
    expect(out.uitspraken).toHaveLength(1);
    expect(out.uitspraken[0].ecli).toBe("ECLI:NL:RBAMS:2026:12150");
    expect(out).toMatchObject({ tekstfilter: "ontruiming", gescand: 1, volgende: 1 });
  });
  test("deleted entries: verwijderd column filled with null for the other rows", async () => {
    const out = await call("rechtspraak_search", { modified: "2026-12-01", limit: 3 }, { page: () => fixture("feed-synthetic.xml") });
    expect(out.uitspraken.map((r: { verwijderd: unknown }) => r.verwijderd)).toEqual([null, null, "ecli"]);
    expect(out.filters.gewijzigd).toBe("2026-12-01 t/m nu");
  });
  test("0 hits with text: counts without return=DOC and says so", async () => {
    const out = await call("rechtspraak_search", { court: ["TGZCTG"] }, { counts: (u) => (u.searchParams.get("return") ? 0 : 42), page: () => countFeed(0) });
    expect(out.totaal).toBe(0);
    expect(out.let).toMatch(/^42 ECLI's zonder tekst.*includeWithoutText: true/);
    expect(new URL(calls().at(-1)?.url ?? "").searchParams.get("return")).toBeNull();
  });
  test("withMetadata adds per-hit metadata via return=META (404 keeps the hit)", async () => {
    const page = () =>
      `<feed><subtitle>Aantal gevonden ECLI's: 2</subtitle><entry><id>ECLI:NL:HR:2024:1000</id><title>ECLI:NL:HR:2024:1000, Hoge Raad, 02-07-2024, 22/01514</title></entry><entry><id>ECLI:NL:HR:2024:9</id><title>ECLI:NL:HR:2024:9, Hoge Raad, 02-07-2024, 1</title></entry></feed>`;
    const out = await call("rechtspraak_search", { limit: 2, withMetadata: true }, { page });
    expect(calls().filter((c) => c.url.includes("return=META")).length).toBe(2);
    expect(out.uitspraken[0]).toMatchObject({ procedures: ["Artikel 81 RO-zaken", "Cassatie"], relaties: ["Conclusie: ECLI:NL:PHR:2024:482"], vindplaatsen: ["RvdW 2024/724"] });
    expect(out.uitspraken[1]).toMatchObject({ ecli: "ECLI:NL:HR:2024:9", procedures: null, relaties: null });
  });
  test("input errors", async () => {
    expect((await inputError("rechtspraak_search", { limit: 51, withMetadata: true })).message).toMatch(/≤ 50/);
    expect((await inputError("rechtspraak_search", { date: "2024-13" })).message).toMatch(/bad date/);
    expect((await inputError("rechtspraak_search", { date: "2025..2024" })).message).toMatch(/reversed/);
    expect((await inputError("rechtspraak_search", { court: ["Nergenshuizen"] })).message).toMatch(/unknown court/);
    expect((await inputError("rechtspraak_search", { area: ["huurrecht"] })).hint).toMatch(/summaryRegex/);
  });
  test("summaryRegex is words|phrases, not a regex: evil patterns are literal and fast", async () => {
    const o = { page: () => fixture("feed-synthetic.xml") };
    const t = performance.now();
    const out = await call("rechtspraak_search", { summaryRegex: "(.|.)*Q", limit: 1, scanPages: 1 }, o);
    expect(out.uitspraken).toEqual([]);
    const lit = await call("rechtspraak_search", { summaryRegex: "huurhuis in amsterdam-zuid|((a+))+$", limit: 1, scanPages: 1 }, o);
    expect(lit.uitspraken[0].ecli).toBe("ECLI:NL:RBAMS:2026:12150");
    expect(performance.now() - t).toBeLessThan(1000);
  });
  test("summaryRegex: rulings without a summary are counted in a note, hits or not", async () => {
    const entry = (n: number, summary: string) =>
      `<entry><id>ECLI:NL:RBAMS:2001:${n}</id><title type="text">ECLI:NL:RBAMS:2001:${n}, Rechtbank Amsterdam, 02-01-2001, 00/${n}</title><summary type="text">${summary}</summary><updated>2013-04-04T00:00:00Z</updated></entry>`;
    const page = (summaries: string[]) => () =>
      `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><subtitle type="text">Aantal gevonden ECLI's: ${summaries.length}</subtitle>${summaries.map((s, i) => entry(i + 1, s)).join("")}</feed>`;
    const none = await call("rechtspraak_search", { summaryRegex: "huur", limit: 5 }, { page: page(["-", "Koop.", "-"]) });
    expect(none).toMatchObject({ gescand: 3, uitspraken: [] });
    expect(none.let).toMatch(/^2 van 3 gescande uitspraken hebben geen samenvatting/);
    const some = await call("rechtspraak_search", { summaryRegex: "huur", limit: 5 }, { page: page(["-", "Huur.", "Koop."]) });
    expect(some.uitspraken).toHaveLength(1);
    expect(some.let).toMatch(/^1 van 3 gescande/);
    const all = await call("rechtspraak_search", { summaryRegex: "huur", limit: 5 }, { page: page(["Huur.", "Koop."]) });
    expect(all.let).toBeUndefined();
    const listed = await call("rechtspraak_search", { limit: 5 }, { page: page(["-", "Koop."]) });
    expect(listed.let ?? "").not.toMatch(/samenvatting/);
  });
  test("summaryRegex with regex syntax and no hits: a note says it is no regex", async () => {
    const o = { page: () => fixture("feed-synthetic.xml") };
    for (const p of ["ontruim.*", "huur[0-9]", "^ontruiming$", "\\bontruiming", "(?i)ontruiming", "huur+"]) {
      const out = await call("rechtspraak_search", { summaryRegex: p, limit: 1, scanPages: 1 }, o);
      expect(out.uitspraken).toEqual([]);
      expect(out.let, p).toMatch(/geen regex.*\|/);
    }
    const plain = await call("rechtspraak_search", { summaryRegex: "zzzonbekendwoord", limit: 1, scanPages: 1 }, o);
    expect(plain.uitspraken).toEqual([]);
    expect(plain.let ?? "").not.toMatch(/geen regex/);
    const hit = await call("rechtspraak_search", { summaryRegex: "ontruiming|a.*b", limit: 1, scanPages: 1 }, o);
    expect(hit.uitspraken).toHaveLength(1);
    expect(hit.let ?? "").not.toMatch(/geen regex/);
  });
  test("output is capped at ~250 KB; volgende continues right after the last row shown", async () => {
    const long = "x".repeat(600);
    function bigPage(u: URL): string {
      const max = Number(u.searchParams.get("max"));
      const from = Number(u.searchParams.get("from") ?? 0);
      const n = Math.max(0, Math.min(max, 1500 - from));
      const entries = Array.from(
        { length: n },
        (_, i) =>
          `<entry><id>ECLI:NL:HR:2024:${from + i}</id><title>ECLI:NL:HR:2024:${from + i}, Hoge Raad, 01-01-2024, ${i}</title><summary>${(from + i) % 2 ? "huur" : "straf"} ${long}</summary></entry>`,
      );
      return `<feed><subtitle>Aantal gevonden ECLI's: 1500</subtitle>${entries.join("")}</feed>`;
    }
    const out = await call("rechtspraak_search", { limit: 1000, offset: 100 }, { page: bigPage });
    const shown = out.uitspraken.length as number;
    expect(shown).toBeLessThan(1000);
    expect(shown).toBeGreaterThan(100);
    expect(out.getoond).toBe(shown);
    expect(JSON.stringify(out).length).toBeLessThan(260_000);
    expect(out.volgende).toBe(100 + shown);
    expect(out.uitspraken[shown - 1].ecli).toBe(`ECLI:NL:HR:2024:${100 + shown - 1}`);
    expect(out.let).toMatch(/ingekort.*offset/);
    // with a phrase filter the hits are scattered: volgende = right after the last hit shown
    const re = await call("rechtspraak_search", { summaryRegex: "huur", limit: 600, scanPages: 2 }, { page: bigPage });
    const n = re.uitspraken.length as number;
    expect(n).toBeLessThan(600);
    const last = re.uitspraken[n - 1].ecli as string;
    expect(re.volgende).toBe(Number(last.split(":").pop()) + 1);
    expect(re.let).toMatch(/ingekort/);
  });
});

describe("rechtspraak_search aligned pages (C3.2)", () => {
  const TOTAL = 2200;
  /** Entry i has ECLI …:i; every 7th summary says "huur". The fake serves whatever max/from asks. */
  function window(total = TOTAL): (u: URL) => string {
    return (u) => {
      const max = Number(u.searchParams.get("max"));
      const from = Number(u.searchParams.get("from") ?? 0);
      const n = Math.max(0, Math.min(max, total - from));
      const entries = Array.from({ length: n }, (_, i) => {
        const k = from + i;
        return `<entry><id>ECLI:NL:HR:2024:${k}</id><title>ECLI:NL:HR:2024:${k}, Hoge Raad, 01-01-2024, ${k}</title><summary>${k % 7 === 0 ? "huur" : "straf"}</summary></entry>`;
      });
      return `<feed><subtitle>Aantal gevonden ECLI's: ${total}</subtitle>${entries.join("")}</feed>`;
    };
  }
  const eclis = (out: any): number[] => out.uitspraken.map((r: any) => Number(String(r.ecli).split(":").pop()));
  const range = (a: number, b: number): number[] => Array.from({ length: b - a }, (_, i) => a + i);
  const searches = () => calls().filter((c) => c.url.includes("/uitspraken/zoeken")).map((c) => new URL(c.url).searchParams);

  test("characterisation: limit 30, limit 1500 and from 1370 limit 50", async () => {
    const page = window();
    const a = await call("rechtspraak_search", { limit: 30 }, { page });
    expect(eclis(a)).toEqual(range(0, 30));
    expect(a).toMatchObject({ totaal: TOTAL, getoond: 30, volgende: 30 });
    const b = await call("rechtspraak_search", { limit: 1500 }, { page });
    expect(eclis(b)).toEqual(range(0, 1500));
    expect(b).toMatchObject({ totaal: TOTAL, getoond: 1500, volgende: 1500 });
    const c = await call("rechtspraak_search", { limit: 50, offset: 1370 }, { page });
    expect(eclis(c)).toEqual(range(1370, 1420));
    expect(c).toMatchObject({ getoond: 50, volgende: 1420 });
    const d = await call("rechtspraak_search", { limit: 50, offset: 2150 }, { page });
    expect(eclis(d)).toEqual(range(2150, 2200));
    expect(d.volgende).toBeUndefined();
  });
  test("resumed regex scan at from 1370 gives the same hits and positions as a scan of the same entries", async () => {
    const page = window();
    const out = await call("rechtspraak_search", { summaryRegex: "huur", limit: 500, offset: 1370, scanPages: 1 }, { page });
    // scanPages 1 = 1000 entries from 1370: 1370..2199 (the feed ends at 2200)
    const want = range(1370, 2200).filter((k) => k % 7 === 0);
    expect(eclis(out)).toEqual(want);
    expect(out.gescand).toBe(830);
    const two = await call("rechtspraak_search", { summaryRegex: "huur", limit: 20, offset: 1370, scanPages: 1 }, { page });
    expect(eclis(two)).toEqual(want.slice(0, 20));
    expect(two.volgende).toBe(want[19]! + 1);
  });
  test("regex scan budget stays scanPages × 1000 entries from an unaligned offset", async () => {
    const page = window(5000);
    const out = await call("rechtspraak_search", { summaryRegex: "zzznomatch", limit: 5, offset: 1370, scanPages: 1 }, { page });
    expect(out.gescand).toBe(1000);
    expect(out.volgende).toBe(2370);
  });
  test("worst case: limit 5000 at offset 1370 fetches 6 aligned pages and starts at 1370", async () => {
    // the output is cut to ~250 KB afterwards (boundRulings), so only the first rows and the fetches are pinned
    const out = await call("rechtspraak_search", { limit: 5000, offset: 1370 }, { page: window(9000) });
    expect(eclis(out).slice(0, 3)).toEqual([1370, 1371, 1372]);
    expect(searches().map((p) => p.get("from")).sort()).toEqual(["1000", "2000", "3000", "4000", "5000", "6000"]);
  });
  test("worst case: regex scan of 5 pages from offset 1370 fetches 6 pages and scans 5000", async () => {
    const out = await call("rechtspraak_search", { summaryRegex: "zzznomatch", limit: 5, offset: 1370, scanPages: 5 }, { page: window(9000) });
    expect(out.gescand).toBe(5000);
    expect(searches()).toHaveLength(6);
  });
  test("limit 30 then limit 100 on the same query make one upstream request", async () => {
    await runDriven(Effect.andThen(callE("rechtspraak_search", { limit: 30 }), callE("rechtspraak_search", { limit: 100 })), { route: routes({ page: window() }) });
    expect(searches().map((p) => [p.get("max"), p.get("from")])).toEqual([["1000", null]]);
  });
  test("from 1370 fetches the page that starts at 1000", async () => {
    await call("rechtspraak_search", { limit: 50, offset: 1370 }, { page: window() });
    expect(searches().map((p) => [p.get("max"), p.get("from")])).toEqual([["1000", "1000"]]);
  });
  test("a window across a page boundary fetches both aligned pages", async () => {
    const out = await call("rechtspraak_search", { limit: 100, offset: 950 }, { page: window() });
    expect(eclis(out)).toEqual(range(950, 1050));
    expect(searches().map((p) => [p.get("max"), p.get("from")])).toEqual([["1000", null], ["1000", "1000"]]);
  });
  test("a total that grows between page fetches: the cached page is reused, the new page serves what it has", async () => {
    let total = 2200;
    const out = await runDriven(
      Effect.gen(function* () {
        const first = yield* callE("rechtspraak_search", { limit: 30 });
        total = 2201;
        const second = yield* callE("rechtspraak_search", { limit: 50, offset: 1370 });
        return [first, second];
      }),
      { route: routes({ page: (u) => window(total)(u) }) },
    );
    expect(eclis(out[0])).toEqual(range(0, 30));
    expect(eclis(out[1])).toEqual(range(1370, 1420));
    expect(out[1].totaal).toBe(2201);
  });
});

describe("rechtspraak_count", () => {
  test("plain count: one max=0 request", async () => {
    const out = await call("rechtspraak_count", { court: ["HR"], area: ["strafrecht"], date: "2024" }, { counts: () => 873 });
    expect(out).toEqual({
      totaal: 873,
      filters: { instanties: ["Hoge Raad (HR)"], rechtsgebieden: ["Strafrecht (incl. subgebieden)"], uitspraakdatum: "2024-01-01 t/m 2024-12-31", alleenMetTekst: true },
    });
    expect(calls().filter((c) => c.url.includes("max=0")).length).toBe(1);
  });
  test("conclusie at the Hoge Raad switches to the Parket (PHR)", async () => {
    const out = await call("rechtspraak_count", { court: ["HR"], type: "conclusie" });
    expect(out.filters.let).toMatch(/PHR/);
    expect(new URL(calls().at(-1)?.url ?? "").searchParams.getAll("creator")).toEqual(["http://standaarden.overheid.nl/owms/terms/Parket_bij_de_Hoge_Raad"]);
  });
  test("groupBy year: one request per year plus the total, in year order", async () => {
    const out = await call("rechtspraak_count", { court: ["HR"], date: "2022..2024", groupBy: "year" }, { counts: (u) => Number(u.searchParams.get("date")?.slice(0, 4)) - 2000 });
    expect(out.groepen).toEqual([
      { groep: "2022", aantal: 22 },
      { groep: "2023", aantal: 23 },
      { groep: "2024", aantal: 24 },
    ]);
    expect(out.totaal).toBe(22); // the total query's first date is 2022-01-01 in this mock
    expect(calls().filter((c) => c.url.includes("max=0")).length).toBe(4);
    expect(formatResult(out, "toon")).toContain("groepen[3]{groep,aantal}:");
  });
  test("groupBy area: sorted by count, overlap note, no court total for groupBy court", async () => {
    const o = { counts: (u: URL) => u.searchParams.get("subject")?.length ?? 0 };
    const out = await call("rechtspraak_count", { date: "2025", groupBy: "area" }, o);
    expect(out.groepen).toHaveLength(4);
    expect(out.groepen[0].aantal).toBeGreaterThanOrEqual(out.groepen[3].aantal);
    expect(out.let).toMatch(/meerdere rechtsgebieden/);
    const byCourt = await call("rechtspraak_count", { court: ["gerechtshoven"], date: "2025", groupBy: "court" }, o);
    expect(byCourt.groepen).toHaveLength(4);
    expect(byCourt.totaal).toBeUndefined();
  });
  test("too many groups is an input error before any count request", async () => {
    expect((await inputError("rechtspraak_count", { date: "2015..2025", groupBy: "month" })).message).toMatch(/more than 60/);
    expect(calls().filter((c) => c.url.includes("/uitspraken/")).length).toBe(0);
  });
});

/** Store `value` under `key` as a row past its TTL that may still stand in for a failed fetch. */
function storeExpired(key: string, value: unknown) {
  return Effect.gen(function* () {
    const store = yield* CacheStore;
    const now = yield* Clock.currentTimeMillis;
    yield* store.put(SOURCE, { key, body: JSON.stringify(value), fetchedAt: now - 2 * 86_400_000, freshUntil: now - 86_400_000, staleUntil: now + 86_400_000 });
  });
}

describe("rechtspraak_ruling", () => {
  test("one ECLI → object with text truncated to chars", async () => {
    const out = await call("rechtspraak_ruling", { ecli: ["ecli:nl:hr:2024:1000"], chars: 500 });
    expect(out).toMatchObject({ ecli: "ECLI:NL:HR:2024:1000", instantie: "Hoge Raad", publicatiedatum: "2024-07-02", delen: ["procesverloop", "overwegingen", "beslissing"] });
    expect(out.tekens).toBeGreaterThan(1000);
    expect(out.tekst.length).toBeLessThan(510);
    expect(out.ingekort).toMatch(/chars: 0/);
    expect(out.tekst).not.toBeUndefined();
  });
  test("part beslissing, match fragments", async () => {
    const part = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], part: "beslissing" });
    expect(part.deel).toBe("beslissing");
    expect(part.tekst).toContain("50 maanden");
    expect(part.ingekort).toBeUndefined();
    const frag = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], match: "gewezen door" });
    expect(frag.fragmenten.join("\n")).toContain("V. van den Brink");
    expect(frag.tekst).toBeUndefined();
  });
  test("several ECLIs → array; unknown → {ecli, fout}; metaOnly reuses the cached full document", async () => {
    const { out, before, meta } = await runDriven(
      Effect.gen(function* () {
        const out = yield* callE("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000", "ECLI:NL:HR:1900:99999"] });
        const before = world().calls.length;
        const meta = yield* callE("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], metaOnly: true });
        return { out, before, meta };
      }),
      { route: routes() },
    );
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual({ ecli: "ECLI:NL:HR:1900:99999", fout: "niet gevonden" });
    expect(calls().length).toBe(before);
    expect(meta.tekst).toBeUndefined();
    expect(meta.datum).toBe("2024-07-02");
  });
  test.each([
    ["an unknown codec", "'{}'", "json", "brotli", 2],
    ["a row of kind text", "'{}'", "text", "none", 2],
  ])("a stored full document that cannot be read (%s) counts as missing: metaOnly fetches", async (_name, body, kind, codec, rawBytes) => {
    const e = "ECLI:NL:HR:2024:1000";
    const { meta, fetched } = await runDriven(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const until = (yield* Clock.currentTimeMillis) + 3_600_000;
        yield* store
          .query(SOURCE, `INSERT OR REPLACE INTO entries VALUES ('doc3:${e}', ${body}, '${kind}', '${codec}', ${rawBytes}, 0, ${until}, ${until}, 2)`)
          .pipe(Effect.orDie);
        const meta = yield* callE("rechtspraak_ruling", { ecli: [e], metaOnly: true });
        return { meta, fetched: world().calls.filter((c) => c.url.includes("/uitspraken/content")).length };
      }),
      { route: routes() },
    );
    expect(fetched).toBe(1);
    expect(meta.datum).toBe("2024-07-02");
  });
  test("unknown ECLI (404) stays not found, even with a stored copy past its TTL: a 404 never falls back", async () => {
    const e = "ECLI:NL:HR:1900:99999";
    const doc = { ecli: e, type: "Uitspraak", instantie: "Hoge Raad", relaties: [], vindplaatsen: [], zaaknummers: [], procedures: [], rechtsgebieden: [], tekst: "oud" };
    const outcome = await runDriven(
      Effect.andThen(storeExpired(`doc3:${e}`, doc), runTool(tool("rechtspraak_ruling"), { ecli: [e] }, { decode: true, deadline: false, format: "json" })),
      { route: routes() },
    );
    expect(calls().filter((c) => c.url.includes("/uitspraken/content")).length).toBe(1);
    expect(outcome.isError).toBe(false);
    expect(JSON.parse(outcome.text)).toEqual({ ecli: e, fout: "niet gevonden" });
    expect(outcome.stale).toEqual([]);
  });
  test("comma/space separated ECLIs in one string (CLI), duplicates dropped", async () => {
    await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000, ECLI:NL:HR:2024:1000"], metaOnly: true });
    expect(calls().filter((c) => c.url.includes("/uitspraken/content")).length).toBe(1);
  });
  test("match is words|phrases, not a regex: an evil pattern returns fast", async () => {
    const t = performance.now();
    const out = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], match: "((a+))+$|(.|.)*Q" });
    expect(out.fragmenten).toEqual([]);
    expect(performance.now() - t).toBeLessThan(1000);
  });
  test("match with regex syntax and no fragments: a note says it is no regex", async () => {
    const out = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], match: "gewezen.*door" });
    expect(out.fragmenten).toEqual([]);
    expect(out.let).toMatch(/geen regex.*\|/);
    const plain = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], match: "zzzonbekendwoord" });
    expect(plain.fragmenten).toEqual([]);
    expect(plain.let).toBeUndefined();
    const hit = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], match: "gewezen door|a.*b" });
    expect(hit.fragmenten.length).toBeGreaterThan(0);
    expect(hit.let).toBeUndefined();
  });
  test("chars: 0 for many rulings is capped at ~250 KB: later texts cut, with a note", async () => {
    const body = `<para>${"woord ".repeat(20_000)}</para>`; // ~120 000 characters per ruling
    const route: Route = (u) => {
      const id = u.searchParams.get("id") ?? "";
      return xml(
        `<open-rechtspraak><rdf:RDF><rdf:Description><dcterms:identifier>${id}</dcterms:identifier><dcterms:type>Uitspraak</dcterms:type></rdf:Description></rdf:RDF><uitspraak>${body}</uitspraak></open-rechtspraak>`,
      );
    };
    const eclis = Array.from({ length: 3 }, (_, i) => `ECLI:NL:HR:2024:${i + 1}`);
    const out = await runDriven(callE("rechtspraak_ruling", { ecli: eclis, chars: 0 }), { route });
    expect(out).toHaveLength(3);
    expect(JSON.stringify(out).length).toBeLessThan(260_000);
    expect(out[0].tekst.length).toBe(out[0].tekens);
    expect(out[0].ingekort).toBeUndefined();
    expect(out[2].ecli).toBe("ECLI:NL:HR:2024:3");
    expect(out[2].tekens).toBeGreaterThan(100_000);
    expect(out[2].ingekort).toMatch(/250 KB.*part|match/);
    const one = await runDriven(callE("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:9"], chars: 0 }), { route });
    expect(one.tekst.length).toBe(one.tekens); // one ruling of 120 000 characters fits
  });
  test("input errors", async () => {
    expect((await inputError("rechtspraak_ruling", { ecli: ["NL:HR:2024:1"] })).message).toMatch(/not an ECLI/);
    const many = Array.from({ length: 51 }, (_, i) => `ECLI:NL:HR:2024:${i + 1}`);
    expect((await inputError("rechtspraak_ruling", { ecli: many })).message).toMatch(/max 50/);
  });
});

describe("rechtspraak_chain", () => {
  test("follows relations both ways, oldest first, unpublished links marked", async () => {
    const out = await call("rechtspraak_chain", { ecli: "ECLI:NL:HR:2024:1000" });
    expect(out.start).toBe("ECLI:NL:HR:2024:1000");
    expect(out.documenten.map((d: { ecli: string }) => d.ecli)).toEqual(["ECLI:NL:GHAMS:2022:1", "ECLI:NL:PHR:2024:482", "ECLI:NL:HR:2024:1000"]);
    expect(out.documenten[0]).toMatchObject({ fout: "niet gepubliceerd / niet gevonden", datum: null });
    expect(out.documenten[2]).toMatchObject({ type: "Uitspraak", fout: null, relaties: [{ ecli: "ECLI:NL:PHR:2024:482", soort: "conclusie", aanleg: "eerdereAanleg", gevolg: null }] });
    expect(out.let).toBeUndefined();
  });
  test("max stops the walk and says so", async () => {
    const out = await call("rechtspraak_chain", { ecli: "ECLI:NL:HR:2024:1000", max: 1 });
    expect(out.documenten).toHaveLength(1);
    expect(out.let).toMatch(/gestopt na 1/);
  });
});

describe("judges (openrechtspraak.nl)", () => {
  test("rechtspraak_judges", async () => {
    const out = await call("rechtspraak_judges", { name: "V. van den Brink" });
    expect(out).toMatchObject({ totaal: 1, getoond: 1, filters: { naam: "V. van den Brink", ookVertrokken: false } });
    expect(out.bron).toMatch(/openrechtspraak/);
    expect(out.rechters[0].functies.length).toBeGreaterThan(0);
    expect(new URL(calls()[0]?.url ?? "").searchParams.get("former_judges")).toBeNull();
    expect(formatResult(out, "toon")).toContain("functies[");
    await inputError("rechtspraak_judges", { name: "08b86c0c-55de-494f-8c99-082a1cd42d7b" });
  });
  test("rechtspraak_judge_rulings: name → one judge → pages fetched in parallel", async () => {
    const out = await call("rechtspraak_judge_rulings", { judge: "V. van den Brink", limit: 250 });
    expect(out).toMatchObject({ id: "08b86c0c-55de-494f-8c99-082a1cd42d7b", totaal: 2345, getoond: 250, volgende: 250 });
    expect(out.rechter).toContain("van den Brink");
    const pages = calls()
      .filter((c) => c.url.includes("/verdicts"))
      .map((c) => new URL(c.url).searchParams);
    expect(pages.map((p) => [p.get("offset"), p.get("limit")])).toEqual([
      ["0", "100"],
      ["100", "100"],
      ["200", "100"], // aligned: always a full page, sliced locally
    ]);
    expect(out.uitspraken[0]).toEqual({
      ecli: "ECLI:NL:HR:2026:0",
      instantie: "Hoge Raad",
      datum: "2026-07-14",
      zaaknummer: "24/00",
      procedure: "Artikel 81 RO-zaken",
      rechtsgebied: "Strafrecht",
      samenvatting: expect.stringContaining("Poging tot doodslag"),
      url: "https://uitspraken.rechtspraak.nl/details?id=ECLI:NL:HR:2026:0",
    });
    expect(formatResult(out, "toon")).toContain("uitspraken[250]{ecli,instantie,datum,zaaknummer,procedure,rechtsgebied,samenvatting,url}:");
  });
  test("rechtspraak_judge_rulings: aligned pages: limit 20 then limit 100 make one request; offset 130 reads the page at 100", async () => {
    const id = "08B86C0C-55DE-494F-8C99-082A1CD42D7B";
    await runDriven(Effect.andThen(callE("rechtspraak_judge_rulings", { judge: id, limit: 20 }), callE("rechtspraak_judge_rulings", { judge: id, limit: 100 })), { route: routes() });
    const verdicts = () => calls().filter((c) => c.url.includes("/verdicts")).map((c) => new URL(c.url).searchParams);
    expect(verdicts().map((p) => [p.get("offset"), p.get("limit")])).toEqual([["0", "100"]]);
    const out = await call("rechtspraak_judge_rulings", { judge: id, limit: 30, offset: 130 });
    expect(verdicts().map((p) => [p.get("offset"), p.get("limit")])).toEqual([["100", "100"]]);
    expect(out.uitspraken.map((r: any) => r.ecli)).toEqual(Array.from({ length: 30 }, (_, i) => `ECLI:NL:HR:2026:${130 + i}`));
    expect(out).toMatchObject({ getoond: 30, volgende: 160 });
  });
  test("an id skips the name lookup", async () => {
    const out = await call("rechtspraak_judge_rulings", { judge: "08B86C0C-55DE-494F-8C99-082A1CD42D7B", limit: 2 });
    expect(out.rechter).toBeUndefined();
    expect(calls().every((c) => c.url.includes("/verdicts"))).toBe(true);
  });
  test("ambiguous and unknown names", async () => {
    const amb = await inputError("rechtspraak_judge_rulings", { judge: "brink" });
    expect(amb.message).toMatch(/matches 26 judges/);
    expect(amb.hint).toContain("0a7cf4c1-785b-48f7-b20d-3933fc59260a");
    expect((await inputError("rechtspraak_judge_rulings", { judge: "Niemand" })).message).toMatch(/no judge found/);
  });
});

describe("rechtspraak_values, rechtspraak_info, rechtspraak_raw", () => {
  test("courts: current only by default, filter, TOON table", async () => {
    const out = await call("rechtspraak_values", { list: "courts", filter: "Gerechtshof Amsterdam" });
    expect(out.instanties.map((i: { afkorting: string }) => i.afkorting)).toEqual(["GHAMS"]);
    expect(out.let).toMatch(/includeHistorical/);
    expect(formatResult(out, "toon")).toContain("instanties[1]{id,naam,afkorting,type,begin,eind}:");
    const all = await call("rechtspraak_values", { list: "courts", filter: "utrecht", includeHistorical: true });
    expect(all.instanties.some((i: { afkorting: string }) => i.afkorting === "RBUTR")).toBe(true);
  });
  test("areas and procedures", async () => {
    expect(await call("rechtspraak_values", { list: "areas", filter: "vreemdelingen" })).toEqual([
      { id: "http://psi.rechtspraak.nl/rechtsgebied#bestuursrecht_vreemdelingenrecht", naam: "Vreemdelingenrecht", ouder: "Bestuursrecht" },
    ]);
    const proc = await call("rechtspraak_values", { list: "procedures", filter: "cassatie" });
    expect(proc.length).toBeGreaterThanOrEqual(2);
  });
  test("info: three counts", async () => {
    const out = await call("rechtspraak_info", {}, { counts: (u) => (u.searchParams.get("type") ? 34_440 : u.searchParams.get("return") ? 983_929 : 3_815_358) });
    expect(out).toMatchObject({ eclis_totaal: 3_815_358, met_tekst: 983_929, conclusies_met_tekst: 34_440 });
    expect(Object.keys(out.zoekfilters)).toContain("summaryRegex");
    expect(calls().length).toBe(3);
  });
  test("raw: truncated XML, only data.rechtspraak.nl", async () => {
    const out = await call("rechtspraak_raw", { path: "/uitspraken/zoeken?max=5", chars: 100 });
    expect(out.url).toBe("https://data.rechtspraak.nl/uitspraken/zoeken?max=5");
    expect(out.xml.length).toBe(100);
    expect(out.tekens).toBeGreaterThan(100);
    expect(out.ingekort).toMatch(/chars: 0/);
    expect((await inputError("rechtspraak_raw", { path: "https://evil.example/x" })).message).toMatch(/only paths on data.rechtspraak.nl/);
    // a protocol-relative path stays on the host (leading slashes are dropped)
    expect((await call("rechtspraak_raw", { path: "//uitspraken/zoeken?max=5" })).url).toBe("https://data.rechtspraak.nl/uitspraken/zoeken?max=5");
  });
  test("raw: cached for an hour by full URL; chars changes the cut, not the request; an error is not stored", async () => {
    const searches = () => calls().filter((c) => c.url.includes("/uitspraken/zoeken")).length;
    const a = await runDriven(
      Effect.gen(function* () {
        const first = yield* callE("rechtspraak_raw", { path: "/uitspraken/zoeken?max=5", chars: 100 });
        const second = yield* callE("rechtspraak_raw", { path: "/uitspraken/zoeken?max=5", chars: 200 });
        const n1 = searches();
        yield* callE("rechtspraak_raw", { path: "/uitspraken/zoeken?max=6", chars: 100 });
        const n2 = searches();
        yield* TestClock.adjust("61 minutes");
        yield* callE("rechtspraak_raw", { path: "/uitspraken/zoeken?max=5", chars: 100 });
        return { cut: [first.xml.length, second.xml.length], n1, n2, n3: searches() };
      }),
      { route: routes({}), clock: "test" },
    );
    expect(a).toEqual({ cut: [100, 200], n1: 1, n2: 2, n3: 3 });
    let fail = true;
    const b = await runDriven(
      Effect.gen(function* () {
        const bad = yield* Effect.exit(callE("rechtspraak_raw", { path: "/uitspraken/zoeken?max=9" }));
        const failed = searches();
        fail = false;
        const good = yield* Effect.exit(callE("rechtspraak_raw", { path: "/uitspraken/zoeken?max=9" }));
        return { bad: bad._tag, good: good._tag, again: searches() - failed };
      }),
      { route: (u) => (u.pathname === "/uitspraken/zoeken" ? (fail ? new Response("gone", { status: 404 }) : xml("<feed/>")) : undefined), clock: "test" },
    );
    expect(b).toEqual({ bad: "Failure", good: "Success", again: 1 });
  });
  test("raw: chars 0 (or a huge chars) still stops at the ~250 KB output cap, with a hint to narrow", async () => {
    const big = `<feed>${"<entry>x</entry>".repeat(30_000)}</feed>`; // ~480 KB
    for (const chars of [0, 1_000_000]) {
      const out = await call("rechtspraak_raw", { path: "uitspraken/zoeken?max=1000", chars }, { page: () => big });
      expect(out.tekens).toBe(big.length);
      expect(out.xml.length).toBe(250_000);
      expect(out.xml).toBe(big.slice(0, 250_000));
      expect(out.ingekort).toBe(
        `eerste 250000 van ${big.length} tekens (uitvoer max ~250 KB): verklein met max= (zoeken), return=META (alleen metadata) of een specifiekere path`,
      );
    }
    // under the cap: chars 0 returns everything, without a note
    const all = await call("rechtspraak_raw", { path: "uitspraken/zoeken?max=5", chars: 0 });
    expect(all.xml.length).toBe(all.tekens);
    expect(all.ingekort).toBeUndefined();
  });
});

describe("HTTP behaviour", () => {
  test("the byte order mark before an XML document is left out", async () => {
    const route = () => new Response(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("<feed/>")]));
    expect(await runTest(getXml("https://data.rechtspraak.nl/uitspraken/zoeken?x"), { route })).toBe("<feed/>");
  });

  test(`the throttle spaces request starts (≤ ${REQUESTS_PER_SECOND}/s, service max 10/s)`, async () => {
    // TestClock: each request's start is read off the clock the throttle schedules with, so the gaps are its own
    const times = await runTest(
      Effect.gen(function* () {
        const at: number[] = [];
        const urls = Array.from({ length: 5 }, (_, i) => `https://data.rechtspraak.nl/uitspraken/zoeken?max=0&from=${i}`);
        const fiber = yield* Effect.forkChild(Effect.forEach(urls, getXml, { concurrency: "unbounded" }));
        for (let i = 0; i < 100 && at.length < 5; i++) {
          yield* flush;
          while (at.length < world().calls.length) at.push(yield* Clock.currentTimeMillis);
          yield* TestClock.adjust(25);
        }
        yield* Fiber.join(fiber);
        return at;
      }),
      { clock: "test", route: () => xml(countFeed(1)) },
    );
    expect(times).toHaveLength(5);
    const gaps = times.slice(1).map((t, i) => t - (times[i] as number));
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(1000 / REQUESTS_PER_SECOND);
    expect(REQUESTS_PER_SECOND).toBeLessThan(10);
  });
  test("HTTP 400 surfaces the service's validation message as an isError result", async () => {
    const route: Route = () => json({ title: "One or more validation errors occurred.", status: 400, errors: { Date: ["The value '2024-13-01' is not valid."] } }, 400);
    const res = await runDriven(runTool(tool("rechtspraak_count"), { includeWithoutText: true }, { decode: true, deadline: false, format: "toon" }), { route });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/rechtspraak upstream error \(HTTP 400\): The value '2024-13-01' is not valid\./);
  });
  test("input errors become isError results with the hint", async () => {
    const res = await runDriven(runTool(tool("rechtspraak_search"), { area: ["mededingingsrecht"] }, { decode: true, deadline: false, format: "toon" }), { route: routes() });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/ambiguous legal area[\s\S]*bestuursrecht_mededingingsrecht/);
  });
  test("a stored search past its TTL answers an upstream 503, with a stale line", async () => {
    let down = false;
    const route: Route = (u, c) => (down ? text("down", 503) : routes()(u, c));
    const noRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 });
    const run = (o: TestOptions) =>
      runTest(
        Effect.gen(function* () {
          const first = yield* runTool(tool("rechtspraak_search"), { limit: 2 }, { decode: true, deadline: false, format: "json" });
          yield* TestClock.adjust(2 * 3_600_000); // past the 1 h search TTL, within its 24 h fallback limit
          down = true;
          const second = yield* runTool(tool("rechtspraak_search"), { limit: 2 }, { decode: true, deadline: false, format: "json" });
          return { first, second };
        }).pipe(noRetry),
        o,
      );
    const { first, second } = await run({ clock: "test", route });
    expect(first.stale).toEqual([]);
    expect(second.isError).toBe(false);
    expect(second.text).toBe(first.text);
    expect(second.stale).toHaveLength(1);
    expect(second.stale[0]).toMatch(/^stale: rechtspraak data from .*HTTP 503/);
    expect(calls().filter((c) => c.url.includes("/uitspraken/zoeken")).length).toBe(2);
  });
});
