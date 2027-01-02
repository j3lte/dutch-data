import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { source } from "../../../src/sources/tenderned/index.ts";
import { tools } from "../../../src/sources/tenderned/tools.ts";
import { drive, json, runTest, runTestExit, text, world, type Route } from "../../support/effect.ts";
import { callE, emptyBody, fixture, fixtureText, listPage, tnRoute, viaRunner, type Obj } from "./helpers.ts";

function tool(name: string) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
}

/** Run a tool through the schema and handler on the fake TenderNed; returns the result and the list/count queries seen. */
async function call(name: string, input: Obj, route: Route) {
  const queries: string[] = [];
  const spy: Route = (u, c) => {
    queries.push(`${u.pathname.replace("/papi/tenderned-rs-tns/v2", "")}${u.search}`);
    return route(u, c);
  };
  const out = (await runTest(drive(callE(tool(name), input)), { route: spy, clock: "test" })) as Obj;
  return { out, queries };
}

async function failure(name: string, input: Obj, route: Route): Promise<string> {
  const exit = await runTestExit(drive(callE(tool(name), input)), { route, clock: "test" });
  return JSON.stringify(exit);
}

/** A buyers answer with these names (ids from 1) and `total` hits overall. */
function buyerPage(names: string[], total = names.length, from = 1): Obj {
  return { content: names.map((naam, i) => ({ aanbestedendedienstId: (from + i).toString(16).padStart(32, "0"), naam, vestigingsadres: { plaats: "X" } })), totalElements: total };
}

const UTRECHT = "bc92f1f7ef587563dcb1295f3d23420d";
const buyersUtrecht = () => json(fixture("buyers-utrecht.json"));
const baseRoute = tnRoute({
  "/publicaties": () => listPage(123_456),
  "/aanbestedendediensten": buyersUtrecht,
});

describe("source", () => {
  test("metadata, four read-only tools, no raw tool", () => {
    expect(source.id).toBe("tenderned");
    expect(source.licence).toContain("CC0");
    expect(source.defaultTtlSeconds).toBe(900);
    expect(source.cacheMaxMb).toBe(30);
    expect(source.tools.map((t) => t.name)).toEqual(["tenderned_search", "tenderned_tender", "tenderned_count", "tenderned_buyers"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.raw).toBeUndefined();
    }
  });
  test("every parameter is described", () => {
    for (const t of source.tools) {
      const props = (inputJsonSchema(t.parameters) as { properties: Record<string, { description?: string }> }).properties;
      for (const [k, p] of Object.entries(props)) expect([`${t.name}.${k}`, Boolean(p.description)]).toEqual([`${t.name}.${k}`, true]);
    }
  });
});

describe("tenderned_search", () => {
  test("rows are uniform; null closing date stays null; Amsterdam offsets (winter and summer)", async () => {
    const { out } = await call("tenderned_search", {}, baseRoute);
    const rows = out.aanbestedingen as Obj[];
    expect(out.totaal).toBe(123_456);
    expect(out.pagina).toBe(1);
    expect(rows).toHaveLength(5);
    for (const r of rows) expect(Object.keys(r)).toEqual(Object.keys(rows[0] as Obj));
    expect(rows[0]).toMatchObject({ publicatieId: "455035", typeCode: "AGO", sluitingsDatum: null, url: "https://www.tenderned.nl/aankondigingen/overzicht/455035" });
    expect(rows[2]?.sluitingsDatum).toBe("2027-02-05T23:59:59+01:00");
    expect(rows[3]?.sluitingsDatum).toMatch(/\+0[12]:00$/);
    expect(String((rows[0] as Obj).beschrijving).length).toBeLessThanOrEqual(301);
  });

  test("defaults: newest first, page 0, 20 rows", async () => {
    const { queries } = await call("tenderned_search", {}, baseRoute);
    expect(queries).toEqual(["/publicaties?page=0&size=20"]);
  });

  test("filters, a resolved buyer and the sort go into one list query", async () => {
    const { out, queries } = await call("tenderned_search", { opdrachtgever: ["Utrecht"], zoek: "app", cpv: ["72000000"], publicatieType: ["AAO"], limit: 5, pagina: 3 }, baseRoute);
    expect(queries[1]).toBe(`/publicaties?search=app&aanbestedendeDienstId=${UTRECHT}&publicatieType=AAO&cpvCodes=72000000-0&sort=tappublicatiedatum&page=2&size=5`);
    expect(out.opdrachtgevers).toEqual([{ id: UTRECHT, naam: "Gemeente Utrecht" }]);
  });

  test("relevantie needs zoek", async () => {
    expect(await failure("tenderned_search", { sortering: "relevantie" }, baseRoute)).toContain("zoek");
    const { queries } = await call("tenderned_search", { sortering: "relevantie", zoek: "x" }, baseRoute);
    expect(queries[0]).toContain("sort=relevantie");
  });

  test("a page beyond 100 is refused with what is reachable", async () => {
    expect(await failure("tenderned_search", { pagina: 101 }, baseRoute)).toContain("100");
  });

  test("a period before mid-2021, or without a start, carries the coverage note", async () => {
    for (const input of [{ van: "2015" }, { van: "2021-06" }, { tot: "2019" }, { tot: "2021-07-01" }]) {
      const { out } = await call("tenderned_search", input, baseRoute);
      expect(JSON.stringify(out.notes)).toContain("complete from about mid-2021 (2021-07-01)");
    }
    for (const input of [{ van: "2021-07" }, { tot: "2022" }, {}]) {
      const { out } = await call("tenderned_search", input, baseRoute);
      expect(JSON.stringify(out.notes)).not.toContain("mid-2021");
    }
  });

  test("descriptions have e-mail addresses and phone numbers masked, in rows and in the detail", async () => {
    const page = fixture<{ content: Obj[] }>("list.json");
    const dirty = "Vragen via jan@voorbeeld.test of 020-1234567 of +31 6 12345678 over het project.";
    const route = tnRoute({
      "/publicaties": () => json({ ...page, content: [{ ...(page.content[0] as Obj), opdrachtBeschrijving: dirty }], totalElements: 1 }),
      "/publicaties/454829": () => json({ ...fixture<Obj>("detail-454829.json"), opdrachtBeschrijving: dirty }),
      "/publicaties/454829/documenten": () => json(fixture("documenten-454829.json")),
      "/publicaties/454829/gerelateerd": () => json([]),
      "/publicaties/454829/html": () => json({ html: fixtureText("notice-eforms.html") }),
    });
    const row = ((await call("tenderned_search", {}, route)).out.aanbestedingen as Obj[])[0] as Obj;
    expect(row.beschrijving).toBe("Vragen via [e-mail] of [telefoon] of [telefoon] over het project.");
    const tender = (await call("tenderned_tender", { publicatieId: "454829" }, route)).out;
    expect(tender.beschrijving).toBe("Vragen via [e-mail] of [telefoon] of [telefoon] over het project.");
  });

  test("a 422 is a input error carrying TenderNed's message", async () => {
    const route = tnRoute({ "/publicaties": json({ message: "Invalid code XYZ" }, 422) });
    const r = await runTest(drive(viaRunner(tool("tenderned_search"), {})), { route, clock: "test" });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("Invalid code XYZ");
  });

  test("an empty 400 with buyer ids says the id is unknown", async () => {
    const route = tnRoute({ "/publicaties": emptyBody(400) });
    const r = await runTest(drive(viaRunner(tool("tenderned_search"), { opdrachtgever: ["a".repeat(32)] })), { route, clock: "test" });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("tenderned_buyers");
  });

  test("an empty 400 without buyer ids is a plain refusal", async () => {
    const route = tnRoute({ "/publicaties": emptyBody(400) });
    const r = await runTest(drive(viaRunner(tool("tenderned_search"), {})), { route, clock: "test" });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain("TenderNed refused the query");
    expect(JSON.stringify(r)).not.toContain("opdrachtgever ids");
  });

  test.each([400, 422])("a %d is never cached: the second call goes upstream again", async (status) => {
    const route = tnRoute({ "/publicaties": json({ message: "Invalid" }, status) });
    const calls = await runTest(
      drive(Effect.gen(function* () {
        yield* Effect.exit(callE(tool("tenderned_search"), {}));
        yield* Effect.exit(callE(tool("tenderned_search"), {}));
        return world().calls.length;
      })),
      { route, clock: "test" },
    );
    expect(calls).toBe(2);
  });

  test("a 500 is isError", async () => {
    const route = tnRoute({ "/publicaties": json({}, 500) });
    const r = await runTest(drive(viaRunner(tool("tenderned_search"), {})), { route, clock: "test", env: {} });
    expect(r.isError).toBe(true);
  });

  test("the second identical call is served from cache", async () => {
    const route = baseRoute;
    const calls = await runTest(
      drive(Effect.gen(function* () {
        yield* callE(tool("tenderned_search"), {});
        yield* callE(tool("tenderned_search"), {});
        return world().calls.length;
      })),
      { route, clock: "test" },
    );
    expect(calls).toBe(1);
  });
});

describe("tenderned_buyers", () => {
  test("exact name first, then Gemeente-prefixed; limit cuts", async () => {
    const { out } = await call("tenderned_buyers", { naam: "Utrecht", limit: 3 }, baseRoute);
    const rows = out.opdrachtgevers as Obj[];
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({ id: UTRECHT, naam: "Gemeente Utrecht", plaats: "UTRECHT" });
    expect(out.totaal).toBe(40);
    expect(out.notes).toEqual(["37 more; give a longer name"]);
    const all = (await call("tenderned_buyers", { naam: "Utrecht", limit: 100 }, baseRoute)).out;
    expect(all.notes).toBeUndefined();
  });
});

describe("buyer resolution in search", () => {
  test("a name every hit starts with counts all of them together and says so", async () => {
    const route = tnRoute({ "/publicaties": () => listPage(9), "/aanbestedendediensten": () => json(buyerPage(["Rijkswaterstaat Zee en Delta", "Rijkswaterstaat Noord"])) });
    const { out, queries } = await call("tenderned_search", { opdrachtgever: ["Rijkswaterstaat"] }, route);
    expect((out.opdrachtgevers as Obj[]).map((b) => b.naam)).toEqual(["Rijkswaterstaat Zee en Delta", "Rijkswaterstaat Noord"]);
    expect(JSON.stringify(out.notes)).toContain("matches 2 buyers, counted together");
    expect(queries[1]?.match(/aanbestedendeDienstId=/g)).toHaveLength(2);
  });

  test("a name only contained in other names is refused with candidates", async () => {
    const route = tnRoute({ "/publicaties": () => listPage(9), "/aanbestedendediensten": () => json(buyerPage(["Museum Den Bosch", "Gymnasium Den Bosch"])) });
    expect(await failure("tenderned_search", { opdrachtgever: ["Den Bosch"] }, route)).toContain("Gymnasium Den Bosch");
  });

  const denHaag = tnRoute({ "/publicaties": () => listPage(1), "/aanbestedendediensten": () => json(fixture("buyers-denhaag.json")) });

  test("a hex id passes through without a buyers request", async () => {
    const { queries } = await call("tenderned_search", { opdrachtgever: ["A".repeat(32)] }, denHaag);
    expect(queries.some((q) => q.startsWith("/aanbestedendediensten"))).toBe(false);
    expect(queries[0]).toContain(`aanbestedendeDienstId=${"a".repeat(32)}`);
  });

  test("Den Haag → Gemeente Den Haag", async () => {
    const { out } = await call("tenderned_search", { opdrachtgever: ["Den Haag"] }, denHaag);
    expect(out.opdrachtgevers).toEqual([{ id: "cc44ccc2ab433c2273525c98ab7ccc93", naam: "Gemeente Den Haag" }]);
  });

  test("no hits → input error", async () => {
    const none = tnRoute({ "/publicaties": () => listPage(1), "/aanbestedendediensten": () => json({ content: [], totalElements: 0 }) });
    expect(await failure("tenderned_search", { opdrachtgever: ["Nergens"] }, none)).toContain("no buyer named");
  });

  test("a name no hit starts with lists candidates", async () => {
    const msg = await failure("tenderned_search", { opdrachtgever: ["Haag"] }, denHaag);
    expect(msg).toContain("matches several");
  });
});

describe("tenderned_tender", () => {
  const route = tnRoute({
    "/publicaties/454829": () => json(fixture("detail-454829.json")),
    "/publicaties/454829/documenten": () => json(fixture("documenten-454829.json")),
    "/publicaties/454829/gerelateerd": () => json(fixture("gerelateerd-454866.json")),
    "/publicaties/454829/html": () => json({ html: fixtureText("notice-eforms.html") }),
  });

  test("shape: flattened fields, cpv, documents with absolute links, winners and amounts", async () => {
    const { out } = await call("tenderned_tender", { publicatieId: "454829" }, route);
    expect(out).toMatchObject({ publicatieId: "454829", typeCode: "AAO", niveauCode: "EU", procedureCode: "CCD", gegund: false });
    expect((out.cpv as Obj[])[0]).toEqual({ code: "45210000", omschrijving: "Bouwen van gebouwen", hoofd: true });
    expect(out.trefwoorden).toEqual(["Realisatie", "VO-school", "Sporthal", "Fietsenstalling"]);
    expect(String(out.pdf)).toStartWith("https://www.tenderned.nl/");
    expect(out.documentenTotaal).toBe(3);
    expect(JSON.stringify(out.documenten)).not.toContain('"/papi');
    expect(out.winnaars).toEqual([{ naam: "UH B.V.", perceel: "LOT-0000" }]);
    expect((out.bedragen as Obj[]).length).toBeGreaterThan(0);
    expect(out.tekst).toBeUndefined();
    expect(out.fout).toBeUndefined();
    expect((out.gerelateerd as Obj[])[0]?.publicatieId).toBe("436615");
  });

  test("an answer without its list of documents says that they are not known", async () => {
    const without = (u: URL, c: Parameters<typeof route>[1]) => (u.pathname.endsWith("/documenten") ? json({ links: {} }) : route(u, c));
    const { out } = await call("tenderned_tender", { publicatieId: "454829" }, without);
    expect(out).toMatchObject({ documenten: null, documentenTotaal: null });
  });

  test("the public URL works as id", async () => {
    const { out } = await call("tenderned_tender", { publicatieId: "https://www.tenderned.nl/aankondigingen/overzicht/454829" }, route);
    expect(out.publicatieId).toBe("454829");
  });

  test("tekst pages through the notice, contact details removed", async () => {
    const first = (await call("tenderned_tender", { publicatieId: "454829", tekst: true, chars: 100 }, route)).out;
    expect(String(first.tekst)).toHaveLength(100);
    expect(JSON.stringify(first.notes)).toContain("more text: offset 100");
    expect(JSON.stringify(first.notes)).toContain("contactgegevens");
    const all = (await call("tenderned_tender", { publicatieId: "454829", tekst: true, chars: 20_000 }, route)).out;
    expect(String(all.tekst)).not.toMatch(/@|\+31|Voorbeeld/);
    const next = (await call("tenderned_tender", { publicatieId: "454829", tekst: true, chars: 100, offset: 100 }, route)).out;
    expect(next.tekst).toBe(String(all.tekst).slice(100, 200));
  });

  test("an unknown id is an input error pointing at tenderned_search", async () => {
    expect(await failure("tenderned_tender", { publicatieId: "1" }, route)).toContain("tenderned_search");
  });

  test("a non-id is refused", async () => {
    expect(await failure("tenderned_tender", { publicatieId: "abc" }, route)).toContain("publicatieId");
  });

  test("a failing part is named in fout, the rest stays", async () => {
    const partial = tnRoute({
      "/publicaties/454829": () => json(fixture("detail-454829.json")),
      "/publicaties/454829/documenten": () => json({}, 500),
      "/publicaties/454829/gerelateerd": () => json([]),
      "/publicaties/454829/html": () => json({ html: fixtureText("notice-old.html") }),
    });
    const { out } = await call("tenderned_tender", { publicatieId: "454829" }, partial);
    expect(JSON.stringify(out.fout)).toContain("documenten");
    expect(out.publicatieId).toBe("454829");
    expect(out.winnaars).toEqual([]);
    expect(JSON.stringify(out.notes)).toContain("tekst=true");
  });

  test("an old notice read with tekst=true points at the text below, not at tekst=true", async () => {
    const old = tnRoute({
      "/publicaties/454829": () => json(fixture("detail-454829.json")),
      "/publicaties/454829/documenten": () => json(fixture("documenten-454829.json")),
      "/publicaties/454829/gerelateerd": () => json([]),
      "/publicaties/454829/html": () => json({ html: fixtureText("notice-old.html") }),
    });
    const { out } = await call("tenderned_tender", { publicatieId: "454829", tekst: true }, old);
    expect(JSON.stringify(out.notes)).toContain("oudere aankondiging: bedragen en winnaars staan in de tekst hieronder");
    expect(JSON.stringify(out.notes)).not.toContain("tekst=true");
  });
});

describe("what the cache keeps", () => {
  /** Every stored row as text, with how long it may be served (seconds). */
  const stored = Effect.gen(function* () {
    const store = yield* CacheStore;
    const keys = (yield* store.query("tenderned", "select key from entries order by key")) as { key: string }[];
    return yield* Effect.forEach(keys, ({ key }) =>
      Effect.map(store.get("tenderned", key), (row) => ({ key, body: row?.read() ?? "", life: ((row?.staleUntil ?? 0) - (row?.fetchedAt ?? 0)) / 1000 })),
    );
  });

  const routeFor = (notice: string) =>
    tnRoute({
      "/publicaties": () => listPage(5),
      "/publicaties/454829": () => json(fixture("detail-454829.json")),
      "/publicaties/454829/documenten": () => json(fixture("documenten-454829.json")),
      "/publicaties/454829/gerelateerd": () => json([]),
      "/publicaties/454829/html": () => json({ html: fixtureText(notice) }),
    });

  test.each(["notice-eforms.html", "notice-old.html"])("%s: no contact person, e-mail address or phone number is stored", async (notice) => {
    // the fixture holds them, so their absence below means something
    expect(fixtureText(notice)).toMatch(/@voorbeeld\.test/);
    const rows = await runTest(
      drive(Effect.gen(function* () {
        yield* callE(tool("tenderned_tender"), { publicatieId: "454829", tekst: true });
        return yield* stored;
      })),
      { route: routeFor(notice), clock: "test" },
    );
    expect(rows).toHaveLength(4);
    for (const r of rows) expect(r.body).not.toMatch(/@|\+31|6000000\d\d|Voorbeeld|mailto|class=\\?"value/);
  });

  test("the stored notice answers a later call with the text, without a request", async () => {
    const { first, again, calls } = await runTest(
      drive(Effect.gen(function* () {
        const first = (yield* callE(tool("tenderned_tender"), { publicatieId: "454829" })) as Obj;
        const again = (yield* callE(tool("tenderned_tender"), { publicatieId: "454829", tekst: true })) as Obj;
        return { first, again, calls: world().calls.length };
      })),
      { route: routeFor("notice-eforms.html"), clock: "test" },
    );
    expect(calls).toBe(4);
    expect(again.winnaars).toEqual(first.winnaars);
    expect(String(again.tekst)).toContain("[verwijderd]");
  });

  test("entries that can hold data about people live at most an hour", async () => {
    const rows = await runTest(
      drive(Effect.gen(function* () {
        yield* callE(tool("tenderned_search"), {});
        yield* callE(tool("tenderned_count"), {});
        yield* callE(tool("tenderned_tender"), { publicatieId: "454829" });
        return yield* stored;
      })),
      { route: routeFor("notice-eforms.html"), clock: "test" },
    );
    const lives = Object.fromEntries(rows.map((r) => [r.key.replace("https://www.tenderned.nl/papi/tenderned-rs-tns/v2", ""), r.life]));
    expect(lives).toEqual({
      "/publicaties?page=0&size=20": 3_600,
      "/publicaties?page=0&size=1": 3_600,
      "/publicaties/454829": 3_600,
      "notice:v1:/publicaties/454829/html": 3_600,
      "/publicaties/454829/documenten": 2_592_000,
      "/publicaties/454829/gerelateerd": 86_400,
    });
  });
});

describe("tenderned_count", () => {
  function counting(by: (u: URL) => number): Route {
    return tnRoute({ "/publicaties": (u) => listPage(by(u), 1), "/aanbestedendediensten": buyersUtrecht });
  }
  const perType = (u: URL): number => ({ MAC: 1, VAK: 2, AAO: 30, REC: 4, AGO: 50, AAW: 6 })[u.searchParams.get("publicatieType") ?? ""] ?? 1000;

  test("no groupBy: one number", async () => {
    const { out, queries } = await call("tenderned_count", { cpv: ["72000000"] }, counting(() => 77));
    expect(out).toMatchObject({ totaal: 77 });
    expect(queries).toEqual(["/publicaties?cpvCodes=72000000-0&page=0&size=1"]);
  });

  test("groupBy publicatieType: one request per code and one for the total", async () => {
    const { out, queries } = await call("tenderned_count", { groupBy: "publicatieType", van: "2025" }, counting(perType));
    const groups = out.groepen as Obj[];
    expect(groups.map((g) => [g.waarde, g.aantal])).toEqual([["MAC", 1], ["VAK", 2], ["AAO", 30], ["REC", 4], ["AGO", 50], ["AAW", 6]]);
    expect(out.totaal).toBe(1000);
    expect(queries).toHaveLength(7);
    expect(queries[0]).toContain("publicatieDatumVanaf=2025-01-01");
  });

  test("groupBy typeOpdracht is not a partition: the total is its own request, not the group sum", async () => {
    const perContract = (u: URL): number => ({ W: 3620, D: 15_370, L: 6924 })[u.searchParams.get("typeOpdracht") ?? ""] ?? 25_776;
    const { out, queries } = await call("tenderned_count", { groupBy: "typeOpdracht", van: "2025", tot: "2025" }, counting(perContract));
    expect((out.groepen as Obj[]).map((g) => g.aantal)).toEqual([3620, 15_370, 6924]);
    expect(out.totaal).toBe(25_776);
    expect(queries).toHaveLength(4);
  });

  test("groupBy niveau still partitions: no extra request", async () => {
    const { out, queries } = await call("tenderned_count", { groupBy: "niveau" }, counting(() => 4));
    expect(out.totaal).toBe(8);
    expect(queries).toHaveLength(2);
  });

  test("groupBy jaar: the groups partition, so the total is their sum", async () => {
    const { out, queries } = await call("tenderned_count", { groupBy: "jaar", van: "2023", tot: "2025" }, counting(() => 10));
    expect((out.groepen as Obj[]).map((g) => g.waarde)).toEqual(["2023", "2024", "2025"]);
    expect(out.totaal).toBe(30);
    expect(queries).toHaveLength(3);
    expect(queries[1]).toContain("publicatieDatumVanaf=2024-01-01&publicatieDatumTot=2024-12-31");
  });

  test("groupBy maand", async () => {
    const { out } = await call("tenderned_count", { groupBy: "maand", van: "2025-11", tot: "2026-01" }, counting(() => 5));
    expect((out.groepen as Obj[]).map((g) => g.waarde)).toEqual(["2025-11", "2025-12", "2026-01"]);
  });

  test("groupBy maand: 24 months are fine, 25 are refused, no period gives the last 12", async () => {
    const ok = (await call("tenderned_count", { groupBy: "maand", van: "2024-01", tot: "2025-12" }, counting(() => 1))).out;
    expect((ok.groepen as Obj[]).length).toBe(24);
    expect(await failure("tenderned_count", { groupBy: "maand", van: "2023-12", tot: "2025-12" }, counting(() => 1))).toContain("24 months");
    const dflt = (await call("tenderned_count", { groupBy: "maand" }, counting(() => 1))).out;
    expect((dflt.groepen as Obj[]).length).toBe(12);
  });

  test("a van in the future with no tot is named as such", async () => {
    expect(await failure("tenderned_count", { groupBy: "jaar", van: "2999" }, counting(() => 1))).toContain("van is in the future");
    expect(await failure("tenderned_count", { groupBy: "maand", van: "2999-01" }, counting(() => 1))).toContain("van is in the future");
  });

  test("bad filters are refused before any buyer name is looked up", async () => {
    for (const input of [{ groupBy: "jaar", van: "nonsense", opdrachtgever: ["Utrecht"] }, { groupBy: "typeOpdracht", procedure: ["NOPE"], opdrachtgever: ["Utrecht"] }]) {
      const route = counting(() => 1);
      const exit = await runTestExit(
        drive(Effect.gen(function* () {
          yield* callE(tool("tenderned_count"), input);
        })),
        { route, clock: "test" },
      );
      expect(exit._tag).toBe("Failure");
      expect(world().calls.some((c) => c.url.includes("aanbestedendediensten"))).toBe(false);
    }
  });

  test("with a buyer, the groups are rebuilt with its id", async () => {
    const { queries } = await call("tenderned_count", { groupBy: "niveau", opdrachtgever: ["Utrecht"] }, counting(() => 1));
    expect(queries.filter((q) => q.startsWith("/publicaties")).every((q) => q.includes(`aanbestedendeDienstId=${UTRECHT}`))).toBe(true);
  });

  test("groupBy jaar without a period covers the last years", async () => {
    const { out } = await call("tenderned_count", { groupBy: "jaar" }, counting(() => 1));
    expect((out.groepen as Obj[]).length).toBe(10);
  });

  test("too many years is refused", async () => {
    expect(await failure("tenderned_count", { groupBy: "jaar", van: "2000", tot: "2025" }, counting(() => 1))).toContain("12");
  });

  test("groupBy regio: provinces", async () => {
    const { out } = await call("tenderned_count", { groupBy: "regio" }, counting(() => 2));
    expect((out.groepen as Obj[]).length).toBe(12);
  });

  test("groupBy regio: Zuid-Holland and Utrecht count their old codes too, in one group", async () => {
    const { out, queries } = await call("tenderned_count", { groupBy: "regio", regio: ["Zuid-Holland", "NL33", "Utrecht"] }, counting(() => 2));
    expect((out.groepen as Obj[]).map((g) => [g.waarde, g.label])).toEqual([["NL36", "Zuid-Holland"], ["NL35", "Utrecht"]]);
    expect(queries[0]).toContain("nutsCodes=NL36&nutsCodes=NL33&");
    expect(queries[1]).toContain("nutsCodes=NL35&nutsCodes=NL31&");
    const all = await call("tenderned_count", { groupBy: "regio" }, counting(() => 2));
    expect(all.queries.filter((q) => /nutsCodes=NL3[56]&nutsCodes=NL3[13]&/.test(q))).toHaveLength(2);
  });

  test("groupBy cpv needs the codes and counts each", async () => {
    const { out, queries } = await call("tenderned_count", { groupBy: "cpv", cpv: ["72000000", "45000000"] }, counting(() => 3));
    expect((out.groepen as Obj[]).map((g) => g.waarde)).toEqual(["72000000", "45000000"]);
    expect(queries.some((q) => q.includes("cpvCodes=72000000-0&cpvCodes=45000000-0"))).toBe(true);
    expect(await failure("tenderned_count", { groupBy: "cpv" }, counting(() => 3))).toContain("cpv");
  });

  test("groupBy opdrachtgever compares named buyers; the total is the OR of all their ids", async () => {
    const A = "a".repeat(32);
    const B = "b".repeat(32);
    const byBuyer = (u: URL): number => {
      const ids = u.searchParams.getAll("aanbestedendeDienstId");
      return ids.length === 2 ? 70 : ids[0] === A ? 30 : 50;
    };
    const { out, queries } = await call("tenderned_count", { groupBy: "opdrachtgever", opdrachtgever: [A, B] }, counting(byBuyer));
    expect((out.groepen as Obj[]).map((g) => [g.waarde, g.aantal])).toEqual([[A, 30], [B, 50]]);
    expect(out.totaal).toBe(70);
    expect(queries[2]).toContain(`aanbestedendeDienstId=${A}&aanbestedendeDienstId=${B}`);
    const dup = (await call("tenderned_count", { groupBy: "opdrachtgever", opdrachtgever: ["Utrecht", "Gemeente Utrecht"] }, counting(() => 3))).out;
    expect((dup.groepen as Obj[]).length).toBe(2);
    expect(await failure("tenderned_count", { groupBy: "opdrachtgever", opdrachtgever: ["Utrecht"] }, counting(() => 3))).toContain("2 to");
  });

  test("a count without van keeps the coverage note", async () => {
    const { out } = await call("tenderned_count", {}, counting(() => 1));
    expect(JSON.stringify(out.notes)).toContain("mid-2021");
  });

  test("groupBy opdrachtgever: a group that ORs several buyers says how many", async () => {
    const route = tnRoute({
      "/publicaties": () => listPage(1, 1),
      "/aanbestedendediensten": (u) => {
        const name = u.searchParams.get("search") ?? "";
        const names = name === "Rijkswaterstaat" ? ["Rijkswaterstaat Noord", "Rijkswaterstaat Zuid"] : ["Gemeente Utrecht"];
        return json(buyerPage(names, names.length, 100));
      },
    });
    const { out } = await call("tenderned_count", { groupBy: "opdrachtgever", opdrachtgever: ["Rijkswaterstaat", "Utrecht"] }, route);
    expect((out.groepen as Obj[]).map((g) => g.label)).toEqual(["Rijkswaterstaat (2 buyers)", "Gemeente Utrecht"]);
  });

  test("groupBy opdrachtgever: all resolved ids together are capped at 25", async () => {
    const route = tnRoute({
      "/publicaties": () => listPage(1, 1),
      "/aanbestedendediensten": (u) => {
        const name = u.searchParams.get("search") ?? "";
        return json(buyerPage(Array.from({ length: 15 }, (_, i) => `${name} ${i}`), 15, name === "Alpha" ? 1 : 100));
      },
    });
    const msg = await failure("tenderned_count", { groupBy: "opdrachtgever", opdrachtgever: ["Alpha", "Beta"] }, route);
    expect(msg).toContain("30 buyers");
  });

  test("a failing group request fails the call", async () => {
    const route = tnRoute({ "/publicaties": (u) => (u.searchParams.get("publicatieType") === "AAO" ? json({}, 500) : listPage(1, 1)) });
    const r = await runTest(drive(viaRunner(tool("tenderned_count"), { groupBy: "publicatieType" })), { route, clock: "test" });
    expect(r.isError).toBe(true);
  });
});

describe("MCP round trip", () => {
  function viaMcp(route: Route, name: string, input: Record<string, unknown>) {
    return runTest(
      drive(Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
        const listed = yield* client.listTools({});
        const result = yield* client.callTool({ name, arguments: input });
        return { names: listed.tools.map((t) => t.name), result };
      }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 }))),
      { route, clock: "test" },
    );
  }
  const textOf = (r: { content: readonly { type: string; text?: string }[] }): string => r.content.map((c) => c.text ?? "").join("\n");

  test("search answers as TOON with the notice rows", async () => {
    const { names, result } = await viaMcp(baseRoute, "tenderned_search", { zoek: "x" });
    expect(names).toEqual(["tenderned_search", "tenderned_tender", "tenderned_count", "tenderned_buyers"]);
    expect(result.isError).toBeFalsy();
    expect(textOf(result as never)).toContain("455035");
  });

  test("buyers answer with positional-free input", async () => {
    const { result } = await viaMcp(baseRoute, "tenderned_buyers", { naam: "Utrecht" });
    expect(textOf(result as never)).toContain("Gemeente Utrecht");
  });

  test("a 404 on a tender is an isError result", async () => {
    const { result } = await viaMcp(tnRoute({}), "tenderned_tender", { publicatieId: "12" });
    expect(result.isError).toBe(true);
  });
});

describe("the current state of a procedure", () => {
  const AAO = { ...fixture<Obj>("detail-454829.json"), publicatieId: 454829, publicatieDatum: "2026-12-10T10:00:00", sluitingsDatum: "2027-02-10T12:00:00" };
  const newer = (code: string, omschrijving: string, extra: Obj = {}) => ({ ...AAO, publicatieId: 455233, publicatieDatum: "2026-12-22T15:10:00", sluitingsDatum: "2027-03-03T12:00:00", aankondigingCode: { code, omschrijving }, ...extra });
  const row = (id: number, publicatieDatum: string) => ({ publicatieId: id, publicatieDatum, typePublicatie: "Aankondiging van een opdracht" });
  const routeFor = (related: Obj[], latest: Obj) =>
    tnRoute({
      "/publicaties/454829": () => json(AAO),
      "/publicaties/455233": () => json(latest),
      "/publicaties/454829/documenten": () => json(fixture("documenten-454829.json")),
      "/publicaties/454829/gerelateerd": () => json(related),
      "/publicaties/454829/html": () => json({ html: fixtureText("notice-eforms.html") }),
    });
  const related = [row(436615, "2026-08-20T04:00:00"), row(455233, "2026-12-22T15:10:00"), row(455000, "2026-12-15T10:00:00")];

  test("the newest related notice is read and shown, with the closing date it moved", async () => {
    const { out, queries } = await call("tenderned_tender", { publicatieId: "454829" }, routeFor(related, newer("REC", "Rectificatie")));
    expect(out.sluitingsDatum).toBe("2027-02-10T12:00:00+01:00");
    expect(out.actueel).toEqual({ publicatieId: "455233", publicatieDatum: "2026-12-22", typeCode: "REC", type: "Rectificatie", sluitingsDatum: "2027-03-03T12:00:00+01:00", url: "https://www.tenderned.nl/aankondigingen/overzicht/455233" });
    expect((out.notes as string[])[0]).toBe("455233 (Rectificatie, 2026-12-22) is a newer notice of this procedure: see actueel. Its closing date 2027-03-03T12:00:00+01:00 replaces 2027-02-10T12:00:00+01:00.");
    expect(queries).toHaveLength(5);
  });

  test.each([
    ["VBE", {}],
    ["AAO", { isVroegtijdigBeeindigd: true }],
  ])("an early termination (%s) is said to be one", async (code, extra) => {
    const { out } = await call("tenderned_tender", { publicatieId: "454829" }, routeFor(related, newer(code, "Vroegtijdige beëindiging", extra)));
    expect((out.notes as string[])[0]).toContain("The procedure was terminated early: not open for bids.");
  });

  const ENDED = "The procedure was terminated early: not open for bids.";
  const self = (main: Obj, rel: Obj[], latest: Obj) =>
    tnRoute({
      "/publicaties/454829": () => json(main),
      "/publicaties/455233": () => json(latest),
      "/publicaties/454829/documenten": () => json(fixture("documenten-454829.json")),
      "/publicaties/454829/gerelateerd": () => json(rel),
      "/publicaties/454829/html": () => json({ html: fixtureText("notice-eforms.html") }),
    });
  const vbe = { ...AAO, aankondigingCode: { code: "VBE", omschrijving: "Vroegtijdige beëindiging" } };

  test.each([
    ["alone", vbe, [], AAO],
    ["flagged, alone", { ...AAO, isVroegtijdigBeeindigd: true }, [], AAO],
    ["with a later rectification without the flag", vbe, [row(455233, "2026-12-22T15:10:00")], newer("REC", "Rectificatie")],
    ["with a later notice that cannot be read", vbe, [row(1, "2026-12-30T00:00:00")], AAO],
  ])("a termination read itself is said to be one: %s", async (_, main, rel, latest) => {
    const { out } = await call("tenderned_tender", { publicatieId: "454829" }, self(main, rel, latest));
    const notes = (out.notes as string[]).join(" ");
    expect(notes.split(ENDED)).toHaveLength(2);
  });

  const award = newer("AGO", "Aankondiging van een gegunde opdracht", { isGegund: true, sluitingsDatum: "2099-11-30T00:00:00" });
  const OPEN = { sluitingsDatum: "2099-11-30T00:00:00" };
  const DPS = { opdrachtAardCode: { code: "IDA", omschrijving: "Instellen van dynamisch aankoopsysteem" } };
  const firstNote = async (main: Obj, latest: Obj) => {
    const { out } = await call("tenderned_tender", { publicatieId: "454829" }, self(main, related, latest));
    return (out.notes as string[])[0] as string;
  };

  test.each([
    ["per lot", { ...AAO, ...OPEN }, award],
    ["a running purchasing system", { ...AAO, ...DPS, isGegund: true, sluitingsDatum: "2099-11-30T00:00:00" }, { ...award, ...DPS }],
    ["a running purchasing system marked done", { ...AAO, ...DPS, ...OPEN }, { ...award, ...DPS, afgerondeAanbesteding: true }],
  ])("an award is not the end while the closing date is ahead: %s", async (_, main, latest) => {
    const first = await firstNote(main, latest);
    expect(first).toContain("An award was published; the closing date is still 2099-11-30T00:00:00+01:00, and an award can be for one lot or mini-competition.");
    expect(first).not.toContain("not open");
  });

  test.each([
    ["the closing date has passed", AAO, { ...award, sluitingsDatum: "2000-01-10T12:00:00" }],
    ["the procedure is done", AAO, { ...award, afgerondeAanbesteding: true }],
    ["a purchasing system past its end", { ...AAO, ...DPS }, { ...award, ...DPS, sluitingsDatum: "2000-01-10T12:00:00" }],
  ])("a newer award: not open for bids when %s", async (_, main, latest) => {
    const first = await firstNote(main, latest);
    expect(first).toContain("The procedure was awarded: not open for bids.");
    expect(first).not.toContain("replaces");
  });

  // 453281 on 241809: kind IDY, "Het dynamische aankoopsysteem is beëindigd", closing date 2029 repeated
  test.each(["IDA", "IDY"])("an early termination ends a purchasing system too, whatever closing date it repeats (%s)", async (code) => {
    const dps = { opdrachtAardCode: { code }, sluitingsDatum: "2099-11-30T00:00:00" };
    expect(await firstNote({ ...AAO, ...dps }, newer("VBE", "Vroegtijdige beëindiging", dps))).toContain("The procedure was terminated early: not open for bids.");
  });

  test("an award under kind IDY does not close the purchasing system", async () => {
    const idy = { opdrachtAardCode: { code: "IDY" }, afgerondeAanbesteding: true };
    expect(await firstNote({ ...AAO, ...idy }, { ...award, ...idy })).not.toContain("not open");
  });

  test("an award with another closing date does not call it unchanged", async () => {
    const first = await firstNote({ ...AAO, sluitingsDatum: "2098-01-10T12:00:00" }, award);
    expect(first).toContain("the closing date is 2099-11-30T00:00:00+01:00");
  });

  test("older notices only: no extra request", async () => {
    const { out, queries } = await call("tenderned_tender", { publicatieId: "454829" }, routeFor([row(436615, "2026-08-20T04:00:00")], newer("REC", "Rectificatie")));
    expect(out.actueel).toBeUndefined();
    expect(queries).toHaveLength(4);
  });

  test("a newer notice that cannot be read is named, and the rest stays", async () => {
    const { out } = await call("tenderned_tender", { publicatieId: "454829" }, routeFor([row(1, "2026-12-30T00:00:00")], AAO));
    expect(out.publicatieId).toBe("454829");
    expect(JSON.stringify(out.fout)).toContain("nieuwste (1)");
    expect((out.notes as string[])[0]).toContain("1 is a newer notice");
  });
});

describe("what search and count say about open and terminated", () => {
  const rows = [
    { publicatieId: "455199", kenmerk: 617064, typePublicatie: { code: "VBE", omschrijving: "Vroegtijdige beëindiging" }, isVroegtijdigeBeeindiging: true },
    { publicatieId: "450000", kenmerk: 617064, typePublicatie: { code: "AAO", omschrijving: "Aankondiging opdracht" } },
    { publicatieId: "450001", kenmerk: 1, typePublicatie: { code: "AAO", omschrijving: "Aankondiging opdracht" } },
  ];
  const route = tnRoute({ "/publicaties": () => json({ content: rows, totalElements: 3 }) });
  const notes = async (name: string, input: Obj) => JSON.stringify((await call(name, input, route)).out.notes ?? []);

  test("open: totaal counts publications, and terminated rows are marked", async () => {
    const text = await notes("tenderned_search", { open: true });
    expect(text).toContain("counts publications, not tenders");
    expect(text).toContain("Terminated early, not open for bids: 455199, 450000.");
    expect(await notes("tenderned_count", { open: true })).toContain("counts publications, not tenders");
    expect(await notes("tenderned_search", {})).not.toContain("counts publications");
    expect(await notes("tenderned_search", {})).toContain("455199, 450000");
  });

  test("open: closing dates can have moved, said once", async () => {
    for (const input of [{ open: true }, { open: true, publicatieType: ["AAO"] }]) expect((await notes("tenderned_search", input)).split("tenderned_tender shows the current")).toHaveLength(2);
    expect(await notes("tenderned_count", { open: true })).toContain("tenderned_tender shows the current");
  });

  test("a row without a kenmerk does not mark the others without one", async () => {
    const bare = [{ publicatieId: "1", typePublicatie: { code: "VBE" } }, { publicatieId: "2", typePublicatie: { code: "AAO" } }];
    const { out } = await call("tenderned_search", {}, tnRoute({ "/publicaties": () => json({ content: bare, totalElements: 2 }) }));
    expect(JSON.stringify(out.notes)).toContain("not open for bids: 1.");
  });

  test.each([
    ["ahead", "2099-01-10T12:00:00", ["AAO"], true],
    ["passed, as in a 2019 search", "2019-03-01T12:00:00", ["AAO"], false],
    ["not given", undefined, ["AAO"], false],
    ["ahead, but no AAO filter", "2099-01-10T12:00:00", ["AGO"], false],
  ])("closing dates can have moved, said for an AAO filter when one is %s", async (_, sluitingsDatum, publicatieType, said) => {
    const content = [{ publicatieId: "1", sluitingsDatum }];
    const { out } = await call("tenderned_search", { publicatieType }, tnRoute({ "/publicaties": () => json({ content, totalElements: 1 }) }));
    expect(JSON.stringify(out.notes ?? []).includes("tenderned_tender shows the current")).toBe(said);
  });

  test("a plain AGO count says it is no count of awards", async () => {
    expect(await notes("tenderned_count", { publicatieType: ["AGO"], van: "2025" })).toContain("AGO also counts early terminations (VBE): this is not a number of awards");
    expect(await notes("tenderned_count", { publicatieType: ["AAO"], van: "2025" })).not.toContain("number of awards");
  });

  test.each(["VBE", "vroegtijdige beëindiging"])("%s is no filter", async (value) => {
    expect(await failure("tenderned_search", { publicatieType: [value] }, route)).toContain("ignores a filter on it");
    expect(await failure("tenderned_count", { publicatieType: [value] }, route)).toContain("ignores a filter on it");
  });

  test("groupBy publicatieType: AGO includes terminations and groups can overlap", async () => {
    const text = await notes("tenderned_count", { groupBy: "publicatieType", van: "2025" });
    expect(text).toContain("AGO also counts early terminations (VBE)");
    expect(text).not.toContain("in none of these");
    expect(text).toContain("REC also returns MAC");
  });
});
