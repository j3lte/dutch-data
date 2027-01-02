import { describe, expect, test } from "bun:test";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { SourceUnavailable, UpstreamError } from "../../../src/core/errors.ts";
import { addressesBy, getAddress, getObject, getPand, getStreet, lvcUrl, objectsOfAddress, objectsOfPand, pandenIn, streetsNamed } from "../../../src/sources/kadaster/client.ts";
import { json, runDriven, runTest, text, world, type Route, type TestServices } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";

const BASE = "https://api.bag.kadaster.nl/lvbag/individuelebevragingen/v2";
const KEY = "fake-key-0123456789";
const ENV = { KADASTER_BAG_API_KEY: KEY };
const VBO = "0344010000063882";

function run<A, E>(effect: Effect.Effect<A, E, TestServices>, route: Route, env: Record<string, string> = ENV): Promise<A> {
  return runDriven(effect, { route, env });
}

function failure<A, E>(effect: Effect.Effect<A, E, TestServices>, route: Route): Promise<UpstreamError> {
  return run(Effect.flip(effect), route) as Promise<UpstreamError>;
}

function calls(): string[] {
  return world().calls.map((c) => c.url);
}

/** The smallest history the client accepts, under every key that is read. */
const ONE = { status: "s", voorkomen: { versie: 1, beginGeldigheid: "2010-01-01" } };
const HISTORY = { _embedded: { voorkomens: [{ verblijfsobject: ONE, ligplaats: ONE, standplaats: ONE, pand: ONE, nummeraanduiding: ONE, openbareRuimte: ONE }] } };
const ok: Route = (u) => json(u.pathname.endsWith("/lvc") ? HISTORY : { _links: {} });

describe("requests", () => {
  test("one GET per function, with the key and the RD coordinate system", async () => {
    await run(getObject("verblijfsobject", VBO), () => json(fixture("lvc-vbo-split")));
    const [call] = world().calls;
    expect(call?.method).toBe("GET");
    expect(call?.url).toBe(`${BASE}/verblijfsobjecten/${VBO}/lvc`);
    expect(call?.headers).toMatchObject({ "x-api-key": KEY, accept: "application/hal+json", "accept-crs": "epsg:28992" });
    expect(call?.headers["content-crs"]).toBeUndefined();
  });

  test("the URL of every request", async () => {
    await run(
      Effect.gen(function* () {
        yield* getObject("ligplaats", "1");
        yield* getObject("standplaats", "2");
        yield* getPand("3");
        yield* getAddress("4");
        yield* getStreet("5");
        yield* objectsOfAddress("6");
        yield* objectsOfAddress("6", "2019-06-01");
        yield* objectsOfPand("7", "2020-07-10");
        yield* addressesBy({ postcode: "3512HJ" }, 28);
        yield* addressesBy({ woonplaats: "Den Haag", straat: "Lange Voorhout" }, 1, "2015-01-01");
        yield* streetsNamed("Amsterdam", "Arena boulevard", "2015-01-01");
        yield* streetsNamed("'s-Hertogenbosch", "A&B");
      }),
      ok,
    );
    expect(calls()).toEqual([
      `${BASE}/ligplaatsen/1/lvc`,
      `${BASE}/standplaatsen/2/lvc`,
      `${BASE}/panden/3/lvc`,
      `${BASE}/nummeraanduidingen/4/lvc`,
      `${BASE}/openbareruimten/5/lvc`,
      `${BASE}/adresseerbareobjecten?nummeraanduidingIdentificatie=6`,
      `${BASE}/adresseerbareobjecten?nummeraanduidingIdentificatie=6&geldigOp=2019-06-01`,
      `${BASE}/verblijfsobjecten?pandIdentificatie=7&geldigOp=2020-07-10&expand=heeftAlsHoofdAdres&pageSize=100`,
      `${BASE}/nummeraanduidingen?postcode=3512HJ&huisnummer=28&pageSize=100`,
      `${BASE}/nummeraanduidingen?woonplaatsNaam=Den%20Haag&openbareRuimteNaam=Lange%20Voorhout&huisnummer=1&geldigOp=2015-01-01&pageSize=100`,
      `${BASE}/openbareruimten?woonplaatsNaam=Amsterdam&openbareRuimteNaam=Arena%20boulevard&geldigOp=2015-01-01&pageSize=100`,
      `${BASE}/openbareruimten?woonplaatsNaam=%27s-Hertogenbosch&openbareRuimteNaam=A%26B&pageSize=100`,
    ]);
  });

  test("a box search names the coordinate system of the box", async () => {
    await run(Effect.all([pandenIn([135901.214, 455788.85, 135908.07, 455797.82], false), pandenIn([1, 2, 3, 4], true)], { concurrency: 1 }), ok);
    expect(calls()).toEqual([`${BASE}/panden?bbox=135901.21,455788.85,135908.07,455797.82&huidig=true&pageSize=100`, `${BASE}/panden?bbox=1,2,3,4&statusPand=Pand%20gesloopt&pageSize=100`]);
    expect(world().calls[0]?.headers["content-crs"]).toBe("epsg:28992");
  });

  test("the lvc URL of a source line holds no key", () => {
    expect(lvcUrl("pand", "3")).toBe(`${BASE}/panden/3/lvc`);
    expect(lvcUrl("openbareruimte", "5")).toBe(`${BASE}/openbareruimten/5/lvc`);
  });

  test("the reply is reduced, and a second call is answered from the cache", async () => {
    const [first, second] = await run(Effect.all([getPand("0344100000138552"), getPand("0344100000138552")], { concurrency: 1 }), () => json(fixture("lvc-pand-gesloopt")));
    expect(first.versies).toHaveLength(3);
    expect(second).toEqual(first);
    expect(world().calls).toHaveLength(1);
  });

  test("a 200 without _embedded is nothing", async () => {
    expect(await run(streetsNamed("Amsterdam", "Nergens"), () => json(fixture("leeg")))).toEqual({ straten: [] });
  });

  test("no key: nothing is sent", async () => {
    const e = await run(Effect.flip(getAddress("4")), ok, {});
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect(world().calls).toHaveLength(0);
  });
});

describe("objects of a pand", () => {
  const page = (meer: boolean) => json({ ...fixture("pand-split"), ...(meer ? { _links: { next: { href: "u" } } } : {}) });

  test("the pages are followed", async () => {
    const got = await run(objectsOfPand("7", "2020-07-10"), (u) => page(u.searchParams.get("page") === null));
    expect(got.compleet).toBe(true);
    expect(got.objecten).toHaveLength(12);
    expect(calls()[1]).toBe(`${BASE}/verblijfsobjecten?pandIdentificatie=7&geldigOp=2020-07-10&expand=heeftAlsHoofdAdres&pageSize=100&page=2`);
  });

  test("after three pages with more, the list is not complete", async () => {
    const got = await run(objectsOfPand("7", "2020-07-10"), () => page(true));
    expect(got.compleet).toBe(false);
    expect(world().calls).toHaveLength(3);
  });
});

describe("refusals", () => {
  test("404 notFound names what the BAG does not have", async () => {
    const e = await failure(getObject("verblijfsobject", "0363019999999999"), () => json(fixture("onbekend"), 404));
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect(e.message).toContain("the BAG has no verblijfsobject 0363019999999999");
  });

  test.each([
    ["a gateway 404", () => text("<html>not found</html>", 404), getPand("3")],
    ["another problem document", () => json({ code: "other" }, 404), getPand("3")],
    ["a notFound on a search", () => json(fixture("onbekend"), 404), streetsNamed("a", "b")],
    ["a page with status 200", () => text("<html>maintenance</html>"), getPand("3")],
  ] as const)("%s is an outage", async (_label, route, call) => {
    const e = await failure<unknown, unknown>(call, route);
    expect(e).toMatchObject({ reason: "status", status: 503 });
  });

  test("400 is our own bad request", async () => {
    const e = await failure(getPand("3"), () => json(fixture("fout"), 400));
    expect(e).toMatchObject({ reason: "refused", status: 400 });
    expect(e.message).toContain("our request was refused as bad: Bad request.");
    const silent = await failure(getPand("3"), () => text("", 400));
    expect(silent.message).toContain("our request was refused as bad: no reason given");
  });

  test.each([401, 403])("%i is a refused key, asked once", async (status) => {
    const e = await failure(getPand("3"), () => text(`{"errorDetail":"Invalid API Key ${KEY}"}`, status));
    expect(e).toMatchObject({ reason: "refused", status });
    expect(e.message).toContain("the API refused the key in KADASTER_BAG_API_KEY");
    expect(JSON.stringify(e)).not.toContain(KEY);
    expect(world().calls).toHaveLength(1);
  });

  test("an echoed key in a server error does not reach the error", async () => {
    const e = await failure(getPand("3"), () => text(`bad ${KEY}`, 500));
    expect(JSON.stringify(e)).not.toContain(KEY);
  });
});

describe("429", () => {
  const dayUsed = () => new Response("{}", { status: 429, headers: { "Kadaster-RateLimit-DayLimit-Remaining": "5", "Kadaster-RateLimit-DayLimit-Reset": "9000" } });

  test("a day limit that is used up is asked once, and is not counted by the cutoff", async () => {
    const errors = await run(Effect.forEach([1, 2, 3, 4, 5, 6], (n) => Effect.flip(getPand(String(n)))), dayUsed);
    expect(errors[5]).toMatchObject({ _tag: "UpstreamError", reason: "overloaded", status: 429 });
    expect((errors[5] as UpstreamError).message).toBe(
      "the day limit of this API key is used up (50000 requests a day for everyone who uses the key; the count is approximate); it starts again in about 3 h",
    );
    expect(world().calls).toHaveLength(6);
  });

  test("a stored answer stands in when the day limit is used up", async () => {
    let n = 0;
    const got = await run(
      Effect.gen(function* () {
        const first = yield* getPand("3");
        yield* TestClock.adjust("11 minutes");
        return [first, yield* getPand("3")];
      }),
      () => (n++ === 0 ? json(fixture("lvc-pand-gesloopt")) : dayUsed()),
    );
    expect(got[1]).toEqual(got[0]);
    expect(world().calls).toHaveLength(2);
  });

  test("a per-second limit is tried once more, after more than a second", async () => {
    let n = 0;
    const waited = await run(
      Effect.gen(function* () {
        const from = yield* Clock.currentTimeMillis;
        yield* getPand("3");
        return (yield* Clock.currentTimeMillis) - from;
      }),
      () => (n++ === 0 ? json({}, 429, { "Kadaster-RateLimit-DayLimit-Remaining": "4000" }) : json(HISTORY)),
    );
    expect(world().calls).toHaveLength(2);
    expect(waited).toBeGreaterThanOrEqual(1100);
  });

  test("twice too fast is a failure that the cutoff counts", async () => {
    const errors = await run(Effect.forEach([1, 2, 3, 4, 5, 6], (n) => Effect.flip(getPand(String(n)))), () => json({}, 429));
    expect(errors[0]).toMatchObject({ reason: "status", status: 429, message: "more requests a second than this key may make" });
    expect(errors[5]).toBeInstanceOf(SourceUnavailable);
    expect(world().calls).toHaveLength(10);
  });
});

describe("a 200 that is not what was asked", () => {
  test.each([
    ["null", null],
    ["an empty object", {}],
    ["a list", []],
    ["no versions", { _embedded: { voorkomens: [] } }],
    ["versions that are no list", { _embedded: { voorkomens: {} } }],
    ["another object", { melding: "onderhoud" }],
  ] as const)("a history with %s is an outage, and is not cached", async (_label, body) => {
    const errors = await run(Effect.forEach([1, 2], () => Effect.flip(getPand("3"))), () => json(body));
    expect(errors[1]).toMatchObject({ _tag: "UpstreamError", reason: "status", status: 503 });
    expect(world().calls).toHaveLength(2);
  });

  test.each([
    ["null", null],
    ["a list", []],
    ["a string", "ok"],
    ["another key", { melding: "onderhoud" }],
    ["another key beside the links", { _links: {}, melding: "onderhoud" }],
  ] as const)("a search with %s is an outage, not nothing found", async (_label, body) => {
    const e = await failure<unknown, unknown>(streetsNamed("a", "b"), () => json(body));
    expect(e).toMatchObject({ reason: "status", status: 503 });
  });

  test.each([
    ["only links", { _links: { self: { href: "u" } } }],
    ["an empty list under its key", { _embedded: { openbareruimten: [] } }],
  ] as const)("a search with %s found nothing", async (_label, body) => {
    expect(await run(streetsNamed("a", "b"), () => json(body))).toEqual({ straten: [] });
  });

  const item = { openbareRuimte: ONE };
  test.each([
    ["nothing", {}],
    ["an empty _embedded", { _embedded: {} }],
    ["another key in _embedded", { _embedded: { panden: [] } }],
    ["a list under its key that is none", { _embedded: { openbareruimten: {} } }],
    ["an item of another kind", { _embedded: { openbareruimten: [{ pand: ONE }] } }],
    ["a second item that holds nothing", { _embedded: { openbareruimten: [item, {}] } }],
    ["an item without a voorkomen", { _embedded: { openbareruimten: [{ openbareRuimte: { status: "s" } }] } }],
  ] as const)("a search with %s is an outage", async (_label, body) => {
    const e = await failure<unknown, unknown>(streetsNamed("a", "b"), () => json(body));
    expect(e).toMatchObject({ reason: "status", status: 503 });
  });

  test.each([
    ["a history with only links", { _links: { self: { href: "u" } } }],
    ["a history under another key", { _embedded: { panden: [{ pand: ONE }] } }],
    ["a history of another kind", { _embedded: { voorkomens: [{ verblijfsobject: ONE }] } }],
  ] as const)("%s is an outage", async (_label, body) => {
    expect(await failure(getPand("3"), () => json(body))).toMatchObject({ reason: "status", status: 503 });
  });

  test.each([
    ["the objects of an address", objectsOfAddress("6"), { adresseerbareObjecten: [{ ligplaats: { ligplaats: ONE } }] }, { adresseerbareObjecten: [{ ligplaats: ONE }] }],
    ["the panden in a box", pandenIn([1, 2, 3, 4], false), { panden: [{ pand: ONE }] }, { panden: [{}] }],
    ["the objects of a pand", objectsOfPand("7", "2020-07-10"), { verblijfsobjecten: [{ verblijfsobject: ONE }] }, { verblijfsobjecten: [{ pand: ONE }] }],
    ["the addresses with a number", addressesBy({ postcode: "3512HJ" }, 28), { nummeraanduidingen: [{ nummeraanduiding: ONE }] }, { nummeraanduidingen: [{ verblijfsobject: ONE }] }],
  ] as const)("%s: each item holds its object", async (_label, request, good, bad) => {
    await run(request as Effect.Effect<unknown, never, TestServices>, () => json({ _embedded: good }));
    expect(await failure(request as Effect.Effect<unknown, unknown, TestServices>, () => json({ _embedded: bad }))).toMatchObject({ status: 503 });
  });
});

describe("outages and the cutoff", () => {
  const eight = [1, 2, 3, 4, 5, 6, 7, 8];

  test.each([
    ["gateway 404s", () => text("<html>not found</html>", 404)],
    ["pages with status 200", () => text("<html>maintenance</html>")],
    ["replies of another shape", () => json({ melding: "onderhoud" })],
    ["server errors", () => text("down", 500)],
  ] as const)("eight %s in a row open it, each counted once", async (label, route) => {
    const errors = await run(Effect.forEach(eight, (n) => Effect.flip(getPand(String(n)))), route);
    expect(errors[4]).toMatchObject({ _tag: "UpstreamError" });
    expect(errors[5]).toBeInstanceOf(SourceUnavailable);
    expect(errors[7]).toBeInstanceOf(SourceUnavailable);
    // a server error is also tried again, each try a request of its own
    if (label !== "server errors") expect(world().calls).toHaveLength(5);
  });

  test("an id the BAG does not have is no outage", async () => {
    const errors = await run(Effect.forEach(eight, (n) => Effect.flip(getPand(String(n)))), () => json(fixture("onbekend"), 404));
    expect(errors[7]).toMatchObject({ _tag: "ToolInputError" });
    expect(world().calls).toHaveLength(8);
  });
});

describe("the throttle", () => {
  // not driven: the test moves the clock itself, and lets the started requests reach the fake fetch after each step
  const turns = Effect.forEach([1, 2, 3, 4, 5], () => Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve))), { discard: true });

  test("five starts a second and three requests in flight", async () => {
    const waiting: (() => void)[] = [];
    const held: Route = () => new Promise<Response>((resolve) => waiting.push(() => resolve(json(HISTORY))));
    const after = (ms: number) => Effect.gen(function* () {
      yield* TestClock.adjust(ms);
      yield* turns;
      return world().calls.length;
    });
    const seen = await runTest(
      Effect.gen(function* () {
        const all = yield* Effect.forkChild(Effect.forEach(["1", "2", "3", "4", "5"], getPand, { concurrency: "unbounded" }));
        const counts: number[] = [];
        // at once, just before and at the second start, then long enough for any number of starts
        for (const step of [0, 199, 1, 2_000]) counts.push(yield* after(step));
        for (let i = 0; i < 5; i++) {
          waiting[i]?.();
          yield* after(500);
        }
        yield* Fiber.join(all);
        return counts;
      }),
      { route: held, env: ENV, clock: "test" },
    );
    expect(seen).toEqual([1, 1, 2, 3]);
    expect(waiting).toHaveLength(5);
  });
});
