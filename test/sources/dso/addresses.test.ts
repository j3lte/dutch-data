/** Every `onderdeel` and `artikel` that a dso tool prints is found by `dso_text` as that same part. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { reduceAnnotations } from "../../../src/sources/dso/annotations.ts";
import { findPlanPart, headingOf, planAddresses, reduceTexts, type PlanText } from "../../../src/sources/dso/plan-text.ts";
import { selectRules } from "../../../src/sources/dso/rules.ts";
import { addresses, findPart, reduceStructure, type Structure } from "../../../src/sources/dso/structure.ts";
import { drive, runTest } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";
import { atNow, BOTH, call, callE, checkWire, notes, objectsArtikelen, route, type Obj } from "./helpers.ts";

/** [type, id, number, title, children] */
type Node = [type: string, id: string, nummer: string, titel: string, children?: Node[]];

function component([type, identificatie, nummer, titel, children = []]: Node): unknown {
  const kop = `<Kop>${nummer ? `<Nummer>${nummer}</Nummer>` : ""}${titel ? `<Opschrift>${titel}</Opschrift>` : ""}</Kop>`;
  return { type, identificatie, kop, inhoud: `<Inhoud><Al>Tekst van ${identificatie}.</Al></Inhoud>`, _embedded: { documentComponenten: children.map(component) } };
}

/** A visie, and the names that can clash. */
const AWKWARD: Node[] = [
  ["DIVISIE", "s", "", "Samenvatting"],
  ["DIVISIE", "d1", "1.", "Opgaven", [["DIVISIETEKST", "i1", "", "Inleiding"], ["DIVISIETEKST", "n1", "", ""]]],
  ["DIVISIE", "d2", "2.", "Keuzes", [["DIVISIETEKST", "i2", "", "Inleiding"], ["DIVISIETEKST", "n2", "", ""]]],
  ["DIVISIETEKST", "t1", "1", "Wonen"],
  ["DIVISIETEKST", "t2", "1", "Werken"],
  ["HOOFDSTUK", "h", "1", "Algemeen", [["AFDELING", "af", "1.1", "Begrippen", [["ARTIKEL", "a", "1.1", "Begripsbepalingen"]]]]],
  ["ARTIKEL", "b", "1.1", "Dubbel"],
  ["DIVISIETEKST", "x", "", "Hoofdstuk 9"],
];

const reply = { _embedded: { documentComponenten: AWKWARD.map(component) } };
const STRUCTURES: [string, Structure][] = [
  ["utrecht", reduceStructure(fixture("structure-utrecht"))],
  ["eindhoven", reduceStructure(fixture("structure-eindhoven"))],
  ["giethoorn", reduceStructure(fixture("structure-giethoorn"))],
  ["awkward", reduceStructure(reply)],
];

const found = (s: Structure, onderdeel: string) => {
  const got = findPart(s, onderdeel);
  return "deel" in got ? got.deel.wId : got;
};

describe.each(STRUCTURES)("the parts of %s", (_name, structure) => {
  test("each name finds its part, also with its heading", () => {
    for (const [part, address] of addresses(structure)) {
      expect([address, found(structure, address)]).toEqual([address, part.wId]);
      expect(found(structure, `${address} ${part.titel}`)).toBe(part.wId);
    }
  });
});

test("the names of unnumbered and repeated parts", () => {
  expect([...addresses(reduceStructure(reply)).values()]).toEqual([
    "Samenvatting",
    "divisie 1.",
    "Inleiding #1",
    "divisietekst #1",
    "divisie 2.",
    "Inleiding #2",
    "divisietekst #2",
    "divisietekst 1 #1",
    "divisietekst 1 #2",
    "hoofdstuk 1",
    "afdeling 1.1",
    "artikel 1.1 #1",
    "artikel 1.1 #2",
    "Hoofdstuk 9",
  ]);
});

test.each([
  ["annotations-utrecht", "structure-utrecht"],
  ["annotations-eindhoven", "structure-eindhoven"],
  ["annotations-giethoorn", "structure-giethoorn"],
])("the artikelen of the rules in %s are found", (annotations, structureName) => {
  const structure = reduceStructure(fixture(structureName));
  for (const zoek of [undefined, "de"]) {
    const got = selectRules(reduceAnnotations(fixture(annotations)), structure, { max: 100, ...(zoek ? { zoek } : {}) });
    const rows = [...got.hierSpecifiek, ...got.alleenActiviteit, ...(got.heleGebiedTreffers ?? [])];
    for (const row of rows) expect([row.artikel, found(structure, row.artikel)]).toEqual([row.artikel, row.wId]);
    for (const artikel of got.normen.flatMap((n) => n.artikelen)) expect(found(structure, artikel)).toBeString();
    for (const chapter of got.heleGebied.filter((c) => c.hoofdstuk.startsWith("Hoofdstuk"))) expect(found(structure, chapter.hoofdstuk)).toBeString();
  }
});

/** A plan of made-up parts: [title, title of the part above it]. */
function madePlan(...parts: [titel: string, above?: string][]): PlanText {
  const teksten = parts.map(([titel, above], i) => ({ id: `${i}`, titel, volgnummer: i + 2, kruimelpad: [{ id: "r", titel: "Regels" }, ...(above ? [{ id: above, titel: above }] : [])] }));
  return reduceTexts([{ _embedded: { teksten }, _links: {} }]);
}

const PLANS: [string, PlanText][] = [
  ["actualisering", reduceTexts([fixture("texts-actualisering-1"), fixture("texts-actualisering-2")])],
  ["repeats", madePlan(["Artikel 1 Begrippen"], ["Bijlage"], ["Bijlage"], ["Artikel 1 Begrippen"], ["Artikel 2 Slot"], [""])],
];

describe.each(PLANS)("the parts of plan %s", (_name, plan) => {
  test("each name and each shown heading finds its part", () => {
    for (const [part, address] of planAddresses(plan)) {
      expect([address, findPlanPart(plan, address)]).toEqual([address, { hits: [part], above: false }]);
      expect(findPlanPart(plan, headingOf(plan, part)).hits).toEqual([part]);
    }
  });
});

test("the artikel numbers of zoning are found, also with a leading zero", () => {
  const artikelen = objectsArtikelen();
  expect(artikelen.length).toBeGreaterThan(0);
  const plan = madePlan(...artikelen.map((n): [string] => [`Artikel ${Number.isNaN(Number(n)) ? n : Number(n)} Bestemming`]));
  for (const n of [...artikelen, ...artikelen.map((a) => `0${a}`)]) expect(findPlanPart(plan, `artikel ${n}`).hits).toHaveLength(1);
});

describe("through dso_text", () => {
  const document = "/akn/nl/act/gm0344/2020/omgevingsplan";
  const p = (r: { path: string }) => (r.path.endsWith("/documentstructuur") ? reply : undefined);
  const read = (onderdeel: string) => call("dso_text", { document, onderdeel }, { p });

  // one set of services for all reads: one per read took 0.7 s, and more than the test's 5 s on a busy machine
  test("each row of the contents and of a search is read as that part", async () => {
    const ask = (input: Obj) => callE("dso_text", { document, ...input });
    const reads = Effect.gen(function* () {
      const contents = yield* ask({});
      const search = yield* ask({ zoek: "tekst" });
      const rows: Obj[] = [...contents.inhoud, ...search.treffers];
      return yield* Effect.forEach(rows, ({ onderdeel }) =>
        Effect.gen(function* () {
          const out = yield* ask({ onderdeel });
          return { onderdeel, out, again: yield* ask({ onderdeel: out.onderdeel }) };
        }),
      );
    });
    const got = await runTest(drive(atNow(reads)), { route: route({ p }), env: BOTH, clock: "test" });
    checkWire();
    expect(got.length).toBeGreaterThan(10);
    for (const { onderdeel, out, again } of got) {
      expect(out.onderdeel).toStartWith(onderdeel);
      expect(again.tekst).toBe(out.tekst);
    }
  });

  test("a title that occurs twice gives rows that can each be read", async () => {
    const out = await read("Inleiding");
    expect(out.meerdere.map((r: Obj) => r.onderdeel)).toEqual(["Inleiding #1", "Inleiding #2"]);
    expect((await read("Inleiding #2")).tekst).toContain("Tekst van i2.");
  });

  test("a heading that ends in a word on -de is not taken for a lid", async () => {
    const waarde = { _embedded: { documentComponenten: [component(["ARTIKEL", "w", "5", "Archeologische waarde"])] } };
    const out = await call("dso_text", { document, onderdeel: "artikel 5 Archeologische waarde lid 99" }, { p: (r) => (r.path.endsWith("/documentstructuur") ? waarde : undefined) });
    expect(out.onderdeel).toBe("artikel 5 Archeologische waarde");
    expect(notes(out)).toContain("No part that was read is called artikel 5 Archeologische waarde lid 99: shown is the part above it.");
  });

  test("a number alone is the article, with the other part of that number named", async () => {
    const out = await call("dso_text", { document, onderdeel: "22.1" });
    expect(out.onderdeel).toStartWith("artikel 22.1 ");
    expect(notes(out)).toContain("There is also afdeling 22.1.");
  });
});
