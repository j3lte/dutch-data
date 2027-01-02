import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { UpstreamError } from "../../../src/core/errors.ts";
import { documentsAt, documentsOf, geometryOf, getPlannen, getPresenteren, objectsWith, plansAt, searchPlannen, searchPresenteren } from "../../../src/sources/dso/client.ts";
import { resetMidBody } from "../../support/broken-bodies.ts";
import { drive, json, runTest, text, world, type Route, type TestServices } from "../../support/effect.ts";

const P = "https://service.omgevingswet.overheid.nl/publiek/omgevingsdocumenten/api/presenteren/v8";
const R = "https://ruimte.omgevingswet.overheid.nl/ruimtelijke-plannen/api/opvragen/v4";
const KEY_P = "fake-presenteren-key-0000";
const KEY_R = "fake-plannen-key-11111111";
const ENV = { DSO_API_KEY: KEY_P, DSO_PLANNEN_API_KEY: KEY_R };
const point = geometryOf([[136000.5, 455000.25]]);

function run<A, E>(effect: Effect.Effect<A, E, TestServices>, route: Route, env: Record<string, string> = ENV): Promise<A> {
  return runTest(drive(effect), { route, env, clock: "test" });
}

function failure<A, E>(effect: Effect.Effect<A, E, TestServices>, route: Route, env?: Record<string, string>): Promise<UpstreamError> {
  return run(Effect.flip(effect), route, env) as Promise<UpstreamError>;
}

describe("bodies", () => {
  test("one point is a Point, more are a MultiPoint", () => {
    expect(point).toEqual({ type: "Point", coordinates: [136000.5, 455000.25] });
    expect(geometryOf([[1, 2], [3, 4]])).toEqual({ type: "MultiPoint", coordinates: [[1, 2], [3, 4]] });
  });

  test("the exact JSON of every search", () => {
    const multi = geometryOf([[1, 2], [3, 4]]);
    expect(JSON.stringify(documentsAt(point))).toBe('{"geometrie":{"type":"Point","coordinates":[136000.5,455000.25]}}');
    expect(JSON.stringify(documentsOf("gm0344"))).toBe('{"bevoegdGezag":["gm0344"]}');
    expect(JSON.stringify(plansAt(point))).toBe('{"_geo":{"contains":{"type":"Point","coordinates":[136000.5,455000.25]}}}');
    expect(JSON.stringify(plansAt(multi))).toBe('{"_geo":{"intersects":{"type":"MultiPoint","coordinates":[[1,2],[3,4]]}}}');
    expect(JSON.stringify(objectsWith("contains", multi))).toBe('{"_geo":{"contains":{"type":"MultiPoint","coordinates":[[1,2],[3,4]]}}}');
  });
});

describe("requests", () => {
  const ok: Route = () => json({ fine: true });

  test("a Presenteren search appends /_zoek and sends the headers the API needs", async () => {
    await run(searchPresenteren(["regelingen"], documentsAt(point), { size: "200", _expand: "true" }), ok);
    expect(world().calls).toHaveLength(1);
    const [call] = world().calls;
    expect(call?.method).toBe("POST");
    expect(call?.url).toBe(`${P}/regelingen/_zoek?size=200&_expand=true`);
    expect(call?.headers).toMatchObject({ "x-api-key": KEY_P, accept: "application/hal+json", "content-type": "application/json", "content-crs": "http://www.opengis.net/def/crs/EPSG/0/28992" });
    expect(call?.body).toBe(JSON.stringify(documentsAt(point)));
  });

  test("a Ruimtelijke plannen search names the coordinate system its own way", async () => {
    await run(searchPlannen(["plannen"], plansAt(point), { pageSize: "100" }), ok);
    const [call] = world().calls;
    expect(call?.url).toBe(`${R}/plannen/_zoek?pageSize=100`);
    expect(call?.headers).toMatchObject({ "x-api-key": KEY_R, accept: "application/hal+json", "accept-crs": "epsg:28992", "content-crs": "epsg:28992", "content-type": "application/json" });
  });

  test("a GET has no body and no content headers, and segments are encoded", async () => {
    await run(Effect.all([getPresenteren(["regelingen", "_akn_nl/x", "documentstructuur"]), getPlannen(["plannen", "NL.IMRO.1", "teksten"], { pageSize: "100" })]), ok);
    const urls = world().calls.map((c) => [c.method, c.url, c.body, c.headers["content-crs"]]);
    expect(urls).toContainEqual(["GET", `${P}/regelingen/_akn_nl%2Fx/documentstructuur`, undefined, undefined]);
    expect(urls).toContainEqual(["GET", `${R}/plannen/NL.IMRO.1/teksten?pageSize=100`, undefined, undefined]);
  });

  test("no key: nothing is sent", async () => {
    const e = await run(Effect.flip(getPlannen(["plannen", "x"])), ok, {});
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect(world().calls).toHaveLength(0);
  });
});

describe("refusals", () => {
  const unauthorised = '<fout><id>http://x/fout/id/concept/Ongeautoriseerd</id><melding>De API key heeft een ongeldig formaat.</melding></fout>';

  test.each([
    ["P 401", getPresenteren(["regelingen", "a"]), 401, "{}"],
    ["P 400 with the Ongeautoriseerd concept", getPresenteren(["regelingen", "a"]), 400, unauthorised],
    ["R 401", getPlannen(["plannen", "a"]), 401, '{"errorDetail":"Invalid API Key"}'],
  ] as const)("%s is a refused key, asked once", async (_label, call, status, body) => {
    const e = await failure(call, () => text(body, status));
    expect(e).toMatchObject({ _tag: "UpstreamError", reason: "refused", status });
    expect(e.message).toMatch(/the API refused the key in DSO_(PLANNEN_)?API_KEY/);
    expect(world().calls).toHaveLength(1);
  });

  test("another 400 is our own bad request, not the key", async () => {
    const e = await failure(getPresenteren(["regelingen", "a"]), () => json({ detail: "Geometrie heeft meer dan 3 decimalen", status: 400 }, 400));
    expect(e).toMatchObject({ reason: "refused", status: 400 });
    expect(e.message).toContain("our request");
    expect(e.message).toContain("Geometrie heeft meer dan 3 decimalen");
    expect(e.message).not.toContain("key");
  });

  test("404 is an unknown document, also with an empty body", async () => {
    const e = await failure(getPlannen(["plannen", "NL.IMRO.none"]), () => new Response("", { status: 404 }));
    expect(e).toMatchObject({ status: 404 });
    expect(e.message).toContain("unknown document");
  });

  test("a 404 whose body breaks off is asked again, and is no unknown plan", async () => {
    const plan = getPlannen(["plannen", "NL.IMRO.none"]);
    const broken = await failure(plan, () => resetMidBody("terminated", 404));
    expect(broken).toMatchObject({ reason: "network" });
    const e = await failure(plan, () => (world().calls.length === 1 ? resetMidBody("terminated", 404) : new Response("", { status: 404 })));
    expect(e.message).toContain("unknown document");
    expect(world().calls).toHaveLength(2);
  });

  test("a 200 that is no JSON is an outage", async () => {
    const e = await failure(getPlannen(["plannen", "a"]), () => text("<html>maintenance</html>"));
    expect(e).toMatchObject({ reason: "status", status: 503 });
  });

  test("429 waits for Retry-After and tries again", async () => {
    let n = 0;
    const reply = await run(getPlannen(["plannen", "a"]), () => (n++ === 0 ? json({}, 429, { "retry-after": "2" }) : json({ id: "a" })));
    expect(reply).toEqual({ id: "a" });
    expect(world().calls).toHaveLength(2);
  });

  test("a key that the API echoes does not reach the error", async () => {
    const e = await failure(getPresenteren(["regelingen", "a"]), () => text(`bad ${KEY_P}`, 500));
    expect(JSON.stringify(e)).not.toContain(KEY_P);
    expect(e.message).not.toContain(KEY_P);
  });
});
