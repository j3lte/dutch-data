import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { source } from "../../../src/sources/algoritmes/index.ts";
import { drive, json, runTest, runTestExit, world, type Route } from "../../support/effect.ts";
import { algRoute, call, callE, DETAIL, FACETS, FACETS_VERKEER, FUZZY, SEARCH, tool, viaRunner, type Obj, type Seen } from "./helpers.ts";

const search = tool("algoritmes_search");
const detail = tool("algoritmes_detail");

function decodes(t: typeof search, input: Obj): boolean {
  return Schema.decodeUnknownExit(t.parameters as unknown as Schema.Codec<unknown, unknown>)(input)._tag === "Success";
}

const NONE = { results: [], total_count: 0, filter_data: {} };

/** `input` twice through the runner, with upstream down (500) from after the first answer; `pause` passes in between. */
async function staleRun(t: typeof search, input: Obj, pause: "2 hours" | "2 days" | "20 minutes") {
  let down = false;
  const ok = algRoute();
  const route: Route = (u, c) => (down ? json({}, 500) : ok(u, c));
  return await runTest(
    drive(
      Effect.gen(function* () {
        const fresh = yield* viaRunner(t, input);
        const before = world().calls.length;
        down = true;
        yield* TestClock.adjust(pause);
        return { fresh, later: yield* viaRunner(t, input), refetches: world().calls.length - before };
      }),
    ),
    { route, clock: "test" },
  );
}

function expectStale(r: Awaited<ReturnType<typeof staleRun>>): void {
  expect(r.refetches).toBeGreaterThan(0); // the entry had expired: upstream was asked again and failed
  expect(r.fresh.stale).toEqual([]);
  expect(r.later.isError).toBe(false);
  expect(r.later.text).toBe(r.fresh.text);
  expect(r.later.stale).toHaveLength(1);
}

/** Everything the search body carries beyond page and limit. */
function filtersOf(body: Obj): Obj {
  const { page: _p, limit: _l, ...rest } = body;
  return rest;
}

describe("source", () => {
  test("metadata: two read-only tools, no raw tool, the default deadline", () => {
    expect(source.id).toBe("algoritmes");
    expect(source.name).toBe("Algoritmeregister (government algorithms)");
    expect(source.homepage).toBe("https://algoritmes.overheid.nl");
    expect(source.licence).toContain("Free reuse");
    expect(source.defaultTtlSeconds).toBe(3_600);
    expect(source.cacheMaxMb).toBe(20);
    expect(source.tools.map((t) => t.name)).toEqual(["algoritmes_search", "algoritmes_detail"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.raw).toBeUndefined();
      expect(t.deadlineSeconds).toBeUndefined();
    }
  });

  test("every parameter is described; descriptions stay short and say what a client without the skill needs", () => {
    for (const t of source.tools) {
      const props = (inputJsonSchema(t.parameters) as { properties: Record<string, { description?: string }> }).properties;
      for (const [k, p] of Object.entries(props)) expect([`${t.name}.${k}`, Boolean(p.description)]).toEqual([`${t.name}.${k}`, true]);
      expect(t.description.length).toBeLessThan(460);
    }
    for (const w of ["full text", "organisatie", "newest", "lars", "url"]) expect(search.description).toContain(w);
    const props = (inputJsonSchema(search.parameters) as { properties: Record<string, { description?: string }> }).properties;
    expect(props.organisatie?.description).toContain("gm0344");
    expect(props.ministerie?.description).toContain("related");
  });

  test("schemas accept the documented examples and refuse what they should", () => {
    expect(decodes(search, {})).toBe(true);
    expect(decodes(search, { zoek: "fraude", organisatie: "Belastingdienst", organisatietype: "gemeente", ministerie: "Financiën", categorie: "Verkeer", status: "In gebruik", publicatiecategorie: "Hoog-risico AI-systeem", impacttoets: "IAMA", leverancier: "Microsoft", limit: 100, pagina: 2 })).toBe(true);
    expect(decodes(search, { groepeerOp: "organisatietype", top: 400 })).toBe(true);
    expect(decodes(search, { groepeerOp: "titel" })).toBe(false);
    expect(decodes(search, { status: "gebruik" })).toBe(false);
    expect(decodes(search, { top: 401 }) || decodes(search, { limit: 101 })).toBe(false);
    expect(decodes(search, { pagina: 10_001 })).toBe(false);
    expect(decodes(search, { zoek: "x".repeat(1001) })).toBe(false);
    expect(decodes(detail as never, { lars: "91425951" })).toBe(true);
    expect(decodes(detail as never, { lars: "abc" })).toBe(false);
    expect(decodes(detail as never, { lars: "12" })).toBe(false);
  });
});

describe("algoritmes_search rows", () => {
  test("no filter: one POST with page 1 and limit 20; rows are uniform; the total is the register's", async () => {
    const { out, seen } = await call("algoritmes_search", {});
    expect(seen.urls).toEqual(["POST /api/algoritme/NLD"]);
    expect(seen.bodies).toEqual([{ page: 1, limit: 20 }]);
    const rows = out.algoritmes as Obj[];
    expect(out).toMatchObject({ totaal: 84, pagina: 1, getoond: 2 });
    for (const r of rows) expect(Object.keys(r)).toEqual(Object.keys(rows[0] as Obj));
    expect(rows[1]).toMatchObject({ lars: "71964919", organisatie: "Gemeente Den Haag", publicatiecategorie: "Hoog-risico AI-systeem", url: "https://algoritmes.overheid.nl/nl/algoritme/71964919" });
    expect(JSON.stringify(out)).not.toContain("<p>");
  });

  test("every filter maps to its upstream key in the register's spelling", async () => {
    const { seen } = await call("algoritmes_search", { zoek: " fraude ", organisatietype: "Zelfstandig bestuursorgaan", ministerie: "financien", categorie: "verkeer", status: "In gebruik", publicatiecategorie: "Overige algoritmes", impacttoets: "iama", leverancier: "Microsoft", limit: 5, pagina: 3 });
    const filters = {
      searchtext: "fraude",
      organisationtype: "zelfstandig_bestuursorgaan",
      relatie_ministerie: "Financiën",
      category: "Verkeer",
      status: "In gebruik",
      publicationcategory: "Overige algoritmes",
      impact_assessment: "Impact Assessment Mensenrechten en Algoritmes (IAMA)",
      provider: "Microsoft",
    };
    expect(seen.bodies).toHaveLength(3);
    expect(seen.bodies[0]).toEqual({ page: 1, limit: 1 });
    expect(seen.bodies).toContainEqual({ page: 3, limit: 5, ...filters });
    expect(seen.bodies).toContainEqual({ page: 1, limit: 10, ...filters }); // the match check
  });

  test("an org id is sent lower-cased; name and sub-organisations come from the list, also when other filters are set", async () => {
    for (const extra of [{}, { groepeerOp: "status" }, { zoek: "fraude" }]) {
      const { out, seen } = await call("algoritmes_search", { organisatie: "MNRE1090", ...extra });
      expect(seen.bodies[1]).toMatchObject({ organisation: "mnre1090", include_children: true });
      expect(out.organisatie).toEqual({ naam: "Ministerie van Financiën", orgId: "mnre1090", inclusiefOnderdelen: true });
    }
  });

  test("an org id works without the list (down): no name, no claim that it is unknown", async () => {
    const { out } = await call("algoritmes_search", { organisatie: "gm0344" }, (b) => (b.organisation ? json(NONE) : json({}, 500)));
    expect(out.organisatie).toEqual({ naam: null, orgId: "gm0344" });
    expect(out.totaal).toBe(0);
    expect(JSON.stringify(out.notities)).not.toContain("No organisation");
  });

  test("an unknown org id is said to be unknown", async () => {
    const { out } = await call("algoritmes_search", { organisatie: "gm9999" }, (b) => (b.organisation ? json(NONE) : undefined));
    expect(out.organisatie).toEqual({ naam: null, orgId: "gm9999" });
    expect((out.notities as string[])[0]).toBe("No organisation in the register has id gm9999.");
  });

  test("a name of one type with another organisatietype: the empty answer says why", async () => {
    const { out } = await call("algoritmes_search", { organisatie: "Den Haag", organisatietype: "provincie" }, (b) => (b.organisation ? json(NONE) : undefined));
    expect((out.notities as string[])[0]).toContain('Nothing is both organisatie Gemeente Den Haag and organisatietype "provincie"');
    const more = await call("algoritmes_search", { organisatie: "Den Haag", organisatietype: "gemeente", zoek: "qqqzzz" }, (b) => (b.organisation ? json(NONE) : undefined));
    expect(JSON.stringify(more.out.notities)).not.toContain("organisatietype"); // zoek can be the cause
  });

  test("similar words instead of the search words: the first note says it is no evidence, for rows and for counts", async () => {
    const fuzzy = () => json(FUZZY);
    for (const extra of [{}, { groepeerOp: "organisatie" }]) {
      const { out, seen } = await call("algoritmes_search", { zoek: "risicoprofilering", ...extra }, fuzzy);
      expect(out.totaal).toBe(64);
      expect((out.notities as string[])[0]).toStartWith('NO EXACT MATCH for zoek "risicoprofilering"');
      expect(seen.bodies).toEqual([{ page: 1, limit: "groepeerOp" in extra ? 10 : 20, searchtext: "risicoprofilering" }]);
    }
    expect(JSON.stringify((await call("algoritmes_search", { zoek: "fraude" })).out.notities)).not.toContain("NO EXACT MATCH");
  });

  test("a small or later page of a text search takes verdict and total from the first records of page 1", async () => {
    // past the end upstream answers with a fallback: another total, sometimes records
    const upstream = (b: Obj) => (b.page === 1 ? undefined : json({ ...FUZZY, total_count: 89 }));
    const small = await call("algoritmes_search", { zoek: "fraude", limit: 2 }, upstream);
    expect(small.seen.bodies.map((b) => [b.page, b.limit]).sort()).toEqual([[1, 10], [1, 2]]);
    const past = await call("algoritmes_search", { zoek: "fraude", pagina: 99 }, upstream);
    expect(past.out).toMatchObject({ totaal: 84, getoond: 0, algoritmes: [] });
    expect((past.out.notities as string[])[0]).toBe("pagina 99 is past the last page.");
  });

  test("only the first ten records decide, so a bigger page gives the same verdict", async () => {
    const other = Array.from({ length: 20 }, (_, n) => ({ ...FUZZY.results?.[0], lars: String(n), name: n === 14 ? "qqqzzz" : "x" }));
    const { out } = await call("algoritmes_search", { zoek: "qqqzzz" }, () => json({ ...FUZZY, results: other }));
    expect((out.notities as string[])[0]).toContain("NO EXACT MATCH");
  });

  test("top without groepeerOp is pointed at limit", async () => {
    for (const top of [5, 25]) expect((await call("algoritmes_search", { top })).out.notities).toContain("top only limits the groups of groepeerOp; use limit for rows.");
    expect(JSON.stringify((await call("algoritmes_search", {})).out.notities)).not.toContain("top only");
  });

  test("a name is resolved against the cached facets: Utrecht is Gemeente Utrecht, with a note about Provincie Utrecht", async () => {
    const { out, seen } = await call("algoritmes_search", { organisatie: "Utrecht", zoek: "fraude" });
    expect(seen.bodies[0]).toEqual({ page: 1, limit: 1 });
    expect(filtersOf(seen.bodies[1] as Obj)).toEqual({ searchtext: "fraude", organisation: "gm0344", include_children: true });
    expect(out.organisatie).toEqual({ naam: "Gemeente Utrecht", orgId: "gm0344" });
    expect(JSON.stringify(out.notities)).toContain("Provincie Utrecht (pv26)");
  });

  test("organisatietype steers the name: provincie + Utrecht is pv26", async () => {
    const { out, seen } = await call("algoritmes_search", { organisatie: "Utrecht", organisatietype: "provincie" });
    expect(filtersOf(seen.bodies[1] as Obj)).toEqual({ organisationtype: "provincie", organisation: "pv26", include_children: true });
    expect((out.organisatie as Obj).naam).toBe("Provincie Utrecht");
  });

  test("an organisation with sub-organisations says so, and a ministry points at ministerie", async () => {
    const { out } = await call("algoritmes_search", { organisatie: "Ministerie van Financiën" }, (b) => (b.organisation ? json({ ...SEARCH, filter_data: FACETS.filter_data }) : undefined));
    expect(out.organisatie).toEqual({ naam: "Ministerie van Financiën", orgId: "mnre1090", inclusiefOnderdelen: true });
    expect(JSON.stringify(out.notities)).toContain("ministerie");
  });

  test("a name the register does not have: an empty answer with the nearest names that claims no absence, no search request", async () => {
    const { out, seen } = await call("algoritmes_search", { organisatie: "Zorgverzekeraar Groningen" });
    expect(seen.bodies).toEqual([{ page: 1, limit: 1 }]);
    expect(out.totaal).toBe(0);
    expect(out.algoritmes).toEqual([]);
    const notes = JSON.stringify(out.notities);
    expect(notes).toContain("may be registered under another name");
    expect(notes).toContain("Gemeente Groningen (gm0014, 15)");
    expect(notes).toContain("does not mean");
  });

  test("an ambiguous name is an input error with candidates", async () => {
    const exit = await runTestExit(drive(callE(search, { organisatie: "Utrecht", organisatietype: "waterschap" })), { route: algRoute(), clock: "test" });
    const text = JSON.stringify(exit);
    expect(text).toContain("matches 5 organisations");
    expect(text).toContain("gm0344");
  });

  test("notes: how many more and on which page, and the incompleteness caveat", async () => {
    const { out } = await call("algoritmes_search", { limit: 2, pagina: 1 });
    expect(out.notities).toEqual(["82 more: pagina 2", "The register is incomplete (registration is partly voluntary): no hit does not mean a body uses no algorithm."]);
    const last = await call("algoritmes_search", { limit: 2, pagina: 42 });
    expect(JSON.stringify(last.out.notities)).not.toContain("more");
  });

  test("bad filter values are input errors: impacttoets without a request, the others after one look at the live lists", async () => {
    for (const [input, bodies] of [
      [{ impacttoets: "xyz" }, []],
      [{ categorie: "auto" }, [{ page: 1, limit: 1 }]],
      [{ ministerie: "Defensie" }, [{ page: 1, limit: 1 }]],
      [{ organisatietype: "bedrijf" }, [{ page: 1, limit: 1 }]],
    ] as const) {
      const seen: Seen = { bodies: [], urls: [] };
      const exit = await runTestExit(drive(callE(search, input)), { route: algRoute(seen), clock: "test" });
      expect(JSON.stringify(exit)).toContain("ToolInputError");
      expect(seen.bodies).toEqual([...bodies]);
    }
  });

  test("a category the constants lack but the register uses is accepted", async () => {
    const live = { ...FACETS, filter_data: { ...FACETS.filter_data, category: [{ key: "Ruimtevaart", label: "Ruimtevaart", count: 1 }] } };
    const { seen } = await call("algoritmes_search", { categorie: "ruimtevaart" }, (b) => (Object.keys(b).length === 2 ? json(live) : undefined));
    expect(filtersOf(seen.bodies[1] as Obj)).toEqual({ category: "Ruimtevaart" });
  });

  test("a bad value while the live lists are down is still the input error", async () => {
    const exit = await runTestExit(drive(callE(search, { categorie: "auto" })), { route: () => json({}, 500), clock: "test" });
    expect(JSON.stringify(exit)).toContain("ToolInputError");
  });

  test("leverancier goes out in the register's most used spelling, for rows and for counts; the others are in the notes", async () => {
    for (const extra of [{}, { groepeerOp: "status" }]) {
      const { out, seen } = await call("algoritmes_search", { leverancier: "pinkroccade local government", ...extra });
      expect(seen.bodies.map((b) => b.provider)).toEqual([undefined, "PinkRoccade Local Government"]);
      expect(JSON.stringify(out.notities)).toContain("other spellings are separate values");
    }
  });

  test("the second identical call is served from cache; the same filters given in another order share it", async () => {
    const route = algRoute();
    const calls = await runTest(
      drive(
        Effect.gen(function* () {
          yield* callE(search, { zoek: "a", categorie: "Verkeer" });
          yield* callE(search, { categorie: "Verkeer", zoek: "a" });
          return world().calls.length;
        }),
      ),
      { route, clock: "test" },
    );
    expect(calls).toBe(1);
  });

  test("two name lookups share one facets request", async () => {
    const calls = await runTest(
      drive(
        Effect.gen(function* () {
          yield* callE(search, { organisatie: "Belastingdienst" });
          yield* callE(search, { organisatie: "Douane" });
          return world().calls.length;
        }),
      ),
      { route: algRoute(), clock: "test" },
    );
    expect(calls).toBe(3);
  });

  test("a failing upstream after the hour: the stored rows stand in, marked stale; within the hour nothing is asked", async () => {
    expectStale(await staleRun(search, { zoek: "fraude" }, "2 hours"));
    const within = await staleRun(search, { zoek: "fraude" }, "20 minutes");
    expect(within.refetches).toBe(0);
    expect(within.later.stale).toEqual([]);
  });

  test("a 500 is isError", async () => {
    const r = await runTest(drive(viaRunner(search, {})), { route: () => json({}, 500), clock: "test", env: {} });
    expect(r.isError).toBe(true);
  });
});

describe("algoritmes_search groepeerOp", () => {
  async function groups(input: Obj, handler?: (b: Obj) => Response | undefined) {
    const r = await call("algoritmes_search", { groepeerOp: "organisatietype", ...input }, handler);
    return { ...r, rows: r.out.groepen as Obj[], notes: JSON.stringify(r.out.notities) };
  }

  test("one request with limit 1; groups sorted by count then label, with key and label both", async () => {
    const { out, rows, seen } = await groups({ top: 25 });
    expect(seen.bodies).toEqual([{ page: 1, limit: 1 }]);
    expect(out.totaal).toBe(1718);
    expect(out.getoond).toBeUndefined();
    expect(out.groepeerOp).toBe("organisatietype");
    expect(rows[0]).toEqual({ waarde: "gemeente", label: "Gemeente", aantal: 1100 });
    expect(rows.map((r) => r.aantal)).toEqual([...rows.map((r) => r.aantal as number)].sort((a, b) => b - a));
    expect(rows.find((r) => r.waarde === "veiligheidsregio")).toEqual({ waarde: "veiligheidsregio", label: "Regionaal samenwerkingsorgaan", aantal: 66 });
    expect(out.algoritmes).toBeUndefined();
  });

  test("top cuts the groups and says how many are left", async () => {
    const { rows, notes } = await groups({ top: 3 });
    expect(rows).toHaveLength(3);
    expect(notes).toContain("11 more groups; raise top");
  });

  test("organisatie groups carry heeftOnderdelen; a parent's tree count overlaps and is said", async () => {
    const { rows, notes } = await groups({ groepeerOp: "organisatie", top: 4 });
    expect(rows[0]).toEqual({ waarde: "mnre1090", label: "Ministerie van Financiën", aantal: 150, heeftOnderdelen: true });
    expect(rows[1]).toMatchObject({ heeftOnderdelen: false });
    expect(notes).toContain("groups overlap");
  });

  test("a filtered dimension lists only the selected value, and the note says so", async () => {
    const only = (b: Obj) => (b.organisationtype ? json({ ...FACETS, total_count: 1100, filter_data: { ...(FACETS.filter_data as Obj), organisationtype: [{ label: "Gemeente", key: "gemeente", count: 1100, has_children: null }] } }) : undefined);
    const { rows, notes, seen } = await groups({ organisatietype: "gemeente" }, only);
    expect(rows).toEqual([{ waarde: "gemeente", label: "Gemeente", aantal: 1100 }]);
    expect(notes).toContain("Filtered by organisatietype");
    expect(seen.bodies).toEqual([{ page: 1, limit: 1, organisationtype: "gemeente" }]);
  });

  test("multi-valued fields (categorie, impacttoets) say the counts exceed totaal", async () => {
    for (const g of ["categorie", "impacttoets"]) expect((await groups({ groepeerOp: g })).notes).toContain("add up to more than totaal");
    expect((await groups({ groepeerOp: "status" })).notes).not.toContain("add up");
  });

  test("grouping by the filtered categorie: the other groups are explained as values of the same records", async () => {
    const { out, rows, notes } = await groups({ groepeerOp: "categorie", categorie: "Verkeer" }, () => json(FACETS_VERKEER));
    expect(out.totaal).toBe(108);
    expect(rows.length).toBeGreaterThan(1);
    expect(notes).toContain("values that these same records also have");
    expect(notes).not.toContain("only the selected value");
  });

  test("a supplier's waarde keeps its blanks and can be sent back as leverancier", async () => {
    const { rows } = await groups({ groepeerOp: "leverancier", top: 400 });
    const blank = rows.find((r) => r.waarde === "Microsoft ") as Obj;
    expect(blank).toEqual({ waarde: "Microsoft ", label: "Microsoft", aantal: 3 });
    const { seen } = await call("algoritmes_search", { leverancier: blank.waarde });
    expect(seen.bodies[1]?.provider).toBe("Microsoft ");
  });

  test("two groupings of one filter set are one request", async () => {
    const calls = await runTest(
      drive(
        Effect.gen(function* () {
          yield* callE(search, { groepeerOp: "status", zoek: "fraude" });
          yield* callE(search, { zoek: "fraude", groepeerOp: "categorie" });
          return world().calls.length;
        }),
      ),
      { route: algRoute(), clock: "test" },
    );
    expect(calls).toBe(1);
  });

  test("the overlap note shows only when a parent is among the shown groups", async () => {
    const child = { key: "a", label: "A", count: 9, has_children: false };
    const parent = { key: "b", label: "B", count: 5, has_children: true };
    const answer = () => json({ ...FACETS, filter_data: { organisation: [parent, child] } });
    expect((await groups({ groepeerOp: "organisatie", top: 1, status: "In gebruik" }, answer)).notes).not.toContain("groups overlap");
    expect((await groups({ groepeerOp: "organisatie", top: 2, status: "In gebruik" }, answer)).notes).toContain("groups overlap");
  });

  test("ministerie groups read relatie_ministerie; the group value is what the ministerie parameter takes", async () => {
    const { rows } = await groups({ groepeerOp: "ministerie", top: 12 });
    expect(rows.map((r) => r.waarde)).toContain("Sociale Zaken en Werkgelegenheid");
    expect(rows[0]).toEqual({ waarde: "Justitie en Veiligheid", label: "Ministerie van Justitie en Veiligheid", aantal: 76 });
  });

  test("an unknown organisation with groepeerOp: no groups, the same honest note", async () => {
    const { out } = await call("algoritmes_search", { groepeerOp: "status", organisatie: "Zorgverzekeraar Groningen" });
    expect(out.groepen).toEqual([]);
    expect(out.totaal).toBe(0);
  });

  test("a failing upstream after the hour: the stored groups stand in, marked stale", async () => {
    expectStale(await staleRun(search, { groepeerOp: "status", organisatie: "Belastingdienst" }, "2 hours"));
  });
});

describe("algoritmes_detail", () => {
  test("one GET; sections are text; the url is built", async () => {
    const { out, seen } = await call("algoritmes_detail", { lars: "91425951" });
    expect(seen.urls).toEqual(["GET /api/algoritme/NLD/91425951"]);
    expect(out).toMatchObject({ lars: "91425951", organisatie: "Dienst Toeslagen", url: "https://algoritmes.overheid.nl/nl/algoritme/91425951" });
    expect(String(out.risicobeheer)).not.toContain("<");
    expect(JSON.stringify(out).length).toBeLessThan(40_000);
    expect(DETAIL.lars).toBe("91425951");
  });

  test("an unknown LARS code is an input error pointing at the search; it is never cached", async () => {
    const route = algRoute();
    const [first, second, count] = await runTest(
      drive(
        Effect.gen(function* () {
          const a = yield* Effect.exit(callE(detail, { lars: "99999999" }));
          const b = yield* Effect.exit(callE(detail, { lars: "99999999" }));
          return [a, b, world().calls.length] as const;
        }),
      ),
      { route, clock: "test" },
    );
    expect(JSON.stringify(first)).toContain("no algorithm with LARS code 99999999");
    expect(JSON.stringify(first)).toContain("algoritmes_search");
    expect(JSON.stringify(second)).toContain("ToolInputError");
    expect(count).toBe(2);
    const r = await runTest(drive(viaRunner(detail, { lars: "99999999" })), { route, clock: "test" });
    expect(r.isError).toBe(true);
  });

  test("a failing upstream after the day: the stored record stands in, marked stale; after 2 hours nothing is asked", async () => {
    expectStale(await staleRun(detail, { lars: "91425951" }, "2 days"));
    expect((await staleRun(detail, { lars: "91425951" }, "2 hours")).refetches).toBe(0);
  });

  test("a 500 is isError", async () => {
    const r = await runTest(drive(viaRunner(detail, { lars: "91425951" })), { route: () => json({}, 500), clock: "test", env: {} });
    expect(r.isError).toBe(true);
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

  test("search answers as TOON with the rows", async () => {
    const { names, result } = await viaMcp(algRoute(), "algoritmes_search", { zoek: "fraude" });
    expect(names).toEqual(["algoritmes_search", "algoritmes_detail"]);
    expect(result.isError).toBeFalsy();
    expect(textOf(result as never)).toContain("91425951");
  });

  test("a guessed parameter name is refused", async () => {
    const { result } = await viaMcp(algRoute(), "algoritmes_search", { organisation: "x" });
    expect(result.isError).toBe(true);
  });

  test("detail of an unknown code is an isError result", async () => {
    const { result } = await viaMcp(algRoute(), "algoritmes_detail", { lars: "12345678" });
    expect(result.isError).toBe(true);
    expect(textOf(result as never)).toContain("algoritmes_search");
  });
});
