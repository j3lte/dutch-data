/** `volledig_document`: the temporary link that the contents of a long document offer. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Downloads, noLinks, type Downloadable } from "../../../src/core/downloads.ts";
import { Upstream } from "../../../src/core/http/upstream.ts";
import { drive, runTest } from "../../support/effect.ts";
import { atNow, BOTH, callE, KEY_P, OUTSIDE, P_HOST, requests, route, TODAY, UTRECHT_PLAN, type Fake, type Obj, type Request } from "./helpers.ts";

const LICENCE = "Bron: DSO-LV (Kadaster), CC-BY 4.0";

/** A documentstructuur of one article with this much text. */
function ofLength(length: number) {
  const artikel = { type: "ARTIKEL", identificatie: "a", kop: "<Kop><Nummer>1</Nummer></Kop>", inhoud: `<Inhoud><Al>${"x".repeat(length)}</Al></Inhoud>` };
  return (r: Request) => (r.path.endsWith("/documentstructuur") ? { _embedded: { documentComponenten: [artikel] } } : undefined);
}
const LONG: Fake = { p: ofLength(9_000) };

/** Downloads that makes numbered links and keeps what it was asked for. */
function linking() {
  const offered: Downloadable[] = [];
  const service = Downloads.of({
    ...noLinks,
    offer: (d) => Effect.sync(() => ({ _tag: "link" as const, url: `https://example.org/d/${offered.push(d)}`, expiresAt: 0, downloads: 3 })),
  });
  return { offered, service };
}

const text = (input: Obj) => callE("dso_text", { document: UTRECHT_PLAN, ...input });

function run<A, E>(effect: Effect.Effect<A, E, Parameters<typeof runTest>[0] extends Effect.Effect<unknown, unknown, infer R> ? R : never>, fake: Fake = LONG) {
  return runTest(drive(atNow(effect)), { route: route(fake), env: BOTH, clock: "test" });
}

describe("dso_text, the whole document", () => {
  test("a long document gets a link, with its licence", async () => {
    const { offered, service } = linking();
    const out = await run(Effect.provideService(text({}), Downloads, service));
    expect(out.volledig_document).toMatchObject({ url: "https://example.org/d/1", licentie: LICENCE });
    expect(offered[0]?.filename).toBe("akn-nl-act-gm0344-2020-omgevingsplan.json");
    expect(offered[0]?.licence).toBe(LICENCE);
  });

  test("the link asks for the documentstructuur, with its own throttle and the key only in its headers", async () => {
    const { offered, service } = linking();
    const out = await run(Effect.provideService(text({}), Downloads, service));
    const request = offered[0]?.request;
    expect(request?.url).toBe(`https://${P_HOST}/publiek/omgevingsdocumenten/api/presenteren/v8/regelingen/_akn_nl_act_gm0344_2020_omgevingsplan/documentstructuur?${TODAY}`);
    expect(request?.throttle).toEqual({ key: "dso-presenteren-download", perSecond: 1, maxInFlight: 2 });
    expect(request?.breakerKey).toBe("dso-presenteren");
    expect(request?.headers?.["x-api-key"]).toBe(KEY_P);
    expect(request?.secret).toBe(KEY_P);
    expect(request?.url).not.toContain(KEY_P);
    expect(JSON.stringify(out)).not.toContain(KEY_P);
  });

  test("what the user typed stays one segment of the path", async () => {
    const { offered, service } = linking();
    const p = (r: Request) => ofLength(9_000)(r) ?? (r.path.split("/").length === 3 ? { identificatie: "/akn/nl/act/x@y", expressionId: "e" } : undefined);
    await run(Effect.provideService(callE("dso_text", { document: "/akn/nl/act/x@y" }), Downloads, service), { p });
    expect(offered[0]?.request.url).toEndWith(`/regelingen/_akn_nl_act_x%40y/documentstructuur?${TODAY}`);
  });

  test.each([
    ["off", "The whole document is not available on this server (its owner has not turned on download links). Read one part with onderdeel or search with zoek."],
    ["local", "The CLI and stdio server give no download link. Read one part with onderdeel or search with zoek."],
  ])("a server that makes no link (%s) says so", async (tag, note) => {
    // the test layer is that of the CLI
    const out = await run(tag === "off" ? Effect.provideService(text({}), Downloads, noLinks) : text({}));
    expect(out.volledig_document).toEqual({ let_op: note });
  });

  test("a document that fits in an answer gets no offer", async () => {
    const { offered, service } = linking();
    const out = await run(Effect.provideService(text({}), Downloads, service), { p: ofLength(100) });
    expect(out.volledig_document).toBeUndefined();
    expect(offered).toEqual([]);
  });

  test.each([{ onderdeel: "artikel 1" }, { zoek: "xxx" }])("%j gets no offer", async (input) => {
    const { offered, service } = linking();
    const out = await run(Effect.provideService(text(input), Downloads, service));
    expect(out.volledig_document).toBeUndefined();
    expect(offered).toEqual([]);
  });

  test("an old plan gets no offer", async () => {
    const { offered, service } = linking();
    const out = await run(Effect.provideService(callE("dso_text", { document: "NL.IMRO.0344.BPSTADSKANTOVTERM-0601" }), Downloads, service));
    expect(out.volledig_document).toBeUndefined();
    expect(offered).toEqual([]);
  });

  test("an answer with a link is not cached: each call gives its own", async () => {
    const { service } = linking();
    const twice = Effect.all([text({}), text({})], { concurrency: 1 });
    const [first, second] = await run(Effect.provideService(twice, Downloads, service));
    expect([first?.volledig_document.url, second?.volledig_document.url]).toEqual(["https://example.org/d/1", "https://example.org/d/2"]);
    // the text itself comes from the cache
    expect(requests(P_HOST).filter((r) => r.includes("/documentstructuur"))).toHaveLength(1);
  });

  test("two slow downloads that are still open do not hold up a tool call", async () => {
    const { offered, service } = linking();
    const stuck = () => new Response(new ReadableStream(), { headers: { "transfer-encoding": "chunked" } });
    let slow = false;
    const p = (r: Request) => (slow && r.path.endsWith("/documentstructuur") ? stuck() : LONG.p?.(r));
    const program = Effect.gen(function* () {
      yield* text({});
      const upstream = yield* Upstream;
      const request = offered[0]!.request;
      slow = true;
      // both places of the download key stay taken while the scope is open
      yield* upstream.request(request);
      yield* upstream.request(request);
      slow = false;
      // a tool request with one place only: it never gets it when the downloads share the key of the tools
      const tool = { source: "dso", url: request.url, throttle: { key: "dso-presenteren", perSecond: 10, maxInFlight: 1 }, breakerKey: "dso-presenteren" };
      return (yield* upstream.request(tool)).status;
    });
    const out = await run(Effect.scoped(Effect.provideService(program, Downloads, service)), { p });
    expect(out).toBe(200);
  });
});
