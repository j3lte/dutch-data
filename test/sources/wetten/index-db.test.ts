import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Clock, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { SqliteFiles } from "../../../src/core/db.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { openDb, type SqliteDb } from "../../../src/db/index.ts";
import {
  INDEX_FILE,
  type IndexDb,
  indexDb,
  openIndexDb,
  WETTEN_APPLICATION_ID,
  WETTEN_INDEX_SCHEMA_VERSION,
} from "../../../src/sources/wetten/index-db.ts";
import type { Artikel, Toestand } from "../../../src/sources/wetten/toestand.ts";
import type { BwbVersion } from "../../../src/sources/wetten/types.ts";
import { runTest, world } from "../../support/effect.ts";

const MB = 1024 * 1024;

function version(bwbId: string, titel: string, o: Partial<BwbVersion> = {}): BwbVersion {
  const geldigVanaf = o.geldigVanaf ?? "2020-01-01";
  return {
    bwbId,
    titel,
    type: "wet",
    rechtsgebied: [],
    overheidsdomein: [],
    geldigVanaf,
    geldigTot: null,
    zichtVanaf: geldigVanaf,
    toestandUri: `https://example.test/${bwbId}/${geldigVanaf}`,
    xmlUrl: `https://repository.test/bwb/${bwbId}/${geldigVanaf}/xml/${bwbId}_${geldigVanaf}.xml`,
    modified: "2026-01-01",
    ...o,
  };
}

const AWB = version("BWBR0005537", "Algemene wet bestuursrecht", { rechtsgebied: ["Bestuursrecht"], overheidsdomein: ["Openbare orde en veiligheid"] });
const OTHERS = [
  version("BWBR0001001", "Wet op de rechterlijke organisatie", { rechtsgebied: ["Bestuursrecht", "Staatsrecht"] }),
  version("BWBR0001002", "Uitvoeringsregeling bestuursrecht en enkele andere onderwerpen van algemene aard", { type: "ministeriele-regeling" }),
  version("BWBR0001003", "Wet kinderopvang", { rechtsgebied: ["Sociale zekerheid"] }),
];

function artikel(nr: string, tekst: string, kop?: string): Artikel {
  return { nr, label: `Artikel ${nr}`, pad: "", inBijlage: false, status: "geldend", leden: [], tekst, ...(kop ? { kop } : {}) };
}

const AWB_TEKST: Toestand = {
  citeertitel: "Algemene wet bestuursrecht",
  artikelen: [
    artikel("1:1", "Onder bestuursorgaan wordt verstaan een orgaan van een rechtspersoon.", "Bestuursorgaan"),
    artikel("3:4", "Het bestuursorgaan weegt de rechtstreeks bij het besluit betrokken belangen af.", "Belangenafweging"),
    artikel("3:46", "Een besluit dient te berusten op een deugdelijke motivering."),
  ],
};

/** A freshly built generation holding `vs`. */
function seed(db: IndexDb, vs: readonly BwbVersion[]): Effect.Effect<number> {
  return Effect.gen(function* () {
    const gen = yield* db.beginGeneration();
    yield* db.upsertVersions(gen, vs);
    yield* db.switchGeneration(gen, { builtAt: 1, coverageFrom: "2026-12-18" });
    return gen;
  });
}

async function header(file: string): Promise<{ appId: number; version: number }> {
  const db = await openDb(file);
  try {
    return {
      appId: db.prepare("PRAGMA application_id").get<{ application_id: number }>()?.application_id ?? -1,
      version: db.prepare("PRAGMA user_version").get<{ user_version: number }>()?.user_version ?? -1,
    };
  } finally {
    db.close();
  }
}

describe("file", () => {
  test("stamped with its own application id and schema version; a different version is recreated", async () => {
    let file = "";
    const stamps: { appId: number; version: number }[] = [];
    const after = await runTest(
      Effect.gen(function* () {
        file = join(world().cacheDir, INDEX_FILE);
        const first = yield* openIndexDb();
        yield* seed(first, [AWB]);
        yield* first.close();
        stamps.push(yield* Effect.promise(() => header(file)));
        // an index written by another schema version
        const raw = yield* Effect.promise(() => openDb(file));
        raw.exec("PRAGMA user_version = 99");
        raw.close();
        const second = yield* openIndexDb();
        const st = yield* second.state();
        const hits = yield* second.search({ query: "bestuursrecht", peildatum: "2026-12-18", max: 5 });
        yield* second.close();
        stamps.push(yield* Effect.promise(() => header(file)));
        return { st, hits };
      }),
    );
    expect(stamps[0]).toEqual({ appId: WETTEN_APPLICATION_ID, version: WETTEN_INDEX_SCHEMA_VERSION });
    expect(WETTEN_APPLICATION_ID).toBe(0x64647769);
    expect(stamps[1]).toEqual({ appId: WETTEN_APPLICATION_ID, version: WETTEN_INDEX_SCHEMA_VERSION });
    expect(after.st.available).toBe(true);
    expect(after.st.generation).toBeNull();
    expect(after.hits).toEqual([]);
  });

  test("the cache store does not treat the index as one of its files", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        yield* seed(db, [AWB]);
        const store = yield* CacheStore;
        const removed = [...(yield* store.clear("wetten")), ...(yield* store.clear("wetten-index")), ...(yield* store.clear())];
        return { removed, exists: existsSync(join(world().cacheDir, INDEX_FILE)) };
      }),
    );
    expect(r.removed).toEqual([]);
    expect(r.exists).toBe(true);
  });

  test("indexDb keeps one instance per process", async () => {
    const same = await runTest(Effect.gen(function* () {
      return (yield* indexDb()) === (yield* indexDb());
    }));
    expect(same).toBe(true);
  });
});

describe("versions", () => {
  test("a generation is not visible to search until it is switched in", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        const gen = yield* db.beginGeneration();
        yield* db.upsertVersions(gen, [AWB, ...OTHERS]);
        const before = yield* db.search({ query: "bestuursrecht", peildatum: "2026-12-18", max: 5 });
        const stBefore = yield* db.state();
        yield* db.switchGeneration(gen, { builtAt: 1000, coverageFrom: "2026-12-18" });
        const after = yield* db.search({ query: "bestuursrecht", peildatum: "2026-12-18", max: 5 });
        return { before, stBefore, st: yield* db.state(), after };
      }),
    );
    expect(r.before).toEqual([]);
    expect(r.stBefore.generation).toBeNull();
    expect(r.st).toMatchObject({ available: true, generation: 1, builtAt: 1000, coverage: { from: "2026-12-18", to: "2026-12-18" } });
    expect(r.after.length).toBeGreaterThan(0);
  });

  test("an upsert of an unchanged row does not touch the row or its FTS entry; a changed column does", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const file = join(world().cacheDir, INDEX_FILE);
        const db = yield* indexDb();
        const gen = yield* seed(db, [AWB, ...OTHERS]);
        // a counter on every UPDATE of versions: the versions_au trigger (FTS delete + insert) fires with it
        const raw = yield* Effect.promise(() => openDb(file));
        raw.exec("CREATE TABLE touched (n INTEGER); CREATE TRIGGER touch_au AFTER UPDATE ON versions BEGIN INSERT INTO touched VALUES (NEW.id); END;");
        const count = () => raw.prepare("SELECT count(*) AS n FROM touched").get<{ n: number }>()?.n ?? -1;
        const ftsSize = () => raw.prepare("SELECT count(*) AS n FROM versions_fts_docsize").get<{ n: number }>()?.n ?? -1;
        const sizeBefore = ftsSize();
        const hitsBefore = (yield* db.search({ query: "rechterlijke", peildatum: "2026-12-18", max: 5 })).length;
        yield* db.upsertVersions(gen, [AWB, ...OTHERS]);
        const unchanged = count();
        const other = OTHERS[0];
        if (!other) throw new Error("fixture");
        yield* db.upsertVersions(gen, [{ ...other, toestandUri: "https://example.test/other" }]);
        const afterUri = count();
        yield* db.upsertVersions(gen, [{ ...other, toestandUri: "https://example.test/other", geldigTot: "2030-01-01" }]);
        const afterTot = count();
        const hits = yield* db.search({ query: "rechterlijke", peildatum: "2026-12-18", max: 5 });
        const sizeAfter = ftsSize();
        raw.close();
        return { unchanged, afterUri, afterTot, hitsBefore, hits: hits.length, sizeBefore, sizeAfter };
      }),
    );
    expect(r.unchanged).toBe(0);
    expect(r.afterUri).toBe(1);
    expect(r.afterTot).toBe(2);
    expect(r.hits).toBe(r.hitsBefore);
    expect(r.sizeAfter).toBe(r.sizeBefore);
  });

  test("an unchanged row upserted without citeertitel and afkorting keeps the stored values and is not touched", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const file = join(world().cacheDir, INDEX_FILE);
        const db = yield* indexDb();
        const named = { ...AWB, citeertitel: "Awb", afkorting: "Awb-kort" };
        const gen = yield* seed(db, [named]);
        const raw = yield* Effect.promise(() => openDb(file));
        raw.exec("CREATE TABLE touched (n INTEGER); CREATE TRIGGER touch_au AFTER UPDATE ON versions BEGIN INSERT INTO touched VALUES (NEW.id); END;");
        const { citeertitel: _c, afkorting: _a, ...bare } = named;
        yield* db.upsertVersions(gen, [bare]);
        const out = {
          touched: raw.prepare("SELECT count(*) AS n FROM touched").get<{ n: number }>()?.n,
          row: raw.prepare("SELECT citeertitel, afkorting FROM versions WHERE bwb_id = ?").get<{ citeertitel: string; afkorting: string }>(AWB.bwbId),
        };
        raw.close();
        return out;
      }),
    );
    expect(r.touched).toBe(0);
    expect(r.row).toEqual({ citeertitel: "Awb", afkorting: "Awb-kort" });
  });

  test("a builder whose generation was taken over can neither write nor switch it in", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        const a = yield* db.beginGeneration();
        yield* db.upsertVersions(a, [AWB]);
        // A stalls, its lease expires, B takes over: B's begin deletes A's rows
        const b = yield* db.beginGeneration();
        const staleWrite = yield* db.upsertVersions(a, OTHERS);
        const staleSwitch = yield* db.switchGeneration(a, { builtAt: 1, coverageFrom: "2026-12-18" });
        const afterStale = (yield* db.state()).generation;
        const write = yield* db.upsertVersions(b, [AWB, ...OTHERS]);
        const sw = yield* db.switchGeneration(b, { builtAt: 2, coverageFrom: "2026-12-18" });
        const again = yield* db.switchGeneration(b, { builtAt: 3, coverageFrom: "2026-12-18" });
        // catch-up writes into the current generation stay allowed
        const catchUp = yield* db.upsertVersions(b, [AWB]);
        return { a, b, staleWrite, staleSwitch, afterStale, write, sw, again, catchUp, st: yield* db.state(), hits: yield* db.search({ query: "wet", peildatum: "2026-12-18", max: 10 }) };
      }),
    );
    expect(r).toMatchObject({ a: 1, b: 2, staleWrite: false, staleSwitch: false, afterStale: null, write: true, sw: true, again: false, catchUp: true });
    expect(r.st).toMatchObject({ generation: 2, builtAt: 2 });
    expect(r.hits.length).toBe(3);
  });

  test("switching drops older generations", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        yield* seed(db, [AWB, ...OTHERS]);
        const second = yield* seed(db, [AWB]);
        return { second, hits: yield* db.search({ query: "wet", peildatum: "2026-12-18", max: 10 }) };
      }),
    );
    expect(r.second).toBe(2);
    expect(r.hits.map((v) => v.bwbId)).toEqual([AWB.bwbId]);
  });

  test("search ranks the title match first and round-trips the version", async () => {
    const hits = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        yield* seed(db, [...OTHERS, AWB]);
        return yield* db.search({ query: "bestuursrecht", peildatum: "2026-12-18", max: 5 });
      }),
    );
    expect(hits[0]).toEqual(AWB);
    expect(hits.map((v) => v.bwbId)).not.toContain("BWBR0001003");
  });

  test("an exact title or afkorting comes first; filters on type and rechtsgebied", async () => {
    const wro = version("BWBR0002000", "Wet ruimtelijke ordening", { afkorting: "Wro" });
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        yield* seed(db, [...OTHERS, AWB, wro, version("BWBR0002001", "Besluit ruimtelijke ordening Wro")]);
        return {
          afk: yield* db.search({ query: "wro", peildatum: "2026-12-18", max: 5 }),
          exact: yield* db.search({ query: "algemene wet bestuursrecht", peildatum: "2026-12-18", max: 5 }),
          type: yield* db.search({ query: "bestuursrecht", type: "ministeriele-regeling", peildatum: "2026-12-18", max: 5 }),
          gebied: yield* db.search({ query: "wet", rechtsgebied: "staatsrecht", peildatum: "2026-12-18", max: 5 }),
          part: yield* db.search({ query: "wet", rechtsgebied: "recht", peildatum: "2026-12-18", max: 5 }),
        };
      }),
    );
    expect(r.afk[0]?.bwbId).toBe("BWBR0002000");
    expect(r.exact[0]?.bwbId).toBe(AWB.bwbId);
    expect(r.type.map((v) => v.bwbId)).toEqual(["BWBR0001002"]);
    expect(r.gebied.map((v) => v.bwbId)).toEqual(["BWBR0001001"]);
    // a whole element of the rechtsgebied list, not a substring of "Staatsrecht"
    expect(r.part).toEqual([]);
  });

  test("search input with FTS syntax characters is taken as words", async () => {
    const hits = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        yield* seed(db, [AWB]);
        return [
          yield* db.search({ query: '"bestuursrecht*', peildatum: "2026-12-18", max: 5 }),
          yield* db.search({ query: "bestuursrecht) OR (", peildatum: "2026-12-18", max: 5 }),
          yield* db.search({ query: "NEAR(bestuursrecht", peildatum: "2026-12-18", max: 5 }),
        ];
      }),
    );
    // an FTS syntax error would be swallowed into []: every query must still find the Awb
    for (const h of hits) expect(h[0]?.bwbId).toBe(AWB.bwbId);
  });

  test("peildatum picks the version valid on that date", async () => {
    const old = version("BWBR0005537", "Algemene wet bestuursrecht", { geldigVanaf: "2020-01-01", geldigTot: "2025-12-31" });
    const cur = version("BWBR0005537", "Algemene wet bestuursrecht", { geldigVanaf: "2026-01-01" });
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        yield* seed(db, [old, cur]);
        return {
          now: yield* db.search({ query: "bestuursrecht", peildatum: "2026-12-18", max: 5 }),
          past: yield* db.search({ query: "bestuursrecht", peildatum: "2025-12-31", max: 5 }),
          before: yield* db.search({ query: "bestuursrecht", peildatum: "2019-01-01", max: 5 }),
          byIdNow: yield* db.byBwbId("BWBR0005537", "2026-12-18"),
          byIdPast: yield* db.byBwbId("BWBR0005537", "2024-06-01"),
          byIdNone: yield* db.byBwbId("BWBR0005537", "2019-01-01"),
        };
      }),
    );
    expect(r.now.map((v) => v.geldigVanaf)).toEqual(["2026-01-01"]);
    expect(r.past.map((v) => v.geldigVanaf)).toEqual(["2020-01-01"]);
    expect(r.before).toEqual([]);
    expect(r.byIdNow?.geldigVanaf).toBe("2026-01-01");
    expect(r.byIdPast).toEqual(old);
    expect(r.byIdNone).toBeUndefined();
  });

  test("without FTS5 search still finds by LIKE", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* openIndexDb({ fts: false });
        yield* seed(db, [...OTHERS, AWB]);
        yield* db.putLaw(AWB, AWB_TEKST);
        return {
          st: yield* db.state(),
          hits: yield* db.search({ query: "bestuursrecht", peildatum: "2026-12-18", max: 5 }),
          exact: yield* db.search({ query: "Algemene wet bestuursrecht", peildatum: "2026-12-18", max: 5 }),
          arts: yield* db.searchArtikelen(AWB.bwbId, AWB.xmlUrl, "belangen besluit"),
          all: yield* db.searchAllArtikelen("motivering", 5, "2026-12-18"),
        };
      }),
    );
    expect(r.st.fts).toBe(false);
    expect(r.hits.map((v) => v.bwbId)).toContain(AWB.bwbId);
    expect(r.hits.map((v) => v.bwbId)).not.toContain("BWBR0001003");
    expect(r.exact[0]?.bwbId).toBe(AWB.bwbId);
    expect(r.arts.map((a) => a.nr)).toEqual(["3:4"]);
    expect(r.all.map((h) => h.artikel.nr)).toEqual(["3:46"]);
  });

  // titles from the live index (2026-12-18): bm25 favours titles that repeat the word ("kinderopvangtoeslag")
  const NEAR_CORPUS = [
    "Besluit landelijk register kinderopvang, register buitenlandse kinderopvang en personenregister kinderopvang",
    "Wijzigingswet Wet kinderopvang (recht op kinderopvangtoeslag)",
    "Wijzigingswet Wet kinderopvang (aanspraak kinderopvangtoeslag Oekraïense ontheemden, enz.)",
    "Subsidieregeling pakket rechtsbijstand herstelregelingen kinderopvangtoeslag 2026",
    "Beleidsregel kwijtschelding studieschulden gedupeerden kinderopvangtoeslagproblematiek",
    "Wet kinderopvang",
    "Besluit departementale herindeling kinderopvang",
    "Wijzigingswet Vreemdelingenwet 2000 (uitbreiding gebruik biometrische kenmerken in vreemdelingenketen)",
    "Wijzigingsbesluit Vreemdelingenbesluit 2000, enz. (aanpassing buitenschuldbeleid voor alleenstaande minderjarige vreemdelingen)",
    "Wijzigingswet Vreemdelingenwet 2000 (aanscherping van het openbare ordebeleid voor criminele vreemdelingen)",
    "Vreemdelingenwet 2000",
    "Vreemdelingenbesluit 2000",
    "Voorschrift Vreemdelingen 2000",
    "Beleidsregel boeteoplegging Arbeidstijdenwet en Arbeidstijdenbesluit 2013",
    "Beleidsregel boeteoplegging Arbeidstijdenwet en Arbeidstijdenbesluit vervoer (binnenvaart)",
    "Arbeidstijdenwet",
    "Arbeidstijdenbesluit",
    "Wet bestuurlijke boete Arbeidstijdenwet",
  ].map((titel, i) => version(`BWBR90${String(i).padStart(5, "0")}`, titel));
  // the live index has ~22,000 regelingen: bm25's term weights only show the problem against a corpus that size
  const FILLER = Array.from({ length: 20_000 }, (_, i) => version(`BWBR80${String(i).padStart(5, "0")}`, `Regeling houdende regels over onderwerp ${i} van algemene aard en enkele andere zaken`));

  const NEAR_CASES: [string, string][] = [
    ["kinderopvang", "Wet kinderopvang"],
    ["vreemdelingen", "Vreemdelingenwet 2000"],
    ["arbeidstijden", "Arbeidstijdenwet"],
  ];

  for (const fts of [true, false]) {
    test(`a short title holding the query as a phrase or compound start beats bm25 (${fts ? "FTS" : "LIKE"})`, async () => {
      const tops = await runTest(
        Effect.gen(function* () {
          const db = yield* openIndexDb({ fts });
          yield* seed(db, [...FILLER, ...NEAR_CORPUS]);
          const out: (string | undefined)[] = [];
          for (const [q] of NEAR_CASES) out.push((yield* db.search({ query: q, peildatum: "2026-12-18", max: 5 }))[0]?.titel);
          return out;
        }),
      );
      expect(tops).toEqual(NEAR_CASES.map(([, t]) => t));
    });
  }

  test("with FTS5 available the state says so", async () => {
    const st = await runTest(Effect.flatMap(indexDb(), (db) => db.state()));
    expect(st.fts).toBe(true);
  });
});

describe("lease", () => {
  test("a second owner is refused until expiry; the owner may renew and release", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        const out: Record<string, boolean> = {};
        out.a = yield* db.takeLease("a", 1000);
        out.b = yield* db.takeLease("b", 1000);
        out.building = (yield* db.state()).building;
        yield* TestClock.adjust(500);
        out.renew = yield* db.renewLease("a");
        yield* TestClock.adjust(999);
        out.bBeforeExpiry = yield* db.takeLease("b", 1000);
        yield* TestClock.adjust(1);
        out.bAfterExpiry = yield* db.takeLease("b", 1000);
        out.renewLost = yield* db.renewLease("a");
        yield* db.releaseLease("a");
        out.stillB = !(yield* db.takeLease("c", 1000));
        yield* db.releaseLease("b");
        out.notBuilding = !(yield* db.state()).building;
        out.c = yield* db.takeLease("c", 1000);
        return out;
      }),
      { clock: "test" },
    );
    expect(r).toEqual({ a: true, b: false, building: true, renew: true, bBeforeExpiry: false, bAfterExpiry: true, renewLost: false, stillB: true, notBuilding: true, c: true });
  });
});

async function readAt(file: string, xmlUrl: string): Promise<number | undefined> {
  const db = await openDb(file);
  try {
    return db.prepare("SELECT read_at FROM stored_laws WHERE xml_url = ?").get<{ read_at: number }>(xmlUrl)?.read_at;
  } finally {
    db.close();
  }
}

describe("one artikel and read_at", () => {
  const TWO: Toestand = {
    citeertitel: "Algemene wet bestuursrecht",
    artikelen: [{ ...artikel("1", "bijlage"), inBijlage: true }, artikel("1", "hoofdtekst"), artikel("3:4", "belangen", "Afweging")],
  };

  test("getArtikel reads one row: no full-law select, case-insensitive, the main text before a bijlage", async () => {
    const prepared: string[] = [];
    const r = await runTest(
      Effect.gen(function* () {
        const real = yield* SqliteFiles;
        const spy = Layer.succeed(SqliteFiles, {
          open: (file: string) =>
            real.open(file).pipe(
              Effect.map((db) => ({
                exec: (sql: string) => db.exec(sql),
                prepare: (sql: string) => (prepared.push(sql), db.prepare(sql)),
                close: () => db.close(),
              })),
            ),
        });
        const db = yield* openIndexDb().pipe(Effect.provide(spy));
        yield* db.putLaw(AWB, TWO);
        prepared.length = 0;
        const out = {
          one: yield* db.getArtikel(AWB.bwbId, AWB.xmlUrl, "3:4"),
          main: yield* db.getArtikel(AWB.bwbId, AWB.xmlUrl, "1"),
          missing: yield* db.getArtikel(AWB.bwbId, AWB.xmlUrl, "9"),
          noLaw: yield* db.getArtikel(AWB.bwbId, "https://repository.test/none.xml", "1"),
        };
        yield* db.close();
        return out;
      }),
    );
    expect(r.one).toEqual({ citeertitel: "Algemene wet bestuursrecht", artikel: TWO.artikelen[2] as Artikel });
    expect(r.main?.artikel.tekst).toBe("hoofdtekst");
    expect(r.missing).toBeUndefined();
    expect(r.noLaw).toBeUndefined();
    const full = prepared.filter((s) => /FROM stored_artikelen a WHERE a\.xml_url = \? ORDER BY a\.seq/.test(s));
    expect(full).toEqual([]);
    expect(prepared.some((s) => s.includes("FROM stored_artikelen"))).toBe(true);
  });

  test("read_at is written at most once per hour per law, by getLaw and getArtikel alike", async () => {
    const HOUR = 3_600_000;
    const r = await runTest(
      Effect.gen(function* () {
        const file = join(world().cacheDir, INDEX_FILE);
        const db = yield* indexDb();
        yield* db.putLaw(AWB, TWO);
        const seen: (number | undefined)[] = [];
        const peek = Effect.promise(() => readAt(file, AWB.xmlUrl));
        seen.push(yield* peek);
        yield* TestClock.adjust(HOUR - 1);
        yield* db.getLaw(AWB.bwbId, AWB.xmlUrl);
        yield* db.getArtikel(AWB.bwbId, AWB.xmlUrl, "3:4");
        seen.push(yield* peek);
        yield* TestClock.adjust(1);
        yield* db.getArtikel(AWB.bwbId, AWB.xmlUrl, "3:4");
        seen.push(yield* peek);
        yield* TestClock.adjust(HOUR - 1);
        yield* db.getLaw(AWB.bwbId, AWB.xmlUrl);
        seen.push(yield* peek);
        yield* TestClock.adjust(1);
        yield* db.getLaw(AWB.bwbId, AWB.xmlUrl);
        seen.push(yield* peek);
        return seen;
      }),
      { clock: "test" },
    );
    const [t0] = r;
    expect(t0).toBeDefined();
    expect(r).toEqual([t0, t0, (t0 ?? 0) + 3_600_000, (t0 ?? 0) + 3_600_000, (t0 ?? 0) + 7_200_000]);
  });
});

describe("read_at after a clock step back", () => {
  test("a read_at in the future is rewritten to now by the next read", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const file = join(world().cacheDir, INDEX_FILE);
        const db = yield* indexDb();
        yield* db.putLaw(AWB, AWB_TEKST);
        const future = (yield* Clock.currentTimeMillis) + 10 * 86_400_000;
        const raw = yield* Effect.promise(() => openDb(file));
        raw.prepare("UPDATE stored_laws SET read_at = ? WHERE xml_url = ?").run(future, AWB.xmlUrl);
        raw.close();
        const before = yield* Effect.promise(() => readAt(file, AWB.xmlUrl));
        yield* db.getArtikel(AWB.bwbId, AWB.xmlUrl, "3:4");
        const after = yield* Effect.promise(() => readAt(file, AWB.xmlUrl));
        return { future, before, after, now: yield* Clock.currentTimeMillis };
      }),
      { clock: "test" },
    );
    expect(r.before).toBe(r.future);
    expect(r.after).toBe(r.now);
  });
});

describe("searchArtikelen across laws", () => {
  test("only the asked law answers, with the same word in laws stored before and after it", async () => {
    const mk = (id: string): BwbVersion => version(id, `Wet ${id}`);
    const t = (tekst: string): Toestand => ({ artikelen: [artikel("1", tekst), artikel("2", `${tekst} twee`)] });
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        const [a, b, c] = [mk("BWBR0000001"), mk("BWBR0000002"), mk("BWBR0000003")] as [BwbVersion, BwbVersion, BwbVersion];
        yield* db.putLaw(a, t("besluit alfa"));
        yield* db.putLaw(b, t("besluit bravo"));
        yield* db.putLaw(c, t("besluit charlie"));
        const hit = (v: BwbVersion) => db.searchArtikelen(v.bwbId, v.xmlUrl, "besluit");
        return { a: yield* hit(a), b: yield* hit(b), c: yield* hit(c), wrong: yield* db.searchArtikelen(a.bwbId, b.xmlUrl, "besluit"), none: yield* db.searchArtikelen("BWBR9", "https://x.test/none.xml", "besluit") };
      }),
    );
    expect(r.a.map((x) => x.tekst)).toEqual(["besluit alfa", "besluit alfa twee"]);
    expect(r.b.map((x) => x.tekst)).toEqual(["besluit bravo", "besluit bravo twee"]);
    expect(r.c.map((x) => x.tekst)).toEqual(["besluit charlie", "besluit charlie twee"]);
    expect(r.wrong).toEqual([]);
    expect(r.none).toEqual([]);
  });

  test("the FTS query plan passes the law's rowid range into MATCH (M2><)", async () => {
    const prepared: string[] = [];
    const plan = await runTest(
      Effect.gen(function* () {
        const real = yield* SqliteFiles;
        const spy = Layer.succeed(SqliteFiles, {
          open: (file: string) =>
            real.open(file).pipe(
              Effect.map((db) => ({
                exec: (sql: string) => db.exec(sql),
                prepare: (sql: string) => (prepared.push(sql), db.prepare(sql)),
                close: () => db.close(),
              })),
            ),
        });
        const db = yield* openIndexDb().pipe(Effect.provide(spy));
        const a = version("BWBR0000001", "Wet een");
        yield* db.putLaw(a, { artikelen: [artikel("1", "besluit alfa")] });
        yield* db.putLaw(version("BWBR0000002", "Wet twee"), { artikelen: [artikel("1", "besluit bravo")] });
        prepared.length = 0;
        yield* db.searchArtikelen(a.bwbId, a.xmlUrl, "besluit");
        const sql = prepared.find((s) => s.includes("artikelen_fts MATCH"));
        yield* db.close();
        if (!sql) throw new Error("no fts query prepared");
        const raw = yield* Effect.promise(() => openDb(join(world().cacheDir, INDEX_FILE)));
        const rows = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>(a.bwbId, '"besluit"*', a.xmlUrl, a.xmlUrl, a.xmlUrl);
        raw.close();
        return rows.map((x) => x.detail);
      }),
    );
    expect(plan.some((d) => d.includes("M2><"))).toBe(true);
  });
});

describe("searchAllArtikelen ranking", () => {
  /** Three laws with the same two texts (tied scores) and one artikel that repeats the word (the best score). */
  const seedRanked = Effect.fn("test.wetten.seedRanked")(function* (db: IndexDb) {
    for (const n of [1, 2, 3]) {
      yield* db.putLaw(version(`BWBR000000${n}`, `Wet ${n}`), { artikelen: [artikel("1", "een besluit van de minister"), artikel("2", "geen woord hier")] });
    }
    yield* db.putLaw(version("BWBR0000004", "Wet 4"), { artikelen: [artikel("9", "besluit besluit besluit")] });
  });

  test("best score first, ties in the order the artikelen were stored, cut at max", async () => {
    const hits = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        yield* seedRanked(db);
        return yield* db.searchAllArtikelen("besluit", 3, "2026-12-18");
      }),
    );
    expect(hits.map((h) => `${h.bwbId} ${h.artikel.nr}`)).toEqual(["BWBR0000004 9", "BWBR0000001 1", "BWBR0000002 1"]);
  });

  test("only the hits that are returned are joined to their artikel and law", async () => {
    const prepared: string[] = [];
    const plan = await runTest(
      Effect.gen(function* () {
        const real = yield* SqliteFiles;
        const spy = Layer.succeed(SqliteFiles, {
          open: (file: string) =>
            real.open(file).pipe(
              Effect.map((db) => ({
                exec: (sql: string) => db.exec(sql),
                prepare: (sql: string) => (prepared.push(sql), db.prepare(sql)),
                close: () => db.close(),
              })),
            ),
        });
        const db = yield* openIndexDb().pipe(Effect.provide(spy));
        yield* seedRanked(db);
        prepared.length = 0;
        yield* db.searchAllArtikelen("besluit", 3, "2026-12-18");
        const sql = prepared.find((q) => q.includes("artikelen_fts MATCH"));
        yield* db.close();
        if (!sql) throw new Error("no fts query prepared");
        const raw = yield* Effect.promise(() => openDb(join(world().cacheDir, INDEX_FILE)));
        const rows = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>('"besluit"*', "2026-12-18", "2026-12-18", "2026-12-18", 3);
        raw.close();
        return rows.map((x) => x.detail);
      }),
    );
    // the ranked and limited hits are built on their own first; the joins then run once per row of that
    expect(plan[0]).toMatch(/^(CO-ROUTINE|MATERIALIZE) h$/);
    // MATCH runs once: a rowid list handed to FTS5 ("=") makes it run again for every stored artikel
    expect(plan.find((d) => d.includes("artikelen_fts"))).not.toContain("=");
  });
});

describe("laws", () => {
  test("putLaw / getLaw round-trip, citeertitel into the index, searchArtikelen hits", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        yield* seed(db, [AWB]);
        const missing = yield* db.getLaw(AWB.bwbId, AWB.xmlUrl);
        yield* db.putLaw(AWB, AWB_TEKST);
        return {
          missing,
          law: yield* db.getLaw(AWB.bwbId, AWB.xmlUrl),
          wrongId: yield* db.getLaw("BWBR0000001", AWB.xmlUrl),
          byId: yield* db.byBwbId(AWB.bwbId, "2026-12-18"),
          arts: yield* db.searchArtikelen(AWB.bwbId, AWB.xmlUrl, "belangen"),
          none: yield* db.searchArtikelen(AWB.bwbId, AWB.xmlUrl, "kinderopvang"),
          all: yield* db.searchAllArtikelen("besluit", 5, "2026-12-18"),
        };
      }),
    );
    expect(r.missing).toBeUndefined();
    expect(r.law).toEqual(AWB_TEKST);
    expect(r.wrongId).toBeUndefined();
    expect(r.byId?.citeertitel).toBe("Algemene wet bestuursrecht");
    expect(r.arts).toEqual([AWB_TEKST.artikelen[1] as Artikel]);
    expect(r.none).toEqual([]);
    expect(r.all.map((h) => h.artikel.nr).sort()).toEqual(["3:4", "3:46"]);
    expect(r.all[0]?.bwbId).toBe(AWB.bwbId);
    expect(r.all[0]?.titel).toBe("Algemene wet bestuursrecht");
  });

  test("eviction removes the least recently read law and its artikel search rows", async () => {
    const big = (word: string): Toestand => ({ artikelen: [artikel("1", `${word} ${"x".repeat(MB / 2)}`)] });
    const a = version("BWBR0000001", "Wet a");
    const b = version("BWBR0000002", "Wet b");
    const c = version("BWBR0000003", "Wet c");
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        yield* db.putLaw(a, big("alfa"));
        yield* TestClock.adjust(10);
        yield* db.putLaw(b, big("bravo"));
        yield* TestClock.adjust(10);
        yield* db.putLaw(c, big("charlie"));
        // an hour on: a read refreshes read_at (at most once per hour), so a is read last and b is the least recently read
        yield* TestClock.adjust(3_600_010);
        yield* db.getLaw(a.bwbId, a.xmlUrl);
        yield* db.evictLaws(1.2);
        return {
          a: yield* db.getLaw(a.bwbId, a.xmlUrl),
          b: yield* db.getLaw(b.bwbId, b.xmlUrl),
          c: yield* db.getLaw(c.bwbId, c.xmlUrl),
          bravo: yield* db.searchAllArtikelen("bravo", 5, "2026-12-18"),
          alfa: yield* db.searchAllArtikelen("alfa", 5, "2026-12-18"),
        };
      }),
      { clock: "test" },
    );
    expect(r.a).toBeDefined();
    expect(r.b).toBeUndefined();
    expect(r.c).toBeDefined();
    expect(r.bravo).toEqual([]);
    expect(r.alfa.map((h) => h.bwbId)).toEqual(["BWBR0000001"]);
  });
});

describe("disabled", () => {
  test("CACHE_DISABLED: not available, every call a no-op, no file", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        const gen = yield* seed(db, [AWB]);
        yield* db.putLaw(AWB, AWB_TEKST);
        yield* db.evictLaws(1);
        yield* db.releaseLease("a");
        return {
          st: yield* db.state(),
          gen,
          hits: yield* db.search({ query: "bestuursrecht", peildatum: "2026-12-18", max: 5 }),
          byId: yield* db.byBwbId(AWB.bwbId, "2026-12-18"),
          lease: yield* db.takeLease("a", 1000),
          renew: yield* db.renewLease("a"),
          law: yield* db.getLaw(AWB.bwbId, AWB.xmlUrl),
          arts: yield* db.searchArtikelen(AWB.bwbId, AWB.xmlUrl, "belangen"),
          all: yield* db.searchAllArtikelen("besluit", 5, "2026-12-18"),
          file: existsSync(join(world().cacheDir, INDEX_FILE)),
        };
      }),
      { env: { CACHE_DISABLED: "true" } },
    );
    expect(r.st).toEqual({ available: false, fts: false, generation: null, builtAt: null, caughtUpAt: null, buildStartedAt: null, catchUpStartedAt: null, coverage: null, building: false });
    expect(r).toMatchObject({ gen: 0, hits: [], byId: undefined, lease: false, renew: false, law: undefined, arts: [], all: [], file: false });
  });

  test("an unusable cache dir: not available, never a failure", async () => {
    const st = await runTest(
      Effect.gen(function* () {
        const db = yield* indexDb();
        yield* db.putLaw(AWB, AWB_TEKST);
        return yield* db.state();
      }),
      // a path below a regular file can never be created
      { env: { CACHE_DIR: join(import.meta.dir, "index-db.test.ts", "sub") } },
    );
    expect(st.available).toBe(false);
  });
});

describe("searchAllArtikelen and versions", () => {
  test.each([true, false])("only the newest stored version in force on the date, fts %p", async (fts) => {
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* openIndexDb({ fts });
        const law = (geldigVanaf: string, geldigTot: string | null = null) => version("BWBR0000001", "Wet", { geldigVanaf, geldigTot });
        yield* db.putLaw(law("2018-01-01", "2019-12-31"), { artikelen: [artikel("1", "besluit ooit")] });
        // stored while it was open-ended, superseded since
        yield* db.putLaw(law("2020-01-01"), { artikelen: [artikel("1", "besluit oud")] });
        yield* db.putLaw(law("2025-01-01"), { artikelen: [artikel("1", "besluit nieuw")] });
        const hits = (dag: string) => db.searchAllArtikelen("besluit", 5, dag).pipe(Effect.map((hs) => hs.map((h) => `${h.geldigVanaf} ${h.artikel.tekst}`)));
        const out = { now: yield* hits("2026-12-18"), past: yield* hits("2021-01-01"), older: yield* hits("2019-01-01"), before: yield* hits("2000-01-01") };
        yield* db.close();
        return out;
      }),
    );
    expect(r).toEqual({ now: ["2025-01-01 besluit nieuw"], past: ["2020-01-01 besluit oud"], older: ["2018-01-01 besluit ooit"], before: [] });
  });

  test.each([true, false])("of two stored corrections of one start date only the last, fts %p", async (fts) => {
    const r = await runTest(
      Effect.gen(function* () {
        const db = yield* openIndexDb({ fts });
        const correction = (nr: number) => version("BWBR0000001", "Wet", { xmlUrl: `https://repository.test/bwb/BWBR0000001/2020-01-01_${nr}/xml/BWBR0000001_2020-01-01_${nr}.xml` });
        // 10 comes after 9, and the order in which they were read says nothing
        for (const nr of [10, 9, 0]) yield* db.putLaw(correction(nr), { artikelen: [artikel("1", nr === 10 ? "besluit" : "besluit besluit vervangen")] });
        const out = { hits: yield* db.searchAllArtikelen("besluit", 5, "2026-12-18"), gone: yield* db.searchAllArtikelen("vervangen", 5, "2026-12-18") };
        yield* db.close();
        return out;
      }),
    );
    expect(r.hits.map((h) => h.xmlUrl)).toEqual(["https://repository.test/bwb/BWBR0000001/2020-01-01_10/xml/BWBR0000001_2020-01-01_10.xml"]);
    // the correction took the word out: the version it replaced is no answer
    expect(r.gone).toEqual([]);
  });
});

// ---------- old and new processes on one file ----------

/** The tables as released versions make them: `laws` without the validity dates. */
const V1 = `
  PRAGMA application_id = ${WETTEN_APPLICATION_ID};
  PRAGMA journal_mode = WAL;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE lease (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL);
  CREATE TABLE versions (id INTEGER PRIMARY KEY, gen INTEGER NOT NULL, bwb_id TEXT NOT NULL, geldig_vanaf TEXT NOT NULL,
    geldig_tot TEXT, titel TEXT NOT NULL, citeertitel TEXT, afkorting TEXT, type TEXT NOT NULL, authority TEXT,
    rechtsgebied TEXT NOT NULL, overheidsdomein TEXT NOT NULL, zicht_vanaf TEXT NOT NULL, toestand_uri TEXT NOT NULL,
    xml_url TEXT NOT NULL, modified TEXT NOT NULL, UNIQUE (gen, bwb_id, geldig_vanaf));
  CREATE TABLE laws (xml_url TEXT PRIMARY KEY, bwb_id TEXT NOT NULL, titel TEXT NOT NULL, citeertitel TEXT,
    bytes INTEGER NOT NULL, read_at INTEGER NOT NULL);
  CREATE TABLE artikelen (id INTEGER PRIMARY KEY, xml_url TEXT NOT NULL, seq INTEGER NOT NULL, nr TEXT NOT NULL,
    label TEXT NOT NULL, kop TEXT, pad TEXT NOT NULL, in_bijlage INTEGER NOT NULL, in_werking TEXT, bron TEXT,
    status TEXT NOT NULL, leden TEXT NOT NULL, tekst TEXT NOT NULL, UNIQUE (xml_url, seq));
  PRAGMA user_version = 1;
`;

const V1_FTS = ["versions|titel, citeertitel, afkorting, rechtsgebied, overheidsdomein, authority", "artikelen|kop, tekst"]
  .map((spec) => {
    const [table, cols] = spec.split("|") as [string, string];
    const values = (row: string) => cols.split(", ").map((c) => `${row}.${c}`).join(", ");
    const del = `INSERT INTO ${table}_fts(${table}_fts, rowid, ${cols}) VALUES ('delete', old.id, ${values("old")});`;
    return `CREATE VIRTUAL TABLE ${table}_fts USING fts5(${cols}, content='${table}', content_rowid='id', tokenize="unicode61 remove_diacritics 2");
      CREATE TRIGGER ${table}_ai AFTER INSERT ON ${table} BEGIN INSERT INTO ${table}_fts(rowid, ${cols}) VALUES (new.id, ${values("new")}); END;
      CREATE TRIGGER ${table}_ad AFTER DELETE ON ${table} BEGIN ${del} END;`;
  })
  .join("\n");

const writeV1 = Effect.fn("test.wetten.v1")(function* (fts: boolean) {
  const db = yield* Effect.promise(() => openDb(join(world().cacheDir, INDEX_FILE)));
  db.exec(V1);
  if (fts) db.exec(V1_FTS);
  db.exec(`INSERT INTO meta VALUES ('fts', '${fts ? 1 : 0}'), ('generation', '1'), ('last_gen', '1'), ('built_at', '1'), ('coverage_from', '2026-12-18'), ('coverage_to', '2026-12-18')`);
  db.prepare("INSERT INTO versions (gen, bwb_id, geldig_vanaf, titel, type, rechtsgebied, overheidsdomein, zicht_vanaf, toestand_uri, xml_url, modified) VALUES (1, ?, '2020-01-01', ?, 'wet', '[]', '[]', '2020-01-01', '', ?, '2026-01-01')").run(AWB.bwbId, AWB.titel, AWB.xmlUrl);
  db.prepare("INSERT INTO laws VALUES (?, ?, ?, NULL, 1, 1)").run(AWB.xmlUrl, AWB.bwbId, AWB.titel);
  db.exec(`INSERT INTO artikelen (xml_url, seq, nr, label, pad, in_bijlage, status, leden, tekst) VALUES ('${AWB.xmlUrl}', 0, '1:1', 'Artikel 1:1', '', 0, 'geldend', '[]', 'oud')`);
  db.close();
});

/**
 * The stored laws as 0.11.0 makes and uses them, copied from its source (not imported: the source has moved on). The
 * other tables are those of V1.
 */
const V0_11_LAWS = `
  CREATE TABLE IF NOT EXISTS stored_laws (xml_url TEXT PRIMARY KEY, bwb_id TEXT NOT NULL, titel TEXT NOT NULL,
    citeertitel TEXT, geldig_vanaf TEXT NOT NULL, geldig_tot TEXT, bytes INTEGER NOT NULL, read_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS stored_laws_read ON stored_laws(read_at);
  CREATE INDEX IF NOT EXISTS stored_laws_bwb ON stored_laws(bwb_id, geldig_vanaf);
  CREATE TABLE IF NOT EXISTS stored_artikelen (id INTEGER PRIMARY KEY, xml_url TEXT NOT NULL, seq INTEGER NOT NULL,
    nr TEXT NOT NULL, label TEXT NOT NULL, kop TEXT, pad TEXT NOT NULL, in_bijlage INTEGER NOT NULL,
    in_werking TEXT, bron TEXT, status TEXT NOT NULL, leden TEXT NOT NULL, tekst TEXT NOT NULL,
    UNIQUE (xml_url, seq));
  CREATE INDEX IF NOT EXISTS stored_artikelen_nr ON stored_artikelen(xml_url, nr COLLATE NOCASE);
`;

const V0_11_LAWS_FTS = `
  CREATE VIRTUAL TABLE IF NOT EXISTS stored_artikelen_fts USING fts5(kop, tekst, content='stored_artikelen', content_rowid='id', tokenize="unicode61 remove_diacritics 2");
  CREATE TRIGGER IF NOT EXISTS stored_artikelen_ai AFTER INSERT ON stored_artikelen BEGIN INSERT INTO stored_artikelen_fts(rowid, kop, tekst) VALUES (new.id, new.kop, new.tekst); END;
  CREATE TRIGGER IF NOT EXISTS stored_artikelen_ad AFTER DELETE ON stored_artikelen BEGIN INSERT INTO stored_artikelen_fts(stored_artikelen_fts, rowid, kop, tekst) VALUES ('delete', old.id, old.kop, old.tekst); END;
`;

const OLD_LAW = version("BWBR0000011", "Wet van toen", { xmlUrl: "https://repository.test/bwb/BWBR0000011/2020-01-01_1/xml/BWBR0000011_2020-01-01_1.xml" });

/** How 0.11.0 stores a law: the eight columns it knows, by name. */
function putAs011(db: SqliteDb, v: BwbVersion, tekst: string): void {
  db.prepare("DELETE FROM stored_artikelen WHERE xml_url = ?").run(v.xmlUrl);
  db.prepare("INSERT INTO stored_artikelen (xml_url, seq, nr, label, kop, pad, in_bijlage, in_werking, bron, status, leden, tekst) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(v.xmlUrl, 0, "1", "Artikel 1", null, "", 0, null, null, "geldend", "[]", tekst);
  db.prepare("INSERT OR REPLACE INTO stored_laws (xml_url, bwb_id, titel, citeertitel, geldig_vanaf, geldig_tot, bytes, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(v.xmlUrl, v.bwbId, v.titel, null, v.geldigVanaf, v.geldigTot, 1, 1);
}

/** A file made by 0.11.0 with one stored law. */
const write011 = Effect.fn("test.wetten.v0_11")(function* (fts: boolean) {
  yield* writeV1(fts);
  const db = yield* Effect.promise(() => openDb(join(world().cacheDir, INDEX_FILE)));
  db.exec(V0_11_LAWS);
  if (fts) db.exec(V0_11_LAWS_FTS);
  putAs011(db, OLD_LAW, "besluit van toen");
  db.close();
});

/** What a 0.11.0 process does on a file that is already there: its CREATEs, a store and its read. */
const as011 = Effect.fn("test.wetten.old_0_11")(function* (fts: boolean, v: BwbVersion) {
  const db = yield* Effect.promise(() => openDb(join(world().cacheDir, INDEX_FILE)));
  openAsOld(db, fts);
  db.exec(V0_11_LAWS);
  if (fts) db.exec(V0_11_LAWS_FTS);
  putAs011(db, v, "besluit opnieuw");
  const rows = db
    .prepare("SELECT a.tekst, l.bwb_id, coalesce(l.citeertitel, l.titel) AS law_titel, l.geldig_vanaf, l.xml_url FROM stored_artikelen a JOIN stored_laws l ON l.xml_url = a.xml_url ORDER BY a.tekst")
    .all<{ tekst: string }>()
    .map((r) => r.tekst);
  db.close();
  return rows;
});

/** The hits for "besluit" as `[regeling, zichtVanaf or "-"]`, by regeling. */
function seenFrom(db: IndexDb): Effect.Effect<[string, string][]> {
  return db.searchAllArtikelen("besluit", 10, "2026-12-18").pipe(
    Effect.map((hits) => hits.map((h): [string, string] => [h.bwbId, h.zichtVanaf ?? "-"]).sort(([a], [b]) => a.localeCompare(b))),
  );
}

/** What a released version runs on every open: it deletes a file of another user_version, then adds what is missing. */
function openAsOld(db: SqliteDb, fts: boolean): void {
  const version = db.prepare("PRAGMA user_version").get<{ user_version: number }>()?.user_version;
  if (version !== 1) throw new Error(`an older process would delete a file of version ${version}`);
  db.exec(V1.replaceAll("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "));
  if (fts) db.exec(V1_FTS.replace(/CREATE (VIRTUAL TABLE|TRIGGER) /g, "CREATE $1 IF NOT EXISTS "));
}

/** What an older process sees after it stores a law of its own, the way it does. */
const asOld = Effect.fn("test.wetten.old")(function* (fts: boolean) {
  const db = yield* Effect.promise(() => openDb(join(world().cacheDir, INDEX_FILE)));
  openAsOld(db, fts);
  db.prepare("INSERT OR REPLACE INTO laws (xml_url, bwb_id, titel, citeertitel, bytes, read_at) VALUES ('old', ?, 'Oude wet', NULL, 1, 1)").run(AWB.bwbId);
  db.prepare("DELETE FROM artikelen WHERE xml_url = 'old'").run();
  db.exec("INSERT INTO artikelen (xml_url, seq, nr, label, pad, in_bijlage, status, leden, tekst) VALUES ('old', 0, '1', 'Artikel 1', '', 0, 'geldend', '[]', 'oud')");
  const versions = db.prepare("SELECT bwb_id FROM versions").all<{ bwb_id: string }>().map((r) => r.bwb_id);
  const artikelen = db.prepare("SELECT tekst FROM artikelen ORDER BY xml_url").all<{ tekst: string }>().map((r) => r.tekst);
  db.close();
  return { versions, artikelen };
});

/** What this version answers on a file an older one wrote: the versions, and its own laws stored anew. */
const asNew = Effect.fn("test.wetten.new")(function* (db: IndexDb) {
  const versions = yield* db.search({ query: "bestuursrecht", peildatum: "2026-12-18", max: 5 });
  const generation = (yield* db.state()).generation;
  const old = yield* db.getLaw(AWB.bwbId, AWB.xmlUrl);
  yield* db.putLaw(AWB, AWB_TEKST);
  const stored = yield* db.searchArtikelen(AWB.bwbId, AWB.xmlUrl, "belangen");
  return { versions: versions.map((v) => v.bwbId), generation, old, stored: stored.map((a) => a.nr) };
});

const SHARED = { versions: [AWB.bwbId], generation: 1, old: undefined, stored: ["3:4"] };

const userVersionOf = () => Effect.promise(() => header(join(world().cacheDir, INDEX_FILE))).pipe(Effect.map((h) => h.version));

const OPENER = join(import.meta.dir, "..", "..", "support", "wetten-open.ts");

/** Two children that wait for each other and then open the index of `cacheDir`. */
async function openTwice(cacheDir: string): Promise<{ code: number; seen: unknown }[]> {
  const go = join(cacheDir, "go");
  const children = ["a", "b"].map((id) => Bun.spawn([process.execPath, OPENER, cacheDir, go, id], { stdout: "pipe", stderr: "inherit" }));
  const readers = children.map((c) => c.stdout.getReader());
  await Promise.all(readers.map((r) => r.read())); // "ready"
  await Bun.write(go, "");
  return Promise.all(
    children.map(async (child, i) => {
      let out = "";
      for (let r = await readers[i]?.read(); r && !r.done; r = await readers[i]?.read()) out += new TextDecoder().decode(r.value);
      return { code: await child.exited, seen: out.trim() ? (JSON.parse(out.trim()) as unknown) : out };
    }),
  );
}

describe("old and new processes share one file", () => {
  test.each([
    ["with FTS5", true, {}],
    ["without FTS5", false, { fts: false }],
  ])("%s: new reads what old wrote, and old goes on", async (_name, fts, options) => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* writeV1(fts);
        const db = yield* openIndexDb(options);
        const fresh = yield* asNew(db);
        const old = yield* asOld(fts);
        const again = yield* db.getArtikel(AWB.bwbId, AWB.xmlUrl, "3:4");
        yield* db.close();
        return { fresh, old, again: again?.artikel.nr, version: yield* userVersionOf() };
      }),
    );
    expect(out.fresh).toEqual(SHARED);
    expect(out.old).toEqual({ versions: [AWB.bwbId], artikelen: ["oud", "oud"] });
    expect(out).toMatchObject({ again: "3:4", version: 1 });
  });

  test.each([true, false])("old opens a file new wrote and keeps the versions, fts %p", async (fts) => {
    const out = await runTest(
      Effect.gen(function* () {
        const db = yield* openIndexDb({ fts });
        yield* seed(db, [AWB]);
        yield* db.putLaw(AWB, AWB_TEKST);
        const old = yield* asOld(fts);
        const mine = yield* db.searchArtikelen(AWB.bwbId, AWB.xmlUrl, "belangen");
        yield* db.close();
        return { old, mine: mine.map((a) => a.nr) };
      }),
    );
    expect(out).toEqual({ old: { versions: [AWB.bwbId], artikelen: ["oud"] }, mine: ["3:4"] });
  });

  test("a file left at version 2 (never released) is brought back, versions kept", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* writeV1(true);
        const raw = yield* Effect.promise(() => openDb(join(world().cacheDir, INDEX_FILE)));
        raw.exec("PRAGMA user_version = 2");
        raw.close();
        const db = yield* openIndexDb();
        const fresh = yield* asNew(db);
        const old = yield* asOld(true);
        yield* db.close();
        return { fresh, old };
      }),
    );
    expect(out.fresh).toEqual(SHARED);
    expect(out.old).toEqual({ versions: [AWB.bwbId], artikelen: ["oud"] });
  });

  test.each([true, false])("a 0.11.0 file: its stored law is found without a seen date, a new one has it, fts %p", async (fts) => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* write011(fts);
        const db = yield* openIndexDb({ fts });
        const before = yield* seenFrom(db);
        yield* db.putLaw({ ...AWB, zichtVanaf: "2026-02-01" }, AWB_TEKST);
        const after = yield* seenFrom(db);
        const [hit] = yield* db.searchAllArtikelen("besluit toen", 1, "2026-12-18");
        yield* db.close();
        return { before, after, hasKey: hit !== undefined && "zichtVanaf" in hit, version: yield* userVersionOf() };
      }),
    );
    expect(out.before).toEqual([["BWBR0000011", "-"]]);
    // AWB_TEKST has two artikelen with "besluit"
    expect(out.after).toEqual([["BWBR0000011", "-"], [AWB.bwbId, "2026-02-01"], [AWB.bwbId, "2026-02-01"]]);
    expect(out).toMatchObject({ hasKey: false, version: 1 });
  });

  test.each([true, false])("0.11.0 goes on beside the new handle; the row it replaces loses the seen date, fts %p", async (fts) => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* write011(fts);
        const db = yield* openIndexDb({ fts });
        const law = { ...OLD_LAW, zichtVanaf: "2026-02-01" };
        yield* db.putLaw(law, { artikelen: [artikel("1", "besluit nieuw")] });
        const stored = yield* seenFrom(db);
        const old = yield* as011(fts, law);
        const replaced = yield* seenFrom(db);
        yield* db.putLaw(law, { artikelen: [artikel("1", "besluit nieuw")] });
        const again = yield* seenFrom(db);
        yield* db.close();
        return { stored, old, replaced, again };
      }),
    );
    expect(out).toEqual({
      stored: [["BWBR0000011", "2026-02-01"]],
      old: ["besluit opnieuw"],
      replaced: [["BWBR0000011", "-"]],
      again: [["BWBR0000011", "2026-02-01"]],
    });
  });

  test.each([true, false])("0.11.0 has the file open while the column is added: its cached statements go on, fts %p", async (fts) => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* write011(fts);
        const old = yield* Effect.promise(() => openDb(join(world().cacheDir, INDEX_FILE)));
        // the adapter caches statements by SQL: these are prepared on the table without the column
        putAs011(old, OLD_LAW, "besluit eerst");
        const db = yield* openIndexDb({ fts });
        yield* db.putLaw({ ...AWB, zichtVanaf: "2026-02-01" }, { artikelen: [artikel("1", "besluit nieuw")] });
        putAs011(old, OLD_LAW, "besluit daarna");
        const columns = old.prepare("PRAGMA table_info(stored_laws)").all<{ name: string }>().map((c) => c.name);
        old.close();
        const seen = yield* seenFrom(db);
        const [hit] = yield* db.searchAllArtikelen("daarna", 1, "2026-12-18");
        yield* db.close();
        return { seen, tekst: hit?.artikel.tekst, added: columns.includes("zicht_vanaf") };
      }),
    );
    expect(out).toEqual({ seen: [["BWBR0000011", "-"], [AWB.bwbId, "2026-02-01"]], tekst: "besluit daarna", added: true });
  });

  test.each([
    ["an old", writeV1],
    ["a 0.11.0", write011],
  ])("two processes opening %s file at the same moment both use it", async (_name, write) => {
    const out = await runTest(
      Effect.gen(function* () {
        yield* write(true);
        return yield* Effect.promise(() => openTwice(world().cacheDir));
      }),
    );
    const want = { code: 0, seen: { available: true, generation: 1, stored: 1 } };
    expect(out).toEqual([want, want]);
  });

  test("laws are looked up by regeling and date through an index", async () => {
    const names = await runTest(
      Effect.gen(function* () {
        const db = yield* openIndexDb();
        yield* db.state();
        yield* db.close();
        const raw = yield* Effect.promise(() => openDb(join(world().cacheDir, INDEX_FILE)));
        const rows = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'stored_laws'").all<{ name: string }>();
        raw.close();
        return rows.map((r) => r.name);
      }),
    );
    expect(names).toContain("stored_laws_bwb");
  });
});
