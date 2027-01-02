// How the input is resolved: PDOK first, the BAG for what PDOK does not know or cannot answer.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { kadasterHistory } from "../../../src/sources/kadaster/history.ts";
import { runDriven, text, world, type Route } from "../../support/effect.ts";
import { DOC, NEW, NEW_NUM, OLD, OLD_NUM, PAND, split, STREET } from "./scenes.ts";
import { atAddress, BASE, embedded, KEY, lvc, num, opr, pand, route, square, vbo, type Doc, type Fake, EMPTY } from "./world.ts";

const ENV = { KADASTER_BAG_API_KEY: KEY };

function run(effect: Effect.Effect<any, any, any>, fake: Route): Promise<any> {
  return runDriven(effect as never, { route: fake, env: ENV });
}

function ask(fake: Fake, adres: string, datum?: string): Promise<any> {
  return run(kadasterHistory({ adres, ...(datum ? { datum } : {}) }), route(fake));
}

function refusal(fake: Fake, adres: string): Promise<any> {
  return run(Effect.flip(kadasterHistory({ adres })), route(fake));
}

function bagCalls(): string[] {
  return world().calls.filter((c) => c.url.startsWith(BASE)).map((c) => c.url.slice(BASE.length + 1));
}

const byPostcode = (postcode: string, nr: number, day = "") => `nummeraanduidingen?postcode=${postcode}&huisnummer=${nr}${day}&pageSize=100`;
const byStreet = (place: string, street: string, nr: number, day = "") => `nummeraanduidingen?woonplaatsNaam=${place}&openbareRuimteNaam=${street}&huisnummer=${nr}${day}&pageSize=100`;
const objectsOf = (nummeraanduiding: string, day = "") => `adresseerbareobjecten?nummeraanduidingIdentificatie=${nummeraanduiding}${day}`;
const found = (...items: ReturnType<typeof num>[]) => embedded("nummeraanduidingen", items);
const streetHistory = (id: string, ...names: string[]) => lvc(...names.map((name, i) => opr(id, name, { begin: `19${90 + i}-01-01`, ...(i < names.length - 1 ? { end: `19${91 + i}-01-01` } : {}), versie: i + 1 })));

const DAM_NUM = "0363200000000001";
const KALVER_NUM = "0363200000000002";
const DAM = "0363300000000001";
const KALVER = "0363300000000002";
const DAM_OBJECT = "0363010000000001";
const KALVER_OBJECT = "0363010000000002";

const number = (id: string, street: string, over: Partial<Parameters<typeof num>[2]> = {}, status = "Naamgeving uitgegeven") =>
  num(id, status, { begin: "2010-01-01", nr: 1, postcode: "1012JS", street, ...over });
const home = (id: string, adres: string, status = "Verblijfsobject in gebruik") => vbo(id, status, { begin: "2010-01-01", adres });

/** Two addresses with one number: Dam 1 at the postcode, Kalverstraat 1 by its street. */
function damAndKalver(): Fake {
  return {
    pdok: () => [],
    bag: {
      [byPostcode("1012JS", 1)]: found(number(DAM_NUM, DAM)),
      [byStreet("Amsterdam", "Kalverstraat", 1)]: found(number(KALVER_NUM, KALVER, { postcode: "1012NX" })),
      [`openbareruimten/${DAM}/lvc`]: streetHistory(DAM, "Dam"),
      [`openbareruimten/${KALVER}/lvc`]: streetHistory(KALVER, "Kalverstraat"),
      [objectsOf(DAM_NUM)]: atAddress(home(DAM_OBJECT, DAM_NUM)),
      [objectsOf(KALVER_NUM)]: atAddress(home(KALVER_OBJECT, KALVER_NUM)),
      [`verblijfsobjecten/${DAM_OBJECT}/lvc`]: lvc(home(DAM_OBJECT, DAM_NUM)),
      [`verblijfsobjecten/${KALVER_OBJECT}/lvc`]: lvc(home(KALVER_OBJECT, KALVER_NUM)),
      [`nummeraanduidingen/${DAM_NUM}/lvc`]: lvc(number(DAM_NUM, DAM)),
      [`nummeraanduidingen/${KALVER_NUM}/lvc`]: lvc(number(KALVER_NUM, KALVER, { postcode: "1012NX" })),
    },
  };
}

describe("a typed street next to a postcode", () => {
  test("another street at the postcode: the street and place are searched", async () => {
    const r = await ask(damAndKalver(), "Kalverstraat 1, 1012JS Amsterdam");
    expect(r.object.identificatie).toBe(KALVER_OBJECT);
  });

  test("the postcode alone takes what is there", async () => {
    const r = await ask(damAndKalver(), "1012JS 1");
    expect(r.object.identificatie).toBe(DAM_OBJECT);
  });

  test("a former name of the street at the postcode counts", async () => {
    const fake = damAndKalver();
    fake.bag[`openbareruimten/${DAM}/lvc`] = streetHistory(DAM, "Arena boulevard", "Dam");
    const r = await ask(fake, "Arena Boulevard 1, 1012JS Amsterdam");
    expect(r.object.identificatie).toBe(DAM_OBJECT);
    expect(bagCalls()).not.toContain(byStreet("Amsterdam", "Arena%20Boulevard", 1));
  });

  test("nothing by street: the postcode is asked on two days, and the object at the postcode is not taken", async () => {
    const fake = damAndKalver();
    for (const day of ["", "&geldigOp=2015-01-01"]) fake.bag[byStreet("Amsterdam", "Kalverstraat", 1, day)] = EMPTY;
    const e = await refusal(fake, "Kalverstraat 1, 1012JS Amsterdam");
    expect(e.message).toBe("address not found: Kalverstraat 1, 1012JS Amsterdam");
    expect(bagCalls().filter((c) => c.startsWith("nummeraanduidingen?"))).toEqual([byPostcode("1012JS", 1), byStreet("Amsterdam", "Kalverstraat", 1), byStreet("Amsterdam", "Kalverstraat", 1, "&geldigOp=2015-01-01")]);
  });
});

describe("a renamed street at a postcode", () => {
  const OUD = "0363300000000009";
  const OUD_NUM = "0363200000000009";

  /** A withdrawn "Oudstraat 1" and an issued "Dam 1" share a postcode and one object. */
  function renamed(): Fake {
    const fake = damAndKalver();
    fake.bag[byPostcode("1012JS", 1)] = found(number(DAM_NUM, DAM), number(OUD_NUM, OUD, { begin: "2000-01-01" }, "Naamgeving ingetrokken"));
    fake.bag[`openbareruimten/${OUD}/lvc`] = streetHistory(OUD, "Oudstraat");
    fake.bag[objectsOf(OUD_NUM)] = atAddress(home(DAM_OBJECT, DAM_NUM));
    return fake;
  }

  test("the hit whose street had the typed name is taken, also when it is withdrawn", async () => {
    const r = await ask(renamed(), "Oudstraat 1, 1012JS Amsterdam");
    expect(r.object.identificatie).toBe(DAM_OBJECT);
    expect(bagCalls()).toContain(objectsOf(OUD_NUM));
  });

  test("at most three streets are looked up", async () => {
    const fake = damAndKalver();
    const ids = [1, 2, 3, 4].map((i) => `036330000000001${i}`);
    fake.bag[byPostcode("1012JS", 1)] = found(...ids.map((id, i) => number(`036320000000001${i}`, id)));
    for (const id of ids) fake.bag[`openbareruimten/${id}/lvc`] = streetHistory(id, "Andere");
    for (const day of ["", "&geldigOp=2015-01-01"]) fake.bag[byStreet("Amsterdam", "Nergens", 1, day)] = EMPTY;
    await refusal(fake, "Nergens 1, 1012JS Amsterdam");
    expect(bagCalls().filter((c) => c.startsWith("openbareruimten/"))).toHaveLength(3);
  });

  test("nothing found: the hint names the street at the postcode", async () => {
    const fake = damAndKalver();
    for (const day of ["", "&geldigOp=2015-01-01"]) fake.bag[byStreet("Amsterdam", "Kalverstraat", 1, day)] = EMPTY;
    const e = await refusal(fake, "Kalverstraat 1, 1012JS Amsterdam");
    expect(e.hint).toContain("The BAG has Dam 1 at 1012JS.");
  });
});

describe("a postcode after the number", () => {
  test.each(["Dam 1, 1012JS", "Dam 1, Amsterdam 1012JS", "Dam 1, Amsterdam, 1012JS", "Dam 1, Amsterdam 1012 js"])("%s is searched by the postcode", async (input) => {
    const r = await ask(damAndKalver(), input);
    expect(r.object.identificatie).toBe(DAM_OBJECT);
    expect(bagCalls()[0]).toBe(byPostcode("1012JS", 1));
  });

  test("street and place are searched without it", async () => {
    const fake = damAndKalver();
    const r = await ask(fake, "Kalverstraat 1, Amsterdam 1012JS");
    expect(r.object.identificatie).toBe(KALVER_OBJECT);
    expect(bagCalls()).toContain(byStreet("Amsterdam", "Kalverstraat", 1));
  });

  test.each(["Amsterdam 0123AB", "Oord 1012 entree", "Oord A1012JS"])("%s holds no postcode: it stays the place", async (plaats) => {
    await refusal({ bag: {}, pdok: () => [] }, `Dam 1, ${plaats}`);
    expect(bagCalls()[0]).toBe(byStreet(plaats.replaceAll(" ", "%20"), "Dam", 1));
  });

  test("a standplaats at an address", async () => {
    const fake = damAndKalver();
    const id = "0363030000000001";
    const plek = { standplaats: { identificatie: id, status: "Plaats aangewezen", heeftAlsHoofdAdres: DAM_NUM, voorkomen: { versie: 1, beginGeldigheid: "2010-01-01" } } };
    fake.bag[objectsOf(DAM_NUM)] = embedded("adresseerbareObjecten", [{ standplaats: plek }]);
    fake.bag[`standplaatsen/${id}/lvc`] = lvc(plek);
    expect((await ask(fake, "1012JS 1")).object).toMatchObject({ soort: "standplaats", identificatie: id });
  });

  test("only a postcode after the number: no search by place", async () => {
    const e = await refusal({ bag: { [byPostcode("1012JS", 1)]: EMPTY }, pdok: () => [] }, "Dam 1, 1012JS");
    expect(e.message).toStartWith("address not found");
    expect(bagCalls()).toEqual([byPostcode("1012JS", 1)]);
  });

  test("a street by name: the postcode is no woonplaats", async () => {
    const bag = { "openbareruimten?woonplaatsNaam=Amsterdam&openbareRuimteNaam=Dam&pageSize=100": embedded("openbareruimten", [opr(DAM, "Dam", { begin: "1990-01-01" })]), [`openbareruimten/${DAM}/lvc`]: streetHistory(DAM, "Dam") };
    expect((await ask({ bag, pdok: () => [] }, "Dam, 1012JS Amsterdam")).object.identificatie).toBe(DAM);
    await refusal({ bag: {}, pdok: () => [] }, "Dam, 1012JS");
    expect(bagCalls()).toEqual([]);
  });
});

describe("the days of an address search", () => {
  const DAY = "2011-01-01";
  const on = `&geldigOp=${DAY}`;

  test("the postcode is searched on the asked day", async () => {
    const fake = damAndKalver();
    fake.bag[byPostcode("1012JS", 1, on)] = found(number(DAM_NUM, DAM));
    fake.bag[byPostcode("1012JS", 1)] = EMPTY;
    const r = await ask(fake, "1012JS 1", DAY);
    expect(r.object.identificatie).toBe(DAM_OBJECT);
  });

  test("an object that the address had only on the asked day is found", async () => {
    const fake = damAndKalver();
    fake.bag[byPostcode("1012JS", 1, on)] = found(number(DAM_NUM, DAM));
    fake.bag[objectsOf(DAM_NUM)] = EMPTY;
    fake.bag[objectsOf(DAM_NUM, on)] = atAddress(home(DAM_OBJECT, DAM_NUM));
    const r = await ask(fake, "1012JS 1", DAY);
    expect(r.object.identificatie).toBe(DAM_OBJECT);
  });

  test("a cut list with a hit that has no object is not \"too many\"", async () => {
    const page = { ...found(number(DAM_NUM, DAM)), _links: { next: { href: "u" } } };
    const e = await refusal({ bag: { [byPostcode("1012JS", 1)]: page, [objectsOf(DAM_NUM)]: EMPTY }, pdok: () => [] }, "1012JS 1");
    expect(e.message).toStartWith("address not found");
  });

  test("PDOK fails on the street after a miss: its name is on the failure", async () => {
    const fake = { bag: { [byStreet("Nijmegen", "Plein", 1944)]: EMPTY, [byStreet("Nijmegen", "Plein", 1944, "&geldigOp=2015-01-01")]: EMPTY } };
    const bag = route(fake);
    const pdok: Route = (url, call) => {
      if (url.hostname !== "api.pdok.nl") return bag(url, call);
      return url.searchParams.get("fq")?.startsWith("type:weg") ? text("down", 500) : bag(url, call);
    };
    const e = await run(Effect.flip(kadasterHistory({ adres: "Plein 1944, Nijmegen" })), pdok);
    expect(e.message).toStartWith("PDOK address search: ");
  });

  test("four digits go to the street search", async () => {
    const e = await refusal({ bag: {}, pdok: () => [] }, "3511");
    expect(e.message).toBe("no street found: 3511");
  });
});

describe("the search in the BAG", () => {
  test("Den Haag is 's-Gravenhage there", async () => {
    const fake: Fake = { bag: {}, pdok: () => [] };
    for (const day of ["", "&geldigOp=2015-01-01"]) fake.bag[byStreet("%27s-Gravenhage", "Oudstraat", 1, day)] = EMPTY;
    const e = await refusal(fake, "Oudstraat 1, Den Haag");
    expect(e.message).toBe("address not found: Oudstraat 1, Den Haag");
    expect(bagCalls()).toEqual([byStreet("%27s-Gravenhage", "Oudstraat", 1), byStreet("%27s-Gravenhage", "Oudstraat", 1, "&geldigOp=2015-01-01")]);
  });

  test("a street by name in Den Haag too", async () => {
    const fake: Fake = { bag: { "openbareruimten?woonplaatsNaam=%27s-Gravenhage&openbareRuimteNaam=Spui&pageSize=100": embedded("openbareruimten", [opr(DAM, "Spui", { begin: "1972-01-24" })]), [`openbareruimten/${DAM}/lvc`]: streetHistory(DAM, "Spui") }, pdok: () => [] };
    const r = await ask(fake, "Spui, Den Haag");
    expect(r.object.identificatie).toBe(DAM);
  });

  test("a hit without an object goes on to the next day", async () => {
    const fake = damAndKalver();
    fake.bag[byPostcode("1012JS", 1, "&geldigOp=2011-01-01")] = found(number(KALVER_NUM, KALVER));
    fake.bag[objectsOf(KALVER_NUM)] = EMPTY;
    fake.bag[objectsOf(KALVER_NUM, "&geldigOp=2011-01-01")] = EMPTY;
    const r = await ask(fake, "1012JS 1", "2011-01-01");
    expect(r.object.identificatie).toBe(DAM_OBJECT);
  });

  test("the letter picks the address", async () => {
    const fake = damAndKalver();
    fake.bag[byPostcode("1012JS", 1)] = found(number(KALVER_NUM, KALVER, { letter: "A", begin: "2020-01-01" }), number(DAM_NUM, DAM, { letter: "B" }));
    const r = await ask(fake, "1012JS 1B");
    expect(r.object.identificatie).toBe(DAM_OBJECT);
  });

  test.each([
    ["an issued name before a withdrawn one", [number(KALVER_NUM, KALVER, { begin: "2020-01-01" }, "Naamgeving ingetrokken"), number(DAM_NUM, DAM)]],
    ["the newest of two issued ones", [number(KALVER_NUM, KALVER, { begin: "2000-01-01" }), number(DAM_NUM, DAM)]],
  ])("%s", async (_label, items) => {
    const fake = damAndKalver();
    fake.bag[byPostcode("1012JS", 1)] = found(...items);
    const r = await ask(fake, "1012JS 1");
    expect(r.object.identificatie).toBe(DAM_OBJECT);
  });

  test("a planned object before a withdrawn one", async () => {
    const fake = damAndKalver();
    fake.bag[objectsOf(DAM_NUM)] = atAddress(home(KALVER_OBJECT, DAM_NUM, "Verblijfsobject ingetrokken"), home(DAM_OBJECT, DAM_NUM, "Verblijfsobject gevormd"));
    const r = await ask(fake, "1012JS 1");
    expect(r.object.identificatie).toBe(DAM_OBJECT);
  });

  test("more than 100 addresses with the number and no such letter", async () => {
    const page = { ...found(number(DAM_NUM, DAM, { letter: "A" })), _links: { next: { href: "u" } } };
    const e = await refusal({ bag: { [byPostcode("1012JS", 1)]: page }, pdok: () => [] }, "1012JS 1Z");
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toBe("more than 100 addresses share the number of 1012JS 1Z");
    expect(e.hint).toContain("BAG id");
  });
});

describe("digits that are no BAG id", () => {
  test.each([
    ["036301000376157", "a BAG id has 16 digits; this has 15", "leading zero"],
    ["12345", "a BAG id has 16 digits; this has 5", "all 16 digits"],
    ["03630100037615712", "a BAG id has 16 digits; this has 17", "all 16 digits"],
  ])("%s", async (input, message, hint) => {
    const e = await refusal({ bag: {} }, input);
    expect(e.message).toContain(message);
    expect(e.hint).toContain(hint);
    expect(world().calls).toHaveLength(0);
  });
});

describe("PDOK is down", () => {
  function down(fake: Fake): Route {
    const bag = route(fake);
    return (url, call) => (url.hostname === "api.pdok.nl" ? text("down", 500) : bag(url, call));
  }

  test("the BAG is searched, and the answer says why", async () => {
    const r = await run(kadasterHistory({ adres: "1012JS 1" }), down(damAndKalver()));
    expect(r.object.identificatie).toBe(DAM_OBJECT);
    expect(r.notities).toContain("PDOK's address search did not answer, so the BAG itself was searched. The address can be withdrawn or renamed.");
  });

  test("nothing in the BAG: the failure of PDOK, by name", async () => {
    const e = await run(Effect.flip(kadasterHistory({ adres: "3512HJ 9" })), down({ bag: { [byPostcode("3512HJ", 9)]: EMPTY } }));
    expect(e).toMatchObject({ _tag: "UpstreamError", reason: "status", status: 500 });
    expect(e.message).toStartWith("PDOK address search: ");
  });

  test("a street by name, found in the BAG", async () => {
    const bag = { "openbareruimten?woonplaatsNaam=Amsterdam&openbareRuimteNaam=Dam&pageSize=100": embedded("openbareruimten", [opr(DAM, "Dam", { begin: "1990-01-01" })]), [`openbareruimten/${DAM}/lvc`]: streetHistory(DAM, "Dam") };
    const r = await run(kadasterHistory({ adres: "Dam, Amsterdam" }), down({ bag }));
    expect(r.object.identificatie).toBe(DAM);
    expect(r.notities).toContain("PDOK's address search did not answer, so the BAG itself was searched. The address can be withdrawn or renamed.");
  });

  test("a street without a place cannot be searched in the BAG", async () => {
    const e = await run(Effect.flip(kadasterHistory({ adres: "Nergensweg" })), down({ bag: {} }));
    expect(e.message).toStartWith("PDOK address search: ");
  });

  test("its cutoff is its own: it names PDOK, and the BAG still answers", async () => {
    const got = await run(
      Effect.gen(function* () {
        const errors = yield* Effect.forEach([1, 2, 3, 4, 5, 6], (n) => Effect.flip(kadasterHistory({ adres: `Nergensweg ${"abcdef"[n - 1]}` })));
        return { last: errors[5], answer: yield* kadasterHistory({ adres: DAM_OBJECT }) };
      }),
      down(damAndKalver()),
    );
    expect(got.last).toMatchObject({ _tag: "SourceUnavailable", source: "PDOK address search (kadaster)" });
    expect(got.answer.object.identificatie).toBe(DAM_OBJECT);
  });
});

describe("a street in several places", () => {
  const doc = (woonplaatsnaam: string, gemeentenaam: string, woonplaatscode: string, id: string): Doc => ({ weergavenaam: `Kerkstraat, ${woonplaatsnaam}`, type: "weg", straatnaam: "Kerkstraat", woonplaatsnaam, gemeentenaam, woonplaatscode, openbareruimte_id: id });
  const names = (...ids: string[]) => Object.fromEntries(ids.map((id) => [`openbareruimten/${id}/lvc`, streetHistory(id, "Kerkstraat")]));

  test.each([
    ["Kerkstraat, Utrecht", [doc("De Meern", "Utrecht", "1", KALVER), doc("Utrecht", "Utrecht", "2", DAM)]],
    ["Kerkstraat Utrecht", [doc("De Meern", "Utrecht", "1", KALVER), doc("Utrecht", "Utrecht", "2", DAM)]],
    ["Kerkstraat, Den Haag", [doc("Scheveningen", "'s-Gravenhage", "1", KALVER), doc("'s-Gravenhage", "'s-Gravenhage", "2", DAM)]],
  ])("%s takes the woonplaats of that name", async (input, docs) => {
    const r = await ask({ bag: names(DAM, KALVER), pdok: () => docs }, input);
    expect(r.object.identificatie).toBe(DAM);
  });

  const beek = [doc("Beek", "Beek", "1", DAM), doc("Beek", "Berg en Dal", "2", KALVER), doc("Beek", "Montferland", "3", STREET)];

  test("the woonplaats that is followed is named, and so are the others", async () => {
    const docs = [doc("Hengelo", "Hengelo (O)", "3510", DAM), doc("Hengelo (Gld)", "Bronckhorst", "1535", KALVER)];
    const r = await ask({ bag: names(DAM, KALVER), pdok: () => docs }, "Kerkstraat, Hengelo");
    expect(r.object).toEqual({ soort: "openbareruimte", identificatie: DAM, adres: "Kerkstraat, Hengelo" });
    expect(r.notities).toContain("The same street name is found in: Kerkstraat, Hengelo (Gld) (gemeente Bronckhorst). The answer follows Kerkstraat, Hengelo.");
  });

  test("one place: no such note", async () => {
    const r = await ask({ bag: names(DAM), pdok: () => [doc("Utrecht", "Utrecht", "2", DAM)] }, "Kerkstraat, Utrecht");
    expect(r.notities.join(" ")).not.toContain("same street name");
  });

  test("places of one name are told apart, and no line is what was typed", async () => {
    const e = await refusal({ bag: {}, pdok: () => beek }, "Kerkstraat, Beek");
    expect(e.message).toContain("several places");
    expect(e.hint).toBe("Add the place: Kerkstraat, Beek (gemeente Beek); Kerkstraat, Beek (gemeente Berg en Dal); Kerkstraat, Beek (gemeente Montferland)");
  });

  test("the request asks for the code of the woonplaats", async () => {
    await refusal({ bag: {}, pdok: () => [] }, "Nergensweg");
    expect(world().calls[0]?.url).toContain("woonplaatscode");
  });

  test.each(["Spui Den Haag", "Spui 's-Gravenhage"])("%s without a comma", async (input) => {
    const docs = [doc("'s-Gravenhage", "'s-Gravenhage", "1", DAM)].map((d) => ({ ...d, straatnaam: "Spui", weergavenaam: "Spui, 's-Gravenhage" }));
    const r = await ask({ bag: names(DAM), pdok: () => docs }, input);
    expect(r.object.identificatie).toBe(DAM);
  });

  test("without a comma the woonplaats of that name goes first, also by another name", async () => {
    const docs = [doc("Scheveningen", "'s-Gravenhage", "1", KALVER), doc("'s-Gravenhage", "'s-Gravenhage", "2", DAM)];
    const r = await ask({ bag: names(DAM, KALVER), pdok: () => docs }, "Kerkstraat Den Haag");
    expect(r.object.identificatie).toBe(DAM);
  });

  test.each([
    ["Bergen", "Bergen (NH)", "Bergen (L)"],
    ["Hengelo", "Hengelo (O)", "Bronckhorst"],
  ])("every line of the list for %s is accepted when typed back", async (place, one, two) => {
    const docs = [doc(place, one, "1", DAM), doc(place, two, "2", KALVER)];
    const e = await refusal({ bag: {}, pdok: () => docs }, `Kerkstraat, ${place}`);
    const lines = e.hint.replace("Add the place: ", "").split("; ");
    expect(lines).toHaveLength(2);
    for (const [i, line] of lines.entries()) {
      const r = await ask({ bag: names(DAM, KALVER), pdok: () => docs }, line);
      expect(r.object.identificatie).toBe([DAM, KALVER][i]!);
    }
  });

  test.each(["Kerkstraat, Bergen (gemeente Bergen (NH.))", "Kerkstraat, Bergen (NH.)", "Kerkstraat Bergen (NH.)"])("the spelling of CBS for a place: %s", async (input) => {
    const docs = [doc("Bergen", "Bergen (L)", "1", KALVER), doc(input.includes("gemeente") ? "Bergen" : "Bergen (NH)", "Bergen (NH)", "2", DAM)];
    const r = await ask({ bag: names(DAM, KALVER), pdok: () => docs }, input);
    expect(r.object.identificatie).toBe(DAM);
  });

  test("a line of that list is accepted", async () => {
    const r = await ask({ bag: names(DAM, KALVER, STREET), pdok: () => beek }, "Kerkstraat, Beek (gemeente Berg en Dal)");
    expect(r.object.identificatie).toBe(KALVER);
  });
});

describe("two streets with one name in the BAG", () => {
  test("the issued and newest one, and the others named", async () => {
    const hits = embedded("openbareruimten", [opr(KALVER, "Oudstraat", { begin: "2012-01-01" }, "Naamgeving ingetrokken"), opr(DAM, "Oudstraat", { begin: "2000-01-01" }), opr(STREET, "Oudstraat", { begin: "1990-01-01" })]);
    const r = await ask({ bag: { "openbareruimten?woonplaatsNaam=Beek&openbareRuimteNaam=Oudstraat&pageSize=100": hits, [`openbareruimten/${DAM}/lvc`]: streetHistory(DAM, "Oudstraat") }, pdok: () => [] }, "Oudstraat, Beek");
    expect(r.object.identificatie).toBe(DAM);
    expect(r.notities).toContain(`Other streets in the register have this name too: ${KALVER}, ${STREET}. The answer follows ${DAM}.`);
  });
});

describe("the other object that had the address", () => {
  const DAY = "2019-06-01";
  const search = byPostcode("3512HJ", 28, `&geldigOp=${DAY}`);
  const oldHome = (status = "Verblijfsobject in gebruik") => vbo(OLD, status, { begin: "2010-06-10", end: "2020-07-10", area: 308, adres: OLD_NUM });
  const hit = (id: string, over: Partial<Parameters<typeof num>[2]> = {}) => num(id, "Naamgeving uitgegeven", { begin: "2009-06-24", street: STREET, ...over });

  async function earlier(bag: Fake["bag"]): Promise<any> {
    const fake = split();
    Object.assign(fake.bag, bag);
    return ask(fake, "Voorbeeldstraat 28, Utrecht", DAY);
  }

  test("an object that is not there on the day is not it", async () => {
    const r = await earlier({ [objectsOf(OLD_NUM, `&geldigOp=${DAY}`)]: atAddress(oldHome("Verblijfsobject ingetrokken")), [objectsOf(NEW_NUM, `&geldigOp=${DAY}`)]: EMPTY });
    expect(r.opDatum).not.toHaveProperty("eerderObject");
  });

  test("another house number is not it", async () => {
    const r = await earlier({ [search]: found(hit(OLD_NUM, { letter: "A" })) });
    expect(r.opDatum).not.toHaveProperty("eerderObject");
    expect(bagCalls()).not.toContain(objectsOf(OLD_NUM, `&geldigOp=${DAY}`));
  });

  test("the object of the answer is not it", async () => {
    const r = await earlier({ [search]: found(hit(NEW_NUM)), [objectsOf(NEW_NUM, `&geldigOp=${DAY}`)]: atAddress(vbo(NEW, "Verblijfsobject in gebruik", { begin: "2019-02-04" })) });
    expect(r.opDatum).not.toHaveProperty("eerderObject");
  });

  test("two addresses are followed, not a third", async () => {
    const others = ["0344200000000001", "0344200000000002", "0344200000000003"];
    const bag: Fake["bag"] = { [search]: found(...others.map((id, i) => hit(id, { begin: `200${9 - i}-01-01` }))) };
    bag[objectsOf(others[0]!, `&geldigOp=${DAY}`)] = EMPTY;
    bag[objectsOf(others[1]!, `&geldigOp=${DAY}`)] = atAddress(oldHome());
    const r = await earlier(bag);
    expect(r.opDatum.eerderObject.identificatie).toBe(OLD);

    bag[objectsOf(others[1]!, `&geldigOp=${DAY}`)] = EMPTY;
    bag[objectsOf(others[2]!, `&geldigOp=${DAY}`)] = atAddress(oldHome());
    const without = await earlier(bag);
    expect(without.opDatum).not.toHaveProperty("eerderObject");
    expect(bagCalls()).not.toContain(objectsOf(others[2]!, `&geldigOp=${DAY}`));
  });

  test("a list of addresses that is cut is said", async () => {
    const r = await earlier({ [search]: { ...found(hit(OLD_NUM)), _links: { next: { href: "u" } } } });
    expect(r.opDatum.eerderObject.identificatie).toBe(OLD);
    expect(r.notities).toContain("Not every address with this number was looked at: there are more than 100.");
  });

  test("the postcode of the address that was found is used", async () => {
    const fake = split();
    fake.pdok = () => [];
    fake.bag[byStreet("Utrecht", "Voorbeeldstraat", 28, `&geldigOp=${DAY}`)] = found(hit(NEW_NUM));
    fake.bag[objectsOf(NEW_NUM)] = atAddress(vbo(NEW, "Verblijfsobject in gebruik", { begin: "2020-07-10", adres: NEW_NUM }));
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht", DAY);
    expect(r.opDatum.eerderObject.identificatie).toBe(OLD);
    expect(bagCalls()).toContain(search);
  });
});

describe("the parts of the day and of the footprint", () => {
  test("opDatum has only the panden the object was in on that day", async () => {
    const panden = ["0344100000000001", "0344100000000002"];
    const versions = panden.map((p, i) => vbo(NEW, "Verblijfsobject in gebruik", { begin: `20${10 + 5 * i}-01-01`, ...(i === 0 ? { end: "2015-01-01" } : {}), pand: p, versie: i + 1 }));
    const bag: Fake["bag"] = { [`verblijfsobjecten/${NEW}/lvc`]: lvc(...versions) };
    for (const id of panden) bag[`panden/${id}/lvc`] = lvc(pand(id, "Pand in gebruik", { begin: "2000-01-01" }));
    const r = await ask({ bag }, NEW, "2012-01-01");
    expect(r.opDatum.panden.map((p: any) => p.identificatie)).toEqual([panden[0]]);
  });

  test("a new pand with nothing demolished on its place: no note on plans", async () => {
    const shape = square(137_000, 456_000);
    const r = await ask({ bag: { [`panden/${PAND}/lvc`]: lvc(pand(PAND, "Bouwvergunning verleend", { begin: "2017-01-01", geometry: shape })), "panden?bbox=137000,456000,137010,456010&statusPand=Pand%20gesloopt&pageSize=100": EMPTY } }, PAND);
    expect(r).not.toHaveProperty("eerderOpDezePlek");
    expect(r.notities ?? []).not.toContain("Closed plans that were never built are registered as `Pand gesloopt` too.");
  });
});
