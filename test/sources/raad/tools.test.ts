import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { source } from "../../../src/sources/raad/index.ts";
import { searchTool, sourcesTool } from "../../../src/sources/raad/tools.ts";
import { drive, json, runDriven, runTest, text, type Route } from "../../support/effect.ts";
import { fixture, fixtureText, raadRoute, searchCalls, viaRunner, type Obj } from "./support.ts";

const noRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 });
const errorBody = (name: string, status: number): Response => new Response(fixtureText(name), { status, headers: { "content-type": "application/json" } });
const emptySearch = { results: [], totalCount: 0, totalIsApproximate: false, reachableCount: 0, hasMore: false };

function decodes(tool: typeof searchTool | typeof sourcesTool, input: Record<string, unknown>): boolean {
  return Schema.decodeUnknownExit(tool.parameters as unknown as Schema.Codec<unknown, unknown>)(input)._tag === "Success";
}

async function search(input: Obj, route: Route = raadRoute()) {
  const out = await runDriven(noRetry(viaRunner(searchTool, input)), { route });
  return { ...out, data: out.isError ? ({} as Obj) : (JSON.parse(out.text) as Obj) };
}

async function sources(input: Obj, route: Route = raadRoute()) {
  const out = await runDriven(noRetry(viaRunner(sourcesTool, input)), { route });
  return { ...out, data: out.isError ? ({} as Obj) : (JSON.parse(out.text) as Obj) };
}

describe("raad source", () => {
  test("metadata: three read-only tools, no raw tool, the default deadline, CC0", () => {
    expect(source.id).toBe("raad");
    expect(source.name).toBe("Raadsinformatie (OpenBesluitvorming)");
    expect(source.licence).toBe("CC0 1.0");
    expect(source.defaultTtlSeconds).toBe(900);
    expect(source.tools.map((t) => t.name)).toEqual(["raad_search", "raad_document", "raad_sources"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.raw).toBeUndefined();
      // no route reaches a per-attempt timeout of 60 s or more (the 1.8 MB catalogue has 30 s)
      expect(t.deadlineSeconds).toBeUndefined();
    }
  });

  test("every parameter is described; descriptions stay short", () => {
    for (const t of source.tools) {
      const props = (inputJsonSchema(t.parameters) as { properties: Record<string, { description?: string }> }).properties;
      for (const [k, p] of Object.entries(props)) expect([`${t.name}.${k}`, Boolean(p.description)]).toEqual([`${t.name}.${k}`, true]);
      expect(t.description.length).toBeLessThan(800);
    }
  });

  test("the descriptions carry the gotchas that cause wrong calls", () => {
    expect(searchTool.description).toContain("bekendmakingen_search");
    expect(searchTool.description).toContain("tk_");
    expect(searchTool.description).toContain("not when written");
    expect(searchTool.description).toContain("sample, not a list");
    expect(sourcesTool.description).toContain("raad_search");
  });

  test("schemas accept the documented examples and refuse what they should", () => {
    expect(decodes(searchTool, {})).toBe(true);
    expect(decodes(searchTool, { zoek: "warmtenet", organisatie: "Utrecht" })).toBe(true);
    expect(decodes(searchTool, { zoek: '"sociale huurwoningen"', organisatie: "provincie Utrecht", soort: "motie", van: "2026-01-01", tot: "2026-12-31", sorteer: "relevantie", limit: 100, offset: 40 })).toBe(true);
    expect(decodes(searchTool, { soort: "opname", zoek: "stikstof", organisatie: "GM0273" })).toBe(true);
    expect(decodes(searchTool, { soort: "agendapunt" })).toBe(false);
    expect(decodes(searchTool, { van: "2026-13-01" })).toBe(false);
    expect(decodes(searchTool, { van: "1-1-2026" })).toBe(false);
    expect(decodes(searchTool, { sorteer: "titel" })).toBe(false);
    expect(decodes(searchTool, { limit: 101 })).toBe(false);
    expect(decodes(searchTool, { offset: -1 })).toBe(false);
    expect(decodes(sourcesTool, {})).toBe(true);
    expect(decodes(sourcesTool, { organisatie: "Groningen", type: "provincie", status: "achter", limit: 400 })).toBe(true);
    expect(decodes(sourcesTool, { type: "ministerie" })).toBe(false);
    expect(decodes(sourcesTool, { status: "failing" })).toBe(false);
    expect(decodes(sourcesTool, { limit: 401 })).toBe(false);
  });
});

describe("raad_search", () => {
  test("a council and words: one search request, rows with a stable pdf link, the council's state, notes", async () => {
    const seen: URL[] = [];
    const out = await search({ zoek: "warmtenet", organisatie: "Utrecht" }, raadRoute(() => undefined, seen));
    expect(out.isError).toBe(false);
    const r = out.data;
    expect(searchCalls(seen)).toHaveLength(1);
    const url = searchCalls(seen)[0] as URL;
    expect(Object.fromEntries(url.searchParams)).toEqual({ query: "warmtenet", organization: "utrecht", sort: "date_desc", limit: "20" });
    expect(r.organisatie).toEqual({ key: "utrecht", naam: "Utrecht", type: "gemeente", status: "failing", laatsteImport: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(r).toMatchObject({ totaal: 981, totaalIsSchatting: true, meer: true, volgende: 20 });
    const rows = r.resultaten as Obj[];
    expect(rows).toHaveLength(5);
    expect(Object.keys(rows[0] as Obj)).toEqual(["id", "soort", "organisatie", "orgType", "datum", "titel", "fragment", "pagina", "paginas", "pdf"]);
    expect(rows[0]).toMatchObject({ soort: "document", orgType: "gemeente", datum: "2026-12-03", pagina: 9, paginas: 40 });
    expect(String(rows[0]?.pdf)).toBe("https://openbesluitvorming.nl/api/entities/document%3Aibabs%3Agemeente%3Autrecht%3Ac6a97ddf-4e5b-4dfd-b54b-7afaecfcdfd4/pdf");
    const notes = (r.notes as string[]).join("\n");
    expect(notes).toContain("provincie-utrecht");
    expect(notes).toContain("Imports are failing (last success 2026-12-10)");
    expect(notes).toContain("Page on with offset = volgende while meer is true");
    expect(r).not.toHaveProperty("bereikbaar");
    expect(notes).toContain("(here 40 of 220)");
    expect(String(r.bron)).toContain("openbesluitvorming.nl");
    expect(String(r.bron)).toContain("CC0");
  });

  test("the last reachable page of an estimated total says that more matches exist", async () => {
    const last = { ...(fixture("search-document.json") as Obj), hasMore: false };
    const out = await search({ zoek: "warmtenet", organisatie: "Utrecht", offset: 900 }, raadRoute((u) => (u.pathname === "/api/search" ? json(last) : undefined)));
    expect(out.data).toMatchObject({ meer: false });
    expect(out.data).not.toHaveProperty("volgende");
    const notes = (out.data.notes as string[]).join("\n");
    expect(notes).toContain("Paging ends here");
    expect(notes).not.toContain("while meer is true");
  });

  test("an empty page past the end is not reported as a council without hits", async () => {
    const out = await search({ zoek: "warmtenet", organisatie: "Utrecht", soort: "motie", offset: 2000 }, raadRoute((u) => (u.pathname === "/api/search" ? json({ ...emptySearch, totalCount: 981, totalIsApproximate: true }) : undefined)));
    const notes = (out.data.notes as string[]).join("\n");
    expect(notes).toContain("No hits from offset 2000 on");
    expect(notes).not.toContain("No hits in");
    expect(notes).not.toContain("may not register moties");
  });

  test("an exact total has no estimate note; a motion row has no fragment", async () => {
    const out = await search({ zoek: "woningbouw", organisatie: "Houten", soort: "motie", limit: 4 });
    const r = out.data;
    expect(r).toMatchObject({ totaal: 25, totaalIsSchatting: false, meer: true, volgende: 4 });
    expect((r.resultaten as Obj[]).every((x) => x.soort === "motie" && x.fragment === null)).toBe(true);
    expect((r.notes as string[] | undefined ?? []).join("\n")).not.toContain("estimate");
  });

  test("opname: hits are meetings with the spoken fragment, and the note says how to find the moment", async () => {
    const out = await search({ zoek: "stikstof", organisatie: "Putten", soort: "opname" });
    const rows = out.data.resultaten as Obj[];
    expect(rows[0]).toMatchObject({ soort: "vergadering" });
    expect(String(rows[0]?.fragment)).toContain("stikstof");
    expect((out.data.notes as string[]).join("\n")).toContain("raad_document with zoek");
  });

  test("paging: offset goes through, volgende follows it, dates and sort are passed", async () => {
    const seen: URL[] = [];
    const out = await search({ zoek: "begroting", organisatie: "putten", van: "2026-01-01", tot: "2026-06-30", sorteer: "oud", limit: 10, offset: 30 }, raadRoute(() => undefined, seen));
    expect(Object.fromEntries((searchCalls(seen)[0] as URL).searchParams)).toEqual({ query: "begroting", organization: "putten", sort: "date_asc", dateFrom: "2026-01-01", dateTo: "2026-06-30", offset: "30", limit: "10" });
    expect(out.data.volgende).toBe(40);
  });

  test("without organisatie only the search runs: no sources or status request", async () => {
    const seen: URL[] = [];
    const out = await search({ zoek: "warmtenet" }, raadRoute(() => undefined, seen));
    expect(out.isError).toBe(false);
    expect(seen.map((u) => u.pathname)).toEqual(["/api/search"]);
    expect(out.data.organisatie).toBeUndefined();
  });

  test("organisatie alone browses the council", async () => {
    const seen: URL[] = [];
    await search({ organisatie: "Landgraaf" }, raadRoute(() => undefined, seen));
    expect((searchCalls(seen)[0] as URL).searchParams.has("query")).toBe(false);
    expect((searchCalls(seen)[0] as URL).searchParams.get("organization")).toBe("landgraaf");
  });

  test.each([
    ["Landgraaf", "Also matches: Landgraaf (iBabs)", undefined],
    ["Weesp", "merged on 2022-03-24 into Amsterdam; later material: organisatie amsterdam", undefined],
    ["Aa en Hunze", "No longer imported; older material only.", undefined],
    ["Groningen", "provincie_groningen", undefined],
  ])("the council note for %s", async (organisatie, expected) => {
    const out = await search({ zoek: "x", organisatie });
    expect((out.data.notes as string[]).join("\n")).toContain(expected);
  });

  test("a council that imports now has no state note", async () => {
    const out = await search({ zoek: "x", organisatie: "waterschap Limburg" });
    const notes = (out.data.notes as string[] | undefined) ?? [];
    expect(notes.join("\n")).not.toContain("Imports");
    expect(out.data.organisatie).toMatchObject({ key: "waterschap_limburg", status: "ok" });
  });

  test("no hits in a council: where to look, no extra request", async () => {
    const seen: URL[] = [];
    const out = await search({ zoek: "iets", organisatie: "Houten" }, raadRoute((u) => (u.pathname === "/api/search" ? json(emptySearch) : undefined), seen));
    expect(out.data.resultaten).toEqual([]);
    expect(out.data.volgende).toBeUndefined();
    const notes = (out.data.notes as string[]).join("\n");
    expect(notes).toContain("No hits in Houten");
    expect(notes).toContain("bekendmakingen_search");
    expect(seen.map((u) => u.pathname).sort()).toEqual(["/api/search", "/api/sources", "/api/status"]);
  });

  test("no hits in any council: not every council takes part; an offset past the end does not say so", async () => {
    const empty = raadRoute((u) => (u.pathname === "/api/search" ? json(emptySearch) : undefined));
    const notes = async (i: Obj) => (((await search(i, empty)).data.notes as string[] | undefined) ?? []).join("\n");
    expect(await notes({ zoek: "xylofoonbeleid" })).toContain("Not every council takes part");
    expect(await notes({ zoek: "xylofoonbeleid", offset: 40 })).not.toContain("Not every council");
    expect(await notes({ zoek: "xylofoonbeleid", organisatie: "Houten" })).not.toContain("Not every council");
  });

  test("no motie hits: the council may not register moties", async () => {
    const out = await search({ zoek: "stikstof", organisatie: "Groningen", soort: "motie" }, raadRoute((u) => (u.pathname === "/api/search" ? json(emptySearch) : undefined)));
    const notes = (out.data.notes as string[]).join("\n");
    expect(notes).toContain("may not register moties separately");
    expect(notes).toContain("'motie' in zoek");
  });

  test.each([
    ["a proximity query", { zoek: '"motie vreemd"~5' }, "proximity"],
    ["a phrase of more than five words", { zoek: '"motie vreemd aan de orde van de dag"' }, "at most 5"],
    ["neither zoek nor organisatie", {}, "give zoek or organisatie"],
    ["van after tot", { zoek: "x", van: "2026-12-31", tot: "2026-01-01" }, "is after tot"],
  ])("%s is refused before any request", async (_n, input, message) => {
    const seen: URL[] = [];
    const out = await search(input, raadRoute(() => undefined, seen));
    expect(out.isError).toBe(true);
    expect(out.text).toContain(message);
    expect(seen).toHaveLength(0);
  });

  test("an unknown council: the closest ones, no search request", async () => {
    const seen: URL[] = [];
    const out = await search({ zoek: "x", organisatie: "Utrechtt" }, raadRoute(() => undefined, seen));
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Utrecht (utrecht)");
    expect(searchCalls(seen)).toHaveLength(0);
  });

  test("a status list that does not answer is no failure: the council resolves, its state is null", async () => {
    const out = await search({ zoek: "x", organisatie: "Utrecht" }, raadRoute((u) => (u.pathname === "/api/status" ? text("down", 500) : undefined)));
    expect(out.isError).toBe(false);
    expect(out.data.organisatie).toMatchObject({ key: "utrecht", status: null, laatsteImport: null });
  });

  test("400 unknown_organization from upstream: an input error with the fix", async () => {
    const out = await search({ zoek: "x", organisatie: "utrecht" }, raadRoute((u) => (u.pathname === "/api/search" ? errorBody("error-unknown-organization.json", 400) : undefined)));
    expect(out.isError).toBe(true);
    expect(out.text).toContain("not a source key");
    expect(out.text).toContain("raad_sources");
  });

  test("503 search_busy: no retry, the hint says to drop the quotes", async () => {
    const seen: URL[] = [];
    const out = await search({ zoek: '"warmtenet utrecht"' }, raadRoute((u) => (u.pathname === "/api/search" ? errorBody("error-search-busy.json", 503) : undefined), seen));
    expect(out.isError).toBe(true);
    expect(out.text).toContain("without quotes");
    expect(searchCalls(seen)).toHaveLength(1);
  });

  test("504 search_timeout: no retry, the hint says fewer or rarer words", async () => {
    const seen: URL[] = [];
    const out = await runDriven(viaRunner(searchTool, { zoek: '"de van aan"' }), { route: raadRoute((u) => (u.pathname === "/api/search" ? errorBody("error-search-timeout.json", 504) : undefined), seen) });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("fewer or rarer words");
    // default settings (with retries) still ask once
    expect(searchCalls(seen)).toHaveLength(1);
  });

  test("opname over every council, 502: one request, the hint says to name a council; with a council a 502 stays a source failure", async () => {
    const seen: URL[] = [];
    const route = raadRoute((u) => (u.pathname === "/api/search" ? text("Bad Gateway", 502) : undefined), seen);
    const wide = await runDriven(viaRunner(searchTool, { zoek: "stikstof", soort: "opname" }), { route });
    expect(wide.isError).toBe(true);
    expect(wide.text).toContain("Name one council in organisatie");
    expect(searchCalls(seen)).toHaveLength(1);
    const one = await search({ zoek: "stikstof", soort: "opname", organisatie: "Houten" }, route);
    expect(one.isError).toBe(true);
    expect(one.text).toContain("502");
    expect(one.text).not.toContain("Name one council");
  });

  test.each([
    ["503 search_busy", {}, () => errorBody("error-search-busy.json", 503)],
    ["502 on transcripts of every council", { soort: "opname" }, () => text("Bad Gateway", 502)],
  ])("searches the API gives up on do not open the cutoff: the next search is still asked (%s)", async (_n, more, answer) => {
    let busy = true;
    const seen: URL[] = [];
    const route = raadRoute((u) => (u.pathname === "/api/search" && busy ? answer() : undefined), seen);
    const last = await runDriven(
      Effect.gen(function* () {
        for (let n = 0; n < 12; n++) yield* viaRunner(searchTool, { zoek: `"druk ${n}"`, ...more });
        busy = false;
        return yield* viaRunner(searchTool, { zoek: "warmtenet" });
      }),
      { route },
    );
    expect(last.isError).toBe(false);
    expect(searchCalls(seen)).toHaveLength(13);
  });

  test("search_busy with a stored answer under an hour old: that answer", async () => {
    let busy = false;
    const route = raadRoute((u) => (u.pathname === "/api/search" && busy ? errorBody("error-search-busy.json", 503) : undefined));
    const [first, second] = await runDriven(
      Effect.gen(function* () {
        const a = yield* viaRunner(searchTool, { zoek: '"warmtenet utrecht"' });
        yield* TestClock.adjust("20 minutes");
        busy = true;
        return [a, yield* viaRunner(searchTool, { zoek: '"warmtenet utrecht"' })] as const;
      }),
      { route },
    );
    expect(second.isError).toBe(false);
    expect(second.text).toBe(first.text);
    expect(JSON.stringify(second.stale)).toContain("phrase searches are busy right now");
  });

  test("500 is an error naming the source", async () => {
    const out = await search({ zoek: "x" }, raadRoute((u) => (u.pathname === "/api/search" ? text("down", 500) : undefined)));
    expect(out.isError).toBe(true);
    expect(out.text).toContain("raad");
    expect(out.text).toContain("500");
  });

  test("an error answer is not stored: the same search works once upstream recovers", async () => {
    let busy = true;
    const seen: URL[] = [];
    const route = raadRoute((u) => (u.pathname === "/api/search" && busy ? errorBody("error-search-busy.json", 503) : undefined), seen);
    const [first, second] = await runDriven(
      Effect.all([viaRunner(searchTool, { zoek: "warmtenet" }), Effect.sync(() => (busy = false)).pipe(Effect.flatMap(() => viaRunner(searchTool, { zoek: "warmtenet" })))], { concurrency: 1 }),
      { route },
    );
    expect(first.isError).toBe(true);
    expect(second.isError).toBe(false);
    expect(searchCalls(seen)).toHaveLength(2);
  });

  test("the same search again is served from the cache; the stored copy answers when the source fails later", async () => {
    let down = false;
    const seen: URL[] = [];
    const route = raadRoute((u) => (u.pathname === "/api/search" && down ? text("down", 500) : undefined), seen);
    const result = await runDriven(
      noRetry(
        Effect.gen(function* () {
          const first = yield* viaRunner(searchTool, { zoek: "warmtenet" });
          const again = yield* viaRunner(searchTool, { zoek: "warmtenet" });
          yield* TestClock.adjust("20 minutes");
          down = true;
          const stale = yield* viaRunner(searchTool, { zoek: "warmtenet" });
          yield* TestClock.adjust("2 hours");
          const gone = yield* viaRunner(searchTool, { zoek: "warmtenet" });
          return { first, again, stale, gone };
        }),
      ),
      { route },
    );
    expect(result.again.text).toBe(result.first.text);
    expect(searchCalls(seen)).toHaveLength(3);
    expect(result.stale.isError).toBe(false);
    expect(result.stale.text).toBe(result.first.text);
    expect(result.stale.stale.length).toBeGreaterThan(0);
    // searches are stored for 1 hour at most: privacy removals must not outlive that
    expect(result.gone.isError).toBe(true);
  });

  test("the status list falls back to its stored copy for a day", async () => {
    let down = false;
    const route = raadRoute((u) => (u.pathname === "/api/status" && down ? text("down", 500) : undefined));
    const result = await runDriven(
      noRetry(
        Effect.gen(function* () {
          yield* viaRunner(searchTool, { zoek: "a", organisatie: "Utrecht" });
          yield* TestClock.adjust("3 hours");
          down = true;
          return yield* viaRunner(searchTool, { zoek: "b", organisatie: "Utrecht" });
        }),
      ),
      { route },
    );
    expect(result.isError).toBe(false);
    expect((JSON.parse(result.text) as Obj).organisatie).toMatchObject({ status: "failing" });
  });
});

test("no opname hits in a council: it may have no transcripts, and no note about hits that are not there", async () => {
  const out = await search({ zoek: "x", organisatie: "Houten", soort: "opname" }, raadRoute((u) => (u.pathname === "/api/search" ? json(emptySearch) : undefined)));
  const notes = (out.data.notes as string[]).join("\n");
  expect(notes).toContain("may have no transcribed recordings");
  expect(notes).not.toContain("Hits are meetings");
});

describe("raad_sources", () => {
  test("every council with its state, since when and the totals; rows are uniform", async () => {
    const { data } = await sources({});
    const rows = data.bronnen as Obj[];
    expect(data.aantal).toBe(19);
    expect(rows).toHaveLength(19);
    expect(new Set(rows.map((r) => Object.keys(r).join())).size).toBe(1);
    expect(Object.keys(rows[0] as Obj)).toEqual(["key", "naam", "type", "cbsCode", "leverancier", "status", "vanaf", "nieuwsteVergadering", "laatsteImport", "documenten", "volledigheid", "opgevolgdDoor"]);
    expect(data.perStatus).toEqual({ failing: 14, ok: 3, not_implemented: 1, discontinued: 1 });
    expect(rows.map((r) => r.key)).not.toContain("all_ibabs");
    const utrecht = rows.find((r) => r.key === "utrecht");
    expect(utrecht).toMatchObject({ naam: "Utrecht", type: "gemeente", cbsCode: "GM0344", vanaf: "1996-11-26", status: "failing" });
    expect(typeof utrecht?.documenten).toBe("number");
    expect(utrecht?.nieuwsteVergadering).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(rows.find((r) => r.key === "weesp")).toMatchObject({ status: "discontinued", opgevolgdDoor: "Amsterdam (amsterdam)", nieuwsteVergadering: "2022-07-12" });
    expect(rows.find((r) => r.key === "aa_en_hunze")).toMatchObject({ status: "not_implemented", vanaf: null });
    expect(rows.find((r) => r.key === "landgraaf")).toMatchObject({ status: "ok", volledigheid: 1, cbsCode: "GM0882" });
    const notes = (data.notes as string[]).join("\n");
    expect(notes).toContain("status failing = imports fail now");
    expect(notes).toContain("After laatsteImport");
    expect(notes).toContain("vanaf is the oldest dated item held");
  });

  test("the three requests run together and are cached: a second call asks for nothing", async () => {
    const seen: URL[] = [];
    const route = raadRoute(() => undefined, seen);
    await runDriven(Effect.all([viaRunner(sourcesTool, {}), viaRunner(sourcesTool, { type: "provincie" })], { concurrency: 1 }), { route });
    expect(seen.map((u) => u.pathname).sort()).toEqual(["/api/dcat", "/api/sources", "/api/status"]);
  });

  test.each([
    [{ type: "provincie" }, ["provincie-utrecht", "provincie_groningen", "provincie_limburg"]],
    [{ type: "waterschap" }, ["waterschap_limburg"]],
    [{ status: "gestopt" }, ["aa_en_hunze", "weesp"]],
    [{ status: "actueel" }, ["amsterdam_centrum", "landgraaf", "waterschap_limburg"]],
    [{ organisatie: "Groningen" }, ["groningen", "provincie_groningen"]],
    [{ organisatie: "provincie Groningen" }, ["provincie_groningen"]],
    [{ organisatie: "GM0363" }, ["amsterdam", "amsterdam_centrum", "amsterdam_noord", "amsterdam_weesp"]],
    [{ organisatie: "limburg", status: "actueel" }, ["waterschap_limburg"]],
    [{ organisatie: "nergens" }, []],
  ])("filter %j", async (input, keys) => {
    const { data } = await sources(input);
    expect((data.bronnen as Obj[]).map((r) => r.key).sort()).toEqual([...keys].sort());
    expect(data.aantal).toBe(keys.length);
  });

  test("no row for a name: the closest names and where else to look, no note about rows that are not there", async () => {
    const notes = ((await sources({ organisatie: "Utrechtt" })).data.notes as string[]).join("\n");
    expect(notes).toContain('No council found under the name "Utrechtt"');
    expect(notes).toContain("Utrecht (utrecht)");
    expect(notes).toContain("bekendmakingen_search");
    expect(notes).not.toContain("vanaf is the oldest");
    expect(notes).not.toContain("raad_sources");
  });

  test("no row for a code says code; a council left out by type or status is named with its state", async () => {
    const notes = async (input: Obj): Promise<string> => ((await sources(input)).data.notes as string[]).join("\n");
    expect(await notes({ organisatie: "gm9999" })).toContain("No council found with code GM9999. Not every council takes part.");
    // the status list has gemeente codes only: a provincie code says nothing about the provincie
    expect(await notes({ organisatie: "PV26" })).toBe("No council found with code PV26. Only gemeente codes (GM….) are known; give the name for a provincie or waterschap.");
    expect(await notes({ organisatie: "Weesp", status: "actueel" })).toBe("The name matches Stadsgebied Weesp (amsterdam_weesp, gemeente, failing), Weesp (weesp, gemeente, discontinued), but not with this type or status.");
    expect(await notes({ organisatie: "amsterdam", type: "provincie" })).toContain(" and 1 more, but not with");
  });

  test("limit cuts the rows, not the totals, and says so", async () => {
    const { data } = await sources({ limit: 3 });
    expect(data.bronnen).toHaveLength(3);
    expect(data.aantal).toBe(19);
    expect((data.perStatus as Record<string, number>).failing).toBe(14);
    expect((data.notes as string[]).join("\n")).toContain("Showing 3 of 19");
  });

  test("rows are sorted by name", async () => {
    const { data } = await sources({});
    const names = (data.bronnen as Obj[]).map((r) => String(r.naam));
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  test("the catalogue (dcat) failing degrades: no vanaf, a fout field, the rest valid", async () => {
    const { isError, data } = await sources({ organisatie: "Utrecht" }, raadRoute((u) => (u.pathname === "/api/dcat" ? text("down", 500) : undefined)));
    expect(isError).toBe(false);
    expect(String(data.fout)).toContain("vanaf unavailable");
    expect((data.bronnen as Obj[]).every((r) => r.vanaf === null)).toBe(true);
    expect((data.bronnen as Obj[]).map((r) => r.key).sort()).toEqual(["provincie-utrecht", "utrecht"]);
    expect((data.notes as string[]).join("\n")).not.toContain("vanaf is the oldest");
  });

  test("without the failure there is no fout", async () => {
    expect((await sources({})).data.fout).toBeUndefined();
  });

  test("the status list failing is a failure: the states are the point", async () => {
    const out = await sources({}, raadRoute((u) => (u.pathname === "/api/status" ? text("down", 500) : undefined)));
    expect(out.isError).toBe(true);
    expect(out.text).toContain("raad");
  });

  test("the sources list is stored for a day, the status list for an hour", async () => {
    const calls = { sources: 0, status: 0 };
    const route = raadRoute((u) => {
      if (u.pathname === "/api/sources") calls.sources++;
      if (u.pathname === "/api/status") calls.status++;
      return undefined;
    });
    await runDriven(
      Effect.gen(function* () {
        yield* viaRunner(sourcesTool, {});
        yield* TestClock.adjust("2 hours");
        yield* viaRunner(sourcesTool, {});
      }),
      { route },
    );
    expect(calls).toEqual({ sources: 1, status: 2 });
  });

  test("every key the tool shows is one raad_search accepts, unchanged", async () => {
    const seen: URL[] = [];
    const route = raadRoute(() => undefined, seen);
    const keys = await runDriven(
      Effect.gen(function* () {
        const shown = (JSON.parse((yield* viaRunner(sourcesTool, {})).text) as { bronnen: { key: string }[] }).bronnen.map((r) => r.key);
        for (const organisatie of shown) yield* viaRunner(searchTool, { organisatie });
        return shown;
      }),
      { route },
    );
    expect(keys).toHaveLength(19);
    expect(searchCalls(seen).map((u) => u.searchParams.get("organization"))).toEqual(keys);
  });
});

describe("MCP round trip", () => {
  function viaMcp(route: Route, name: string, input: Record<string, unknown>) {
    return runTest(
      drive(
        Effect.gen(function* () {
          const config = yield* AppConfig;
          const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
          const listed = yield* client.listTools({});
          const result = yield* client.callTool({ name, arguments: input });
          return { names: listed.tools.map((t) => t.name), result };
        }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 })),
      ),
      { route, clock: "test" },
    );
  }
  const textOf = (r: { content: readonly { type: string; text?: string }[] }): string => r.content.map((c) => c.text ?? "").join("\n");

  test("search answers as TOON rows with the attribution", async () => {
    const { names, result } = await viaMcp(raadRoute(), "raad_search", { zoek: "warmtenet", organisatie: "Utrecht" });
    expect(names).toEqual(["raad_search", "raad_document", "raad_sources"]);
    expect(result.isError).toBeFalsy();
    const out = textOf(result as never);
    expect(out).toContain("c6a97ddf-4e5b-4dfd-b54b-7afaecfcdfd4");
    expect(out).toContain("openbesluitvorming.nl");
  });

  test("sources answers", async () => {
    const { result } = await viaMcp(raadRoute(), "raad_sources", { organisatie: "Groningen" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result as never)).toContain("provincie_groningen");
  });

  test("a refused query and an upstream error are isError results", async () => {
    const refused = await viaMcp(raadRoute(), "raad_search", { zoek: '"a b"~3' });
    expect(refused.result.isError).toBe(true);
    const down = await viaMcp(() => json({}, 500), "raad_search", { zoek: "x" });
    expect(down.result.isError).toBe(true);
    expect(textOf(down.result as never)).toContain("raad");
  });
});
