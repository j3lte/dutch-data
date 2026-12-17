// Offline tool tests: handler output shapes, request parameters, ToolInputError cases, caching and the throttle.
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { ToolInputError } from "../../../src/errors.ts";
import { formatResult } from "../../../src/format.ts";
import { setLogLevel } from "../../../src/log.ts";
import { runTool } from "../../../src/mcp/tools.ts";
import { getXml, REQUESTS_PER_SECOND } from "../../../src/sources/rechtspraak/client.ts";
import { source } from "../../../src/sources/rechtspraak/index.ts";
import type { ToolDef } from "../../../src/sources/types.ts";
import { cleanupTempDirs, json, mockFetch, restoreFetch, text, useTempConfig, type FetchCall } from "../../helpers.ts";
import { fixture, fixtureJson } from "./fixtures.ts";

function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** Validate like the MCP/CLI layers, then run the handler. Results are probed loosely (test-only `any`). */
async function call(name: string, input: Record<string, unknown> = {}): Promise<any> {
  const t = tool(name);
  return t.handler(t.inputSchema.parse(input) as never);
}

async function inputError(p: Promise<unknown>): Promise<ToolInputError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ToolInputError);
    return err as ToolInputError;
  }
  throw new Error("expected a ToolInputError");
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

/** Run pending promise callbacks (no timers): enough hops for a request released by the throttle to call fetch. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function countFeed(n: number): string {
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><subtitle type="text">Aantal gevonden ECLI's: ${n}</subtitle></feed>`;
}

interface Options {
  /** Count per request (max=0), default 100. */
  counts?: (u: URL) => number;
  /** Search page body for max>0, default the live feed capture. */
  page?: (u: URL) => string;
}

function routes(o: Options = {}): FetchCall[] {
  return mockFetch((u) => {
    if (u.host === "data.rechtspraak.nl") {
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
    }
    if (u.host === "openrechtspraak.nl") {
      if (u.pathname === "/api/v1/person") {
        const q = u.searchParams.get("q");
        if (q === "V. van den Brink") return json(fixtureJson("person.json"));
        if (q === "brink") return json(fixtureJson("person-brink.json"));
        return json({ count: 0, data: [] });
      }
      const m = /^\/api\/v1\/person\/([^/]+)\/verdicts$/.exec(u.pathname);
      if (m) {
        const tpl = fixtureJson<{ count: number; data: Record<string, unknown>[] }>("verdicts.json");
        const limit = Number(u.searchParams.get("limit"));
        const offset = Number(u.searchParams.get("offset"));
        const n = Math.max(0, Math.min(limit, tpl.count - offset));
        const data = Array.from({ length: n }, (_, i) => ({ ...tpl.data[i % tpl.data.length], ecli: `ECLI:NL:HR:2026:${offset + i}`, title: `ECLI:NL:HR:2026:${offset + i}, Hoge Raad, 14-07-2026, 24/0${i}` }));
        return json({ count: tpl.count, data });
      }
    }
    return undefined;
  });
}

beforeEach(() => {
  useTempConfig();
  setLogLevel("error"); // expected tool errors log at info
});
afterEach(() => {
  restoreFetch();
});
afterAll(() => {
  cleanupTempDirs();
  setLogLevel("info");
});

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
      for (const [k, v] of Object.entries(t.inputSchema.shape)) expect({ k, d: (v as { description?: string }).description?.length ?? 0 }).not.toMatchObject({ d: 0 });
    }
  });
  test("schemas accept the documented examples", () => {
    expect(() => tool("rechtspraak_search").inputSchema.parse({ court: ["Rechtbank Amsterdam"], area: ["civiel recht"], date: "2026", summaryRegex: "ontruiming|huurachterstand", limit: 10 })).not.toThrow();
    expect(() => tool("rechtspraak_count").inputSchema.parse({ court: ["HR"], date: "2015..2025", groupBy: "year" })).not.toThrow();
    expect(() => tool("rechtspraak_ruling").inputSchema.parse({ ecli: ["ECLI:NL:HR:2024:1000"], part: "beslissing" })).not.toThrow();
    expect(() => tool("rechtspraak_values").inputSchema.parse({ list: "courts", filter: "amsterdam" })).not.toThrow();
    expect(() => tool("rechtspraak_count").inputSchema.parse({ groupBy: "jaar" })).toThrow();
  });
});

describe("rechtspraak_search", () => {
  test("resolves names, sends one request, returns uniform rows (TOON table)", async () => {
    const calls = routes();
    const out = await call("rechtspraak_search", { court: ["Rechtbank Amsterdam"], area: ["civiel recht"], date: "2025", limit: 5 });
    const searches = calls.filter((c) => c.url.includes("/uitspraken/zoeken"));
    expect(searches.length).toBe(1);
    const u = new URL(searches[0]?.url ?? "");
    expect(u.searchParams.getAll("creator")).toEqual(["http://standaarden.overheid.nl/owms/terms/Rechtbank_Amsterdam"]);
    expect(u.searchParams.getAll("subject")).toEqual(["http://psi.rechtspraak.nl/rechtsgebied#civielRecht"]);
    expect(u.searchParams.getAll("date")).toEqual(["2025-01-01", "2025-12-31"]);
    expect(u.searchParams.get("return")).toBe("DOC");
    expect(u.searchParams.get("sort")).toBe("DESC");
    expect(u.searchParams.get("max")).toBe("5");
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
    const calls = routes();
    await call("rechtspraak_search", { limit: 2 });
    await call("rechtspraak_search", { limit: 2 });
    expect(calls.filter((c) => c.url.includes("/uitspraken/zoeken")).length).toBe(1);
  });
  test("limit > 1000: the first page gives the total, the remaining pages are fetched up to it", async () => {
    const calls = routes({
      page: (u) => {
        const max = Number(u.searchParams.get("max"));
        const from = Number(u.searchParams.get("from") ?? 0);
        const n = Math.max(0, Math.min(max, 2200 - from));
        const entries = Array.from({ length: n }, (_, i) => `<entry><id>ECLI:NL:HR:2024:${from + i}</id><title>ECLI:NL:HR:2024:${from + i}, Hoge Raad, 01-01-2024, ${i}</title></entry>`);
        return `<feed><subtitle>Aantal gevonden ECLI's: 2200</subtitle>${entries.join("")}</feed>`;
      },
    });
    const out = await call("rechtspraak_search", { limit: 2500 });
    const pages = calls.filter((c) => c.url.includes("/uitspraken/zoeken")).map((c) => new URL(c.url).searchParams);
    expect(pages.map((p) => [p.get("max"), p.get("from")])).toEqual([
      ["1000", null],
      ["1000", "1000"],
      ["200", "2000"],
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
    const calls = routes({ page: () => fixture("feed-synthetic.xml") });
    const out = await call("rechtspraak_search", { summaryRegex: "ontruiming", limit: 1 });
    expect(new URL(calls.at(-1)?.url ?? "").searchParams.get("max")).toBe("1000");
    expect(out.uitspraken).toHaveLength(1);
    expect(out.uitspraken[0].ecli).toBe("ECLI:NL:RBAMS:2026:12150");
    expect(out).toMatchObject({ tekstfilter: "ontruiming", gescand: 1, volgende: 1 });
  });
  test("deleted entries: verwijderd column filled with null for the other rows", async () => {
    routes({ page: () => fixture("feed-synthetic.xml") });
    const out = await call("rechtspraak_search", { modified: "2026-12-01", limit: 3 });
    expect(out.uitspraken.map((r: { verwijderd: unknown }) => r.verwijderd)).toEqual([null, null, "ecli"]);
    expect(out.filters.gewijzigd).toBe("2026-12-01 t/m nu");
  });
  test("0 hits with text: counts without return=DOC and says so", async () => {
    const calls = routes({ counts: (u) => (u.searchParams.get("return") ? 0 : 42), page: () => countFeed(0) });
    const out = await call("rechtspraak_search", { court: ["TGZCTG"] });
    expect(out.totaal).toBe(0);
    expect(out.let).toMatch(/^42 ECLI's zonder tekst.*includeWithoutText: true/);
    expect(new URL(calls.at(-1)?.url ?? "").searchParams.get("return")).toBeNull();
  });
  test("withMetadata adds per-hit metadata via return=META (404 keeps the hit)", async () => {
    const calls = routes({
      page: () =>
        `<feed><subtitle>Aantal gevonden ECLI's: 2</subtitle><entry><id>ECLI:NL:HR:2024:1000</id><title>ECLI:NL:HR:2024:1000, Hoge Raad, 02-07-2024, 22/01514</title></entry><entry><id>ECLI:NL:HR:2024:9</id><title>ECLI:NL:HR:2024:9, Hoge Raad, 02-07-2024, 1</title></entry></feed>`,
    });
    const out = await call("rechtspraak_search", { limit: 2, withMetadata: true });
    expect(calls.filter((c) => c.url.includes("return=META")).length).toBe(2);
    expect(out.uitspraken[0]).toMatchObject({ procedures: ["Artikel 81 RO-zaken", "Cassatie"], relaties: ["Conclusie: ECLI:NL:PHR:2024:482"], vindplaatsen: ["RvdW 2024/724"] });
    expect(out.uitspraken[1]).toMatchObject({ ecli: "ECLI:NL:HR:2024:9", procedures: null, relaties: null });
  });
  test("input errors", async () => {
    routes();
    expect((await inputError(call("rechtspraak_search", { limit: 51, withMetadata: true }))).message).toMatch(/≤ 50/);
    expect((await inputError(call("rechtspraak_search", { date: "2024-13" }))).message).toMatch(/bad date/);
    expect((await inputError(call("rechtspraak_search", { date: "2025..2024" }))).message).toMatch(/reversed/);
    expect((await inputError(call("rechtspraak_search", { court: ["Nergenshuizen"] }))).message).toMatch(/unknown court/);
    expect((await inputError(call("rechtspraak_search", { area: ["huurrecht"] }))).hint).toMatch(/summaryRegex/);
  });
  test("summaryRegex is words|phrases, not a regex: evil patterns are literal and fast", async () => {
    routes({ page: () => fixture("feed-synthetic.xml") });
    const t = performance.now();
    const out = await call("rechtspraak_search", { summaryRegex: "(.|.)*Q", limit: 1, scanPages: 1 });
    expect(out.uitspraken).toEqual([]);
    const lit = await call("rechtspraak_search", { summaryRegex: "huurhuis in amsterdam-zuid|((a+))+$", limit: 1, scanPages: 1 });
    expect(lit.uitspraken[0].ecli).toBe("ECLI:NL:RBAMS:2026:12150");
    expect(performance.now() - t).toBeLessThan(1000);
  });
  test("summaryRegex with regex syntax and no hits: a note says it is no regex", async () => {
    routes({ page: () => fixture("feed-synthetic.xml") });
    for (const p of ["ontruim.*", "huur[0-9]", "^ontruiming$", "\\bontruiming", "(?i)ontruiming", "huur+"]) {
      const out = await call("rechtspraak_search", { summaryRegex: p, limit: 1, scanPages: 1 });
      expect(out.uitspraken).toEqual([]);
      expect(out.let, p).toMatch(/geen regex.*\|/);
    }
    const plain = await call("rechtspraak_search", { summaryRegex: "zzzonbekendwoord", limit: 1, scanPages: 1 });
    expect(plain.uitspraken).toEqual([]);
    expect(plain.let ?? "").not.toMatch(/geen regex/);
    const hit = await call("rechtspraak_search", { summaryRegex: "ontruiming|a.*b", limit: 1, scanPages: 1 });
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
    routes({ page: bigPage });
    const out = await call("rechtspraak_search", { limit: 1000, offset: 100 });
    const shown = out.uitspraken.length as number;
    expect(shown).toBeLessThan(1000);
    expect(shown).toBeGreaterThan(100);
    expect(out.getoond).toBe(shown);
    expect(JSON.stringify(out).length).toBeLessThan(260_000);
    expect(out.volgende).toBe(100 + shown);
    expect(out.uitspraken[shown - 1].ecli).toBe(`ECLI:NL:HR:2024:${100 + shown - 1}`);
    expect(out.let).toMatch(/ingekort.*offset/);
    // with a phrase filter the hits are scattered: volgende = right after the last hit shown
    const re = await call("rechtspraak_search", { summaryRegex: "huur", limit: 600, scanPages: 2 });
    const n = re.uitspraken.length as number;
    expect(n).toBeLessThan(600);
    const last = re.uitspraken[n - 1].ecli as string;
    expect(re.volgende).toBe(Number(last.split(":").pop()) + 1);
    expect(re.let).toMatch(/ingekort/);
  });
});

describe("rechtspraak_count", () => {
  test("plain count: one max=0 request", async () => {
    const calls = routes({ counts: () => 873 });
    const out = await call("rechtspraak_count", { court: ["HR"], area: ["strafrecht"], date: "2024" });
    expect(out).toEqual({
      totaal: 873,
      filters: { instanties: ["Hoge Raad (HR)"], rechtsgebieden: ["Strafrecht (incl. subgebieden)"], uitspraakdatum: "2024-01-01 t/m 2024-12-31", alleenMetTekst: true },
    });
    expect(calls.filter((c) => c.url.includes("max=0")).length).toBe(1);
  });
  test("conclusie at the Hoge Raad switches to the Parket (PHR)", async () => {
    const calls = routes();
    const out = await call("rechtspraak_count", { court: ["HR"], type: "conclusie" });
    expect(out.filters.let).toMatch(/PHR/);
    expect(new URL(calls.at(-1)?.url ?? "").searchParams.getAll("creator")).toEqual(["http://standaarden.overheid.nl/owms/terms/Parket_bij_de_Hoge_Raad"]);
  });
  test("groupBy year: one request per year plus the total, in year order", async () => {
    const calls = routes({ counts: (u) => Number(u.searchParams.get("date")?.slice(0, 4)) - 2000 });
    const out = await call("rechtspraak_count", { court: ["HR"], date: "2022..2024", groupBy: "year" });
    expect(out.groepen).toEqual([
      { groep: "2022", aantal: 22 },
      { groep: "2023", aantal: 23 },
      { groep: "2024", aantal: 24 },
    ]);
    expect(out.totaal).toBe(22); // the total query's first date is 2022-01-01 in this mock
    expect(calls.filter((c) => c.url.includes("max=0")).length).toBe(4);
    expect(formatResult(out, "toon")).toContain("groepen[3]{groep,aantal}:");
  });
  test("groupBy area: sorted by count, overlap note, no court total for groupBy court", async () => {
    routes({ counts: (u) => (u.searchParams.get("subject")?.length ?? 0) });
    const out = await call("rechtspraak_count", { date: "2025", groupBy: "area" });
    expect(out.groepen).toHaveLength(4);
    expect(out.groepen[0].aantal).toBeGreaterThanOrEqual(out.groepen[3].aantal);
    expect(out.let).toMatch(/meerdere rechtsgebieden/);
    const byCourt = await call("rechtspraak_count", { court: ["gerechtshoven"], date: "2025", groupBy: "court" });
    expect(byCourt.groepen).toHaveLength(4);
    expect(byCourt.totaal).toBeUndefined();
  });
  test("too many groups is an input error before any count request", async () => {
    const calls = routes();
    expect((await inputError(call("rechtspraak_count", { date: "2015..2025", groupBy: "month" }))).message).toMatch(/more than 60/);
    expect(calls.filter((c) => c.url.includes("/uitspraken/")).length).toBe(0);
  });
});

describe("rechtspraak_ruling", () => {
  test("one ECLI → object with text truncated to chars", async () => {
    routes();
    const out = await call("rechtspraak_ruling", { ecli: ["ecli:nl:hr:2024:1000"], chars: 500 });
    expect(out).toMatchObject({ ecli: "ECLI:NL:HR:2024:1000", instantie: "Hoge Raad", publicatiedatum: "2024-07-02", delen: ["procesverloop", "overwegingen", "beslissing"] });
    expect(out.tekens).toBeGreaterThan(1000);
    expect(out.tekst.length).toBeLessThan(510);
    expect(out.ingekort).toMatch(/chars: 0/);
    expect(out.tekst).not.toBeUndefined();
  });
  test("part beslissing, match fragments", async () => {
    routes();
    const part = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], part: "beslissing" });
    expect(part.deel).toBe("beslissing");
    expect(part.tekst).toContain("50 maanden");
    expect(part.ingekort).toBeUndefined();
    const frag = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], match: "gewezen door" });
    expect(frag.fragmenten.join("\n")).toContain("V. van den Brink");
    expect(frag.tekst).toBeUndefined();
  });
  test("several ECLIs → array; unknown → {ecli, fout}; metaOnly reuses the cached full document", async () => {
    const calls = routes();
    const out = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000", "ECLI:NL:HR:1900:99999"] });
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual({ ecli: "ECLI:NL:HR:1900:99999", fout: "niet gevonden" });
    const before = calls.length;
    const meta = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], metaOnly: true });
    expect(calls.length).toBe(before);
    expect(meta.tekst).toBeUndefined();
    expect(meta.datum).toBe("2024-07-02");
  });
  test("comma/space separated ECLIs in one string (CLI), duplicates dropped", async () => {
    const calls = routes();
    await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000, ECLI:NL:HR:2024:1000"], metaOnly: true });
    expect(calls.filter((c) => c.url.includes("/uitspraken/content")).length).toBe(1);
  });
  test("match is words|phrases, not a regex: an evil pattern returns fast", async () => {
    routes();
    const t = performance.now();
    const out = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:1000"], match: "((a+))+$|(.|.)*Q" });
    expect(out.fragmenten).toEqual([]);
    expect(performance.now() - t).toBeLessThan(1000);
  });
  test("match with regex syntax and no fragments: a note says it is no regex", async () => {
    routes();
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
    mockFetch((u) => {
      const id = u.searchParams.get("id") ?? "";
      return xml(
        `<open-rechtspraak><rdf:RDF><rdf:Description><dcterms:identifier>${id}</dcterms:identifier><dcterms:type>Uitspraak</dcterms:type></rdf:Description></rdf:RDF><uitspraak>${body}</uitspraak></open-rechtspraak>`,
      );
    });
    const eclis = Array.from({ length: 3 }, (_, i) => `ECLI:NL:HR:2024:${i + 1}`);
    const out = await call("rechtspraak_ruling", { ecli: eclis, chars: 0 });
    expect(out).toHaveLength(3);
    expect(JSON.stringify(out).length).toBeLessThan(260_000);
    expect(out[0].tekst.length).toBe(out[0].tekens);
    expect(out[0].ingekort).toBeUndefined();
    expect(out[2].ecli).toBe("ECLI:NL:HR:2024:3");
    expect(out[2].tekens).toBeGreaterThan(100_000);
    expect(out[2].ingekort).toMatch(/250 KB.*part|match/);
    const one = await call("rechtspraak_ruling", { ecli: ["ECLI:NL:HR:2024:9"], chars: 0 });
    expect(one.tekst.length).toBe(one.tekens); // one ruling of 120 000 characters fits
  });
  test("input errors", async () => {
    routes();
    expect((await inputError(call("rechtspraak_ruling", { ecli: ["NL:HR:2024:1"] }))).message).toMatch(/not an ECLI/);
    const many = Array.from({ length: 51 }, (_, i) => `ECLI:NL:HR:2024:${i + 1}`);
    expect((await inputError(call("rechtspraak_ruling", { ecli: many }))).message).toMatch(/max 50/);
  });
});

describe("rechtspraak_chain", () => {
  test("follows relations both ways, oldest first, unpublished links marked", async () => {
    routes();
    const out = await call("rechtspraak_chain", { ecli: "ECLI:NL:HR:2024:1000" });
    expect(out.start).toBe("ECLI:NL:HR:2024:1000");
    expect(out.documenten.map((d: { ecli: string }) => d.ecli)).toEqual(["ECLI:NL:GHAMS:2022:1", "ECLI:NL:PHR:2024:482", "ECLI:NL:HR:2024:1000"]);
    expect(out.documenten[0]).toMatchObject({ fout: "niet gepubliceerd / niet gevonden", datum: null });
    expect(out.documenten[2]).toMatchObject({ type: "Uitspraak", fout: null, relaties: [{ ecli: "ECLI:NL:PHR:2024:482", soort: "conclusie", aanleg: "eerdereAanleg", gevolg: null }] });
    expect(out.let).toBeUndefined();
  });
  test("max stops the walk and says so", async () => {
    routes();
    const out = await call("rechtspraak_chain", { ecli: "ECLI:NL:HR:2024:1000", max: 1 });
    expect(out.documenten).toHaveLength(1);
    expect(out.let).toMatch(/gestopt na 1/);
  });
});

describe("judges (openrechtspraak.nl)", () => {
  test("rechtspraak_judges", async () => {
    const calls = routes();
    const out = await call("rechtspraak_judges", { name: "V. van den Brink" });
    expect(out).toMatchObject({ totaal: 1, getoond: 1, filters: { naam: "V. van den Brink", ookVertrokken: false } });
    expect(out.bron).toMatch(/openrechtspraak/);
    expect(out.rechters[0].functies.length).toBeGreaterThan(0);
    expect(new URL(calls[0]?.url ?? "").searchParams.get("former_judges")).toBeNull();
    expect(formatResult(out, "toon")).toContain("functies[");
    await inputError(call("rechtspraak_judges", { name: "08b86c0c-55de-494f-8c99-082a1cd42d7b" }));
  });
  test("rechtspraak_judge_rulings: name → one judge → pages fetched in parallel", async () => {
    const calls = routes();
    const out = await call("rechtspraak_judge_rulings", { judge: "V. van den Brink", limit: 250 });
    expect(out).toMatchObject({ id: "08b86c0c-55de-494f-8c99-082a1cd42d7b", totaal: 2345, getoond: 250, volgende: 250 });
    expect(out.rechter).toContain("van den Brink");
    const pages = calls.filter((c) => c.url.includes("/verdicts")).map((c) => new URL(c.url).searchParams);
    expect(pages.map((p) => [p.get("offset"), p.get("limit")])).toEqual([
      ["0", "100"],
      ["100", "100"],
      ["200", "50"],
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
  test("an id skips the name lookup", async () => {
    const calls = routes();
    const out = await call("rechtspraak_judge_rulings", { judge: "08B86C0C-55DE-494F-8C99-082A1CD42D7B", limit: 2 });
    expect(out.rechter).toBeUndefined();
    expect(calls.every((c) => c.url.includes("/verdicts"))).toBe(true);
  });
  test("ambiguous and unknown names", async () => {
    routes();
    const amb = await inputError(call("rechtspraak_judge_rulings", { judge: "brink" }));
    expect(amb.message).toMatch(/matches 26 judges/);
    expect(amb.hint).toContain("0a7cf4c1-785b-48f7-b20d-3933fc59260a");
    expect((await inputError(call("rechtspraak_judge_rulings", { judge: "Niemand" }))).message).toMatch(/no judge found/);
  });
});

describe("rechtspraak_values, rechtspraak_info, rechtspraak_raw", () => {
  test("courts: current only by default, filter, TOON table", async () => {
    routes();
    const out = await call("rechtspraak_values", { list: "courts", filter: "Gerechtshof Amsterdam" });
    expect(out.instanties.map((i: { afkorting: string }) => i.afkorting)).toEqual(["GHAMS"]);
    expect(out.let).toMatch(/includeHistorical/);
    expect(formatResult(out, "toon")).toContain("instanties[1]{id,naam,afkorting,type,begin,eind}:");
    const all = await call("rechtspraak_values", { list: "courts", filter: "utrecht", includeHistorical: true });
    expect(all.instanties.some((i: { afkorting: string }) => i.afkorting === "RBUTR")).toBe(true);
  });
  test("areas and procedures", async () => {
    routes();
    expect(await call("rechtspraak_values", { list: "areas", filter: "vreemdelingen" })).toEqual([
      { id: "http://psi.rechtspraak.nl/rechtsgebied#bestuursrecht_vreemdelingenrecht", naam: "Vreemdelingenrecht", ouder: "Bestuursrecht" },
    ]);
    const proc = await call("rechtspraak_values", { list: "procedures", filter: "cassatie" });
    expect(proc.length).toBeGreaterThanOrEqual(2);
  });
  test("info: three counts", async () => {
    const calls = routes({ counts: (u) => (u.searchParams.get("type") ? 34_440 : u.searchParams.get("return") ? 983_929 : 3_815_358) });
    const out = await call("rechtspraak_info");
    expect(out).toMatchObject({ eclis_totaal: 3_815_358, met_tekst: 983_929, conclusies_met_tekst: 34_440 });
    expect(Object.keys(out.zoekfilters)).toContain("summaryRegex");
    expect(calls.length).toBe(3);
  });
  test("raw: truncated XML, only data.rechtspraak.nl", async () => {
    routes();
    const out = await call("rechtspraak_raw", { path: "/uitspraken/zoeken?max=5", chars: 100 });
    expect(out.url).toBe("https://data.rechtspraak.nl/uitspraken/zoeken?max=5");
    expect(out.xml.length).toBe(100);
    expect(out.tekens).toBeGreaterThan(100);
    expect(out.ingekort).toMatch(/chars: 0/);
    expect((await inputError(call("rechtspraak_raw", { path: "https://evil.example/x" }))).message).toMatch(/only paths on data.rechtspraak.nl/);
    // a protocol-relative path stays on the host (leading slashes are dropped)
    expect((await call("rechtspraak_raw", { path: "//uitspraken/zoeken?max=5" })).url).toBe("https://data.rechtspraak.nl/uitspraken/zoeken?max=5");
  });
  test("raw: chars 0 (or a huge chars) still stops at the ~250 KB output cap, with a hint to narrow", async () => {
    const big = `<feed>${"<entry>x</entry>".repeat(30_000)}</feed>`; // ~480 KB
    routes({ page: () => big });
    for (const chars of [0, 1_000_000]) {
      const out = await call("rechtspraak_raw", { path: "uitspraken/zoeken?max=1000", chars });
      expect(out.tekens).toBe(big.length);
      expect(out.xml.length).toBe(250_000);
      expect(out.xml).toBe(big.slice(0, 250_000));
      expect(out.ingekort).toBe(
        `eerste 250000 van ${big.length} tekens (uitvoer max ~250 KB): verklein met max= (zoeken), return=META (alleen metadata) of een specifiekere path`,
      );
    }
    // under the cap: chars 0 returns everything, without a note
    routes();
    const all = await call("rechtspraak_raw", { path: "uitspraken/zoeken?max=5", chars: 0 });
    expect(all.xml.length).toBe(all.tekens);
    expect(all.ingekort).toBeUndefined();
  });
});

describe("HTTP behaviour", () => {
  test(`the throttle spaces request starts (≤ ${REQUESTS_PER_SECOND}/s, service max 10/s)`, async () => {
    // A fake clock (Date.now and setTimeout, what the throttle schedules with) that jumps from timer to timer: each
    // request start is read off that clock, so the gaps are the throttle's own schedule. Wall-clock gaps also measured
    // how late a loaded machine fires timers (one late start shrinks the next gap) and failed now and then.
    jest.useFakeTimers();
    try {
      const times: number[] = [];
      mockFetch(() => {
        times.push(Date.now());
        return xml(countFeed(1));
      });
      const all = Promise.all(Array.from({ length: 5 }, (_, i) => getXml(`https://data.rechtspraak.nl/uitspraken/zoeken?max=0&from=${i}`)));
      for (let i = 0; i < 10; i++) {
        await settle(); // a released request reaches fetch before the clock moves on
        if (times.length === 5) break;
        jest.advanceTimersToNextTimer(); // the next throttle slot (the requests' 60 s timeouts come later)
      }
      expect(times).toHaveLength(5);
      await all;
      const gaps = times.slice(1).map((t, i) => t - (times[i] as number));
      for (const g of gaps) expect(g).toBeGreaterThanOrEqual(1000 / REQUESTS_PER_SECOND);
      expect(REQUESTS_PER_SECOND).toBeLessThan(10);
    } finally {
      jest.useRealTimers();
    }
  });
  test("HTTP 400 surfaces the service's validation message as an isError result", async () => {
    mockFetch(() => json({ title: "One or more validation errors occurred.", status: 400, errors: { Date: ["The value '2024-13-01' is not valid."] } }, 400));
    const res = await runTool(tool("rechtspraak_count"), { includeWithoutText: true });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/rechtspraak upstream error \(HTTP 400\): The value '2024-13-01' is not valid\./);
  });
  test("input errors become isError results with the hint", async () => {
    routes();
    const res = await runTool(tool("rechtspraak_search"), tool("rechtspraak_search").inputSchema.parse({ area: ["mededingingsrecht"] }));
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/ambiguous legal area[\s\S]*bestuursrecht_mededingingsrecht/);
  });
});
