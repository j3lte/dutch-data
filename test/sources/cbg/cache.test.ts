import { describe, expect, test } from "bun:test";
import { Effect, Ref, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { Breaker, type BreakerState } from "../../../src/core/breaker.ts";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { source } from "../../../src/sources/cbg/index.ts";
import { register } from "../../../src/sources/cbg/register.ts";
import { tools } from "../../../src/sources/cbg/tools.ts";
import { drive, runTest, testSession, world, type TestServices } from "../../support/effect.ts";
import { BODY, call, callE, file, FIXTURE, route, row, type Fake, type Obj } from "./helpers.ts";

const DAY = 86_400_000;
const ONE = row({ REGISTRATIENUMMER: "777777", SOORT: "RVG ", PRODUCTNAAM: "Nieuwmiddel 1 mg", PRODUCTDETAIL_LINK: "https://www.geneesmiddeleninformatiebank.nl/nl/rvg777777" });

/** The search for the added row, with the stale notes of the call. */
const lookUp = Effect.gen(function* () {
  const notes = yield* Ref.make<StaleNote[]>([]);
  const r = yield* drive(callE("cbg_search", { tekst: "nieuwmiddel" })).pipe(Effect.provideService(StaleNotes, notes));
  return { totaal: r.totaal, bestandVan: (r.bron as Obj).bestandVan, stale: yield* Ref.get(notes) };
});

function session(fake: Fake) {
  const s = testSession({ route: route(fake), clock: "test" });
  return {
    ...s,
    look: () => s.run(lookUp),
    later: (ms: number) => s.run(TestClock.adjust(ms) as Effect.Effect<void, never, TestServices>),
    calls: () => s.world.calls,
  };
}

describe("the parsed register", () => {
  test("is read from the cache once and shared by the calls that follow; a new file replaces it", async () => {
    const fake: Fake = {};
    const s = session(fake);
    const read = () => s.run(drive(register()));
    try {
      await read();
      const second = await read();
      expect(await read()).toBe(second);
      fake.etag = '"a-2"';
      fake.body = file([ONE]);
      await s.later(DAY + 60_000);
      expect((await read()).nummer).toContain("777777");
      expect((await read()).nummer).toContain("777777");
      expect(s.calls()).toHaveLength(2);
    } finally {
      await s.dispose();
    }
  });
});

describe("one download, revalidated", () => {
  test("within a day nothing is fetched; after it the ETag answers for the file", async () => {
    const fake: Fake = {};
    const s = session(fake);
    try {
      expect((await s.look()).totaal).toBe(0);
      await s.later(DAY - 60_000);
      await s.look();
      expect(s.calls()).toHaveLength(1);
      await s.later(120_000);
      // the server would send another body, but answers 304 to the ETag: the stored rows stay
      fake.body = file([ONE]);
      expect(await s.look()).toMatchObject({ totaal: 0, stale: [] });
      expect(s.calls()).toHaveLength(2);
      expect(s.calls()[1]?.headers["if-none-match"]).toBe('"a-1"');
      // and the 304 counts as fresh again
      await s.look();
      expect(s.calls()).toHaveLength(2);
    } finally {
      await s.dispose();
    }
  });

  test("a new file replaces the stored one, with its date", async () => {
    const fake: Fake = {};
    const s = session(fake);
    try {
      await s.look();
      await s.later(2 * DAY);
      Object.assign(fake, { etag: '"b-2"', body: file([ONE]), modified: "Wed, 16 Dec 2026 05:00:00 GMT" });
      expect(await s.look()).toMatchObject({ totaal: 1, bestandVan: "2026-12-16" });
    } finally {
      await s.dispose();
    }
  });

  const broken: [string, Fake][] = [
    ["a 500", { down: true }],
    ["an HTML page", { etag: '"e"', body: "<html>storing</html>\n" }],
    ["a file cut off", { etag: '"c"', body: BODY.slice(0, -30) }],
    ["far fewer rows", { etag: '"f"', body: FIXTURE }],
  ];

  test.each(broken)("%s does not replace the stored file: it answers, marked stale", async (_name, change) => {
    const fake: Fake = { body: file([ONE]) };
    const s = session(fake);
    try {
      await s.look();
      await s.later(2 * DAY);
      Object.assign(fake, change);
      const r = await s.look();
      expect(r.totaal).toBe(1);
      expect(r.stale).toHaveLength(1);
      expect(r.stale[0]?.source).toBe("cbg");
    } finally {
      await s.dispose();
    }
  });

  test("a stored file older than 30 days no longer answers", async () => {
    const fake: Fake = {};
    const s = session(fake);
    try {
      await s.look();
      await s.later(31 * DAY);
      fake.down = true;
      await expect(s.look()).rejects.toThrow(/500/);
    } finally {
      await s.dispose();
    }
  });

  test("a 304 whose stored rows cannot be read: the file is asked again, without the ETag", async () => {
    const s = session({ body: file([ONE]) });
    const spoil = Effect.gen(function* () {
      yield* (yield* CacheStore).put("cbg", { key: "register:v2", body: JSON.stringify({ v: 1, etag: '"a-1"' }), fetchedAt: 0, freshUntil: 0, staleUntil: Number.MAX_SAFE_INTEGER });
    });
    try {
      await s.run(spoil as Effect.Effect<void, never, TestServices>);
      expect((await s.look()).totaal).toBe(1);
      expect(s.calls().map((c) => c.headers["if-none-match"])).toEqual(['"a-1"', undefined]);
    } finally {
      await s.dispose();
    }
  });

  test("a body that is not the register counts against the source", async () => {
    const s = session({ body: "<html>storing</html>\n" });
    const state = Effect.flatMap(Breaker, (b) => b.state("cbg"));
    try {
      await expect(s.look()).rejects.toThrow();
      expect(await s.run(state as Effect.Effect<BreakerState, never, TestServices>)).toMatchObject({ _tag: "closed", failures: [expect.any(Number)] });
    } finally {
      await s.dispose();
    }
  });

  test("a 304 with nothing stored is an error, not an empty register", async () => {
    const e = await runTest(Effect.flip(drive(callE("cbg_search", {}))), { route: () => new Response(null, { status: 304 }), clock: "test" });
    expect(String((e as Error).message)).toContain("304");
  });

  test("one file for both tools", async () => {
    const s = session({});
    try {
      await s.look();
      await s.run(drive(callE("cbg_medicine", { middel: "09511" })));
      expect(s.calls()).toHaveLength(1);
    } finally {
      await s.dispose();
    }
  });
});

describe("through MCP", () => {
  function viaMcp(fake: Fake, name: string, input: Obj) {
    return runTest(
      drive(
        Effect.gen(function* () {
          const config = yield* AppConfig;
          const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
          return yield* client.callTool({ name, arguments: input });
        }),
      ).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 })),
      { route: route(fake), clock: "test" },
    );
  }

  test.each([
    ["cbg_search", { tekst: "ozempic" }],
    ["cbg_medicine", { middel: "09511" }],
  ] as const)("%s: an upstream 500 is an isError result", async (name, input) => {
    const result = await viaMcp({ down: true }, name, input);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("cbg");
    expect(world().calls.length).toBeGreaterThan(1);
  });

  test("an HTML page is said to be no register file", async () => {
    const result = await viaMcp({ body: "<html></html>\n" }, "cbg_search", {});
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("not the register file");
  });
});

describe("skipped lines", () => {
  test("every answer says that lines are missing", async () => {
    const fake = { body: file(["999|half a row"]) };
    for (const [name, input] of [["cbg_search", { tekst: "ozempic" }], ["cbg_medicine", { middel: "99999" }]] as const) {
      const r = await call(name, input, fake);
      expect(r.onvolledig).toContain("1 line of the register file could not be read");
    }
    expect((await call("cbg_search", { tekst: "ozempic" })).onvolledig).toBeUndefined();
  });
});

describe("long lists", () => {
  const strength = (i: number) =>
    row({ REGISTRATIENUMMER: `EU/1/99/999/${String(i).padStart(3, "0")}`, PRODUCTNAAM: `Veelmiddel ${i} mg`, WERKZAMESTOFFEN: "VEELSTOF", PRODUCTDETAIL_LINK: `https://www.geneesmiddeleninformatiebank.nl/nl/cp${i}` });

  test("more than four rows are listed short; over forty are cut with the total", async () => {
    const few = await call("cbg_medicine", { middel: "EU/1/99/999" }, { body: file([1, 2, 3, 4, 5].map(strength)) });
    expect(few.totaal).toBe(5);
    expect(few.registraties).toHaveLength(5);
    expect((few.registraties as Obj[])[0]).not.toHaveProperty("hulpstoffen");
    expect(few.melding).toContain("exact name");
    const many = await call("cbg_medicine", { middel: "EU/1/99/999" }, { body: file(Array.from({ length: 45 }, (_, i) => strength(i + 1))) });
    expect(many.totaal).toBe(45);
    expect(many.registraties).toHaveLength(40);
    expect(many.melding).toContain("45 registrations, 40 listed");
  });
});

describe("tool definitions", () => {
  test("two read-only tools within the default deadline; the documented examples decode", () => {
    expect(tools.map((t) => [t.name, t.readOnly, t.deadlineSeconds ?? 60])).toEqual([
      ["cbg_search", true, 60],
      ["cbg_medicine", true, 60],
    ]);
    const examples: [number, Obj][] = [
      [0, { stof: ["ibuprofen"], aflevering: "zonder_recept" }],
      [0, { zonder: ["lactose"], stof: ["paracetamol"], vorm: "tablet" }],
      [0, { atc: "J07", per: "houder" }],
      [1, { middel: "RVG 12345" }],
      [1, { middel: "EU/1/17/1251/002" }],
    ];
    for (const [i, input] of examples) expect(Schema.decodeUnknownSync(tools[i]!.parameters as unknown as Schema.Decoder<unknown>)(input)).toBeDefined();
  });
});
