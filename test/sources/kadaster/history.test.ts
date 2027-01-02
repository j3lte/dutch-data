import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { kadasterHistory } from "../../../src/sources/kadaster/history.ts";
import * as notes from "../../../src/sources/kadaster/notes.ts";
import { json, runDriven, text, world } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";
import { DOC, NEW, NEW_NUM, OLD, OLD_NUM, PAND, split, STREET } from "./scenes.ts";
import { atAddress, BASE, embedded, KEY, lvc, notFound, num, opr, pand, route, square, vbo, type Fake, EMPTY } from "./world.ts";

const ENV = { KADASTER_BAG_API_KEY: KEY };

/** What a test reads of a failure, of whichever error type. */
type Refusal = { _tag: string; message: string; hint?: string; reason?: string; status?: number };

function ask(fake: Fake, adres: string, datum?: string): Promise<any> {
  return runDriven(kadasterHistory({ adres, ...(datum ? { datum } : {}) }), { route: route(fake), env: ENV });
}

function refusal(fake: Fake, adres: string, datum?: string): Promise<Refusal> {
  return runDriven(Effect.flip(kadasterHistory({ adres, ...(datum ? { datum } : {}) })), { route: route(fake), env: ENV }) as Promise<Refusal>;
}

function bagCalls(): string[] {
  return world().calls.filter((c) => c.url.startsWith(BASE)).map((c) => c.url.slice(BASE.length + 1));
}

describe("an address with a split", () => {
  test("the timeline, the split and the addresses that replaced the old one", async () => {
    const r = await ask(split(), "Voorbeeldstraat 28, Utrecht");
    expect(r.object).toEqual({ soort: "verblijfsobject", identificatie: NEW, adres: DOC.weergavenaam });
    expect(r.tijdlijn.map((row: any) => [row.vanaf, row.tot, row.nu, row.status])).toEqual([
      ["2019-02-04", "2020-07-10", false, "Verblijfsobject gevormd"],
      ["2020-07-10", null, true, "Verblijfsobject in gebruik"],
    ]);
    expect(r.tijdlijn[0]).toMatchObject({ oppervlakteM2: 62, gebruiksdoelen: "woonfunctie", gewijzigd: "eerste versie" });
    expect(r.tijdlijn[0]).not.toHaveProperty("panden");
    expect(r.panden).toEqual([{ identificatie: PAND, vanaf: "2010-06-10", tot: null, nu: true, status: "Pand in gebruik", bouwjaar: 1890, gewijzigd: "eerste versie", document: "DOC-1" }]);
    expect(r.wijzigingen).toHaveLength(1);
    expect(r.wijzigingen[0]).toMatchObject({ datum: "2020-07-10", soort: "splitsing", zeker: true, pand: PAND });
    expect(r.wijzigingen[0].objecten.map((o: any) => o.identificatie)).toContain(OLD);
    expect(r.notities).toContain(notes.SAME_DAY);
    expect(r.notities).toContain(notes.USE_IS_NOT_PERMISSION);
    expect(r.licentie).toBe("BAG (Kadaster): Public Domain Mark 1.0");
    expect(r.bron).toEqual([`${BASE}/verblijfsobjecten/${NEW}/lvc`, `${BASE}/panden/${PAND}/lvc`, `${BASE}/nummeraanduidingen/${NEW_NUM}/lvc`, `${BASE}/openbareruimten/${STREET}/lvc`]);
    expect(r).not.toHaveProperty("opDatum");
    expect(r).not.toHaveProperty("fouten");
    expect(r).not.toHaveProperty("adressen");
    expect(r).not.toHaveProperty("straten");
    expect(new Set(r.notities).size).toBe(r.notities.length);
    expect(new Set(bagCalls()).size).toBe(bagCalls().length);
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  test("on a date before the split the address belonged to the old home", async () => {
    const r = await ask(split(), "Voorbeeldstraat 28, Utrecht", "2019-06-01");
    expect(r.opDatum).toMatchObject({
      datum: "2019-06-01",
      object: { identificatie: NEW, status: "Verblijfsobject gevormd", oppervlakteM2: 62 },
      panden: [{ identificatie: PAND, status: "Pand in gebruik", bouwjaar: 1890 }],
      adres: "Voorbeeldstraat 28, 3512HJ",
      eerderObject: { identificatie: OLD, status: "Verblijfsobject in gebruik", oppervlakteM2: 308 },
    });
    expect(r.opDatum.eerderObject).not.toHaveProperty("vanaf");
    expect(r.opDatum.eerderObject).not.toHaveProperty("tot");
    expect(r.notities).toContain(notes.statusOn("2019-06-01", "Verblijfsobject gevormd"));
    expect(r.notities).toContain(notes.otherObject("2019-06-01"));
  });

  test("datum today and no datum give the same timeline", async () => {
    const without = await ask(split(), "Voorbeeldstraat 28, Utrecht");
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Amsterdam" });
    const with_ = await ask(split(), "Voorbeeldstraat 28, Utrecht", today);
    expect(with_.tijdlijn).toEqual(without.tijdlijn);
    expect(with_.opDatum).not.toHaveProperty("eerderObject");
  });

  test("before the history starts: no object, and a note on the register", async () => {
    const fake = split();
    fake.bag["nummeraanduidingen?postcode=3512HJ&huisnummer=28&geldigOp=1850-01-01&pageSize=100"] = EMPTY;
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht", "1850-01-01");
    expect(r.opDatum).toEqual({ datum: "1850-01-01", object: null, panden: [], adres: null });
    expect(r.notities).toContain(notes.beforeHistory("2019-02-04", "1850-01-01"));
  });

  test("the old, withdrawn object by its id: withdrawn, and the planned homes", async () => {
    const r = await ask(split(), OLD);
    expect(r.object).toMatchObject({ soort: "verblijfsobject", identificatie: OLD, adres: "Voorbeeldstraat 28, 3512HJ" });
    expect(r.notities).toContain(notes.ended("verblijfsobject", OLD, "Verblijfsobject ingetrokken", "2020-07-10") as string);
    expect(r.adressen.map((a: any) => a.status)).toEqual(["Naamgeving uitgegeven", "Naamgeving ingetrokken"]);
    expect(r.adressen[0]).toMatchObject({ identificatie: OLD_NUM, postcode: "3512HJ", nummer: "28", straatId: STREET });
    expect(world().calls.every((c) => !c.url.includes("api.pdok.nl"))).toBe(true);
  });

  test("a part that fails is a row in fouten, the rest stays", async () => {
    const fake = split();
    fake.bag[`panden/${PAND}/lvc`] = notFound("pand");
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht");
    expect(r.fouten).toEqual([{ onderdeel: `pand ${PAND}`, fout: expect.stringContaining("the BAG has no pand") }]);
    expect(r.tijdlijn).toHaveLength(2);
    expect(r.panden).toEqual([]);
    expect(r.wijzigingen).toHaveLength(1);
    expect(r.bron).not.toContain(`${BASE}/panden/${PAND}/lvc`);
  });

  test("the key is in no error", async () => {
    const fake = split();
    fake.bag[`openbareruimten/${STREET}/lvc`] = text(`refused ${KEY}`, 401);
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht");
    expect(r.fouten[0]?.fout).toContain("KADASTER_BAG_API_KEY");
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
});

describe("refusals of the object itself", () => {
  test.each([
    [401, "KADASTER_BAG_API_KEY"],
    [403, "KADASTER_BAG_API_KEY"],
  ])("%s", async (status, wanted) => {
    const e = await refusal({ bag: { [`verblijfsobjecten/${OLD}/lvc`]: json({}, status) } }, OLD);
    expect(e.message).toContain(wanted);
    expect(e.message).not.toContain(KEY);
  });

  test("the day limit", async () => {
    const limit = json({}, 429, { "kadaster-ratelimit-daylimit-remaining": "0" });
    const e = await refusal({ bag: { [`verblijfsobjecten/${OLD}/lvc`]: limit } }, OLD);
    expect(e.message).toContain("day limit");
    expect(bagCalls()).toHaveLength(1);
  });

  test("a limit of the second is tried once more", async () => {
    const fake = split();
    const good = fake.bag[`verblijfsobjecten/${NEW}/lvc`];
    let n = 0;
    const base = route(fake);
    const r: any = await runDriven(kadasterHistory({ adres: NEW }), {
      env: ENV,
      route: (url, call) => (url.pathname.endsWith(`/verblijfsobjecten/${NEW}/lvc`) && n++ === 0 ? json({}, 429) : url.pathname.endsWith(`/verblijfsobjecten/${NEW}/lvc`) ? json(good) : base(url, call)),
    });
    expect(n).toBe(2);
    expect(r.tijdlijn).toHaveLength(2);
  });

  test("a 404 of a gateway and a page instead of data are outages", async () => {
    for (const reply of [text("not found", 404), text("<html>", 200, "text/html")]) {
      const e = await refusal({ bag: { [`verblijfsobjecten/${OLD}/lvc`]: reply } }, OLD);
      expect(e).toBeInstanceOf(UpstreamError);
      expect(e.status).toBe(503);
    }
  });

  test("an unknown id", async () => {
    const e = await refusal({ bag: { [`verblijfsobjecten/${OLD}/lvc`]: notFound("verblijfsobject") } }, OLD);
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toBe(`the BAG has no verblijfsobject ${OLD}`);
    expect(e.hint).toContain("Check the 16 digits");
  });

  test("ids of another type, and digits that are none", async () => {
    for (const adres of ["0344990000000001", "1234567890123456"]) {
      const e = await refusal({ bag: {} }, adres);
      expect(e).toBeInstanceOf(ToolInputError);
      expect(e.hint).toContain("pand");
    }
    expect(world().calls).toHaveLength(0);
  });

  test("a postcode without a number", async () => {
    const e = await refusal({ bag: {} }, "3512HJ");
    expect(e.hint).toContain("number");
  });

  test("an empty address search by id", async () => {
    const e = await refusal({ bag: { [`adresseerbareobjecten?nummeraanduidingIdentificatie=${NEW_NUM}`]: EMPTY } }, NEW_NUM);
    expect(e.message).toContain(`no object at nummeraanduiding ${NEW_NUM}`);
  });
});

describe("an address that PDOK does not know", () => {
  const withdrawn = num(OLD_NUM, "Naamgeving ingetrokken", { begin: "2020-07-10", street: STREET });

  test("the BAG is asked by postcode and number", async () => {
    const fake = split();
    fake.pdok = () => [];
    fake.bag["nummeraanduidingen?postcode=3512HJ&huisnummer=28&pageSize=100"] = embedded("nummeraanduidingen", [withdrawn]);
    fake.bag[`adresseerbareobjecten?nummeraanduidingIdentificatie=${OLD_NUM}`] = atAddress(vbo(OLD, "Verblijfsobject ingetrokken", { begin: "2020-07-10", adres: OLD_NUM, pand: PAND }));
    const r = await ask(fake, "3512HJ 28");
    expect(r.object).toMatchObject({ identificatie: OLD });
    expect(r.notities).toContain(notes.FROM_BAG);
  });

  test("an old street name: the day asked comes first, then none, then 2015", async () => {
    const fake = split();
    fake.pdok = () => [];
    const search = (extra: string) => `nummeraanduidingen?woonplaatsNaam=Utrecht&openbareRuimteNaam=Oudstraat&huisnummer=28${extra}&pageSize=100`;
    fake.bag[search("")] = EMPTY;
    fake.bag[search("&geldigOp=2015-01-01")] = embedded("nummeraanduidingen", [num(OLD_NUM, "Naamgeving uitgegeven", { begin: "2009-06-24", end: "2020-07-10", street: STREET })]);
    fake.bag[`adresseerbareobjecten?nummeraanduidingIdentificatie=${OLD_NUM}`] = atAddress(vbo(OLD, "Verblijfsobject ingetrokken", { begin: "2020-07-10", adres: OLD_NUM, pand: PAND }));
    const r = await ask(fake, "Oudstraat 28, Utrecht");
    expect(r.object).toMatchObject({ identificatie: OLD });
    expect(bagCalls().slice(0, 2)).toEqual([search(""), search("&geldigOp=2015-01-01")]);
  });

  test("nothing at all: the error of PDOK, with what an old name needs", async () => {
    const fake: Fake = { bag: {}, pdok: () => [] };
    for (const day of ["", "&geldigOp=2015-01-01"]) fake.bag[`nummeraanduidingen?woonplaatsNaam=Utrecht&openbareRuimteNaam=Oudstraat&huisnummer=9${day}&pageSize=100`] = EMPTY;
    const e = await refusal(fake, "Oudstraat 9, Utrecht");
    expect(e.message).toBe("address not found: Oudstraat 9, Utrecht");
    expect(e.hint).toContain("datum");
  });

  test("an approximate PDOK hit gives way to an exact old name", async () => {
    const fake = split();
    const near = { ...DOC, straatnaam: "Nieuwstraat", weergavenaam: "Nieuwstraat 28, Utrecht" };
    fake.pdok = (url) => (url.searchParams.get("q")?.includes("~") ? [near] : []);
    const day = "nummeraanduidingen?woonplaatsNaam=Utrecht&openbareRuimteNaam=Nieuwstaat&huisnummer=28&pageSize=100";
    fake.bag[day] = embedded("nummeraanduidingen", [withdrawn]);
    fake.bag[`adresseerbareobjecten?nummeraanduidingIdentificatie=${OLD_NUM}`] = atAddress(vbo(OLD, "Verblijfsobject ingetrokken", { begin: "2020-07-10", adres: OLD_NUM }));
    const r = await ask(fake, "Nieuwstaat 28, Utrecht");
    expect(r.object).toMatchObject({ identificatie: OLD });
    expect(r.object).not.toHaveProperty("benadering");

    fake.bag[day] = EMPTY;
    fake.bag["nummeraanduidingen?woonplaatsNaam=Utrecht&openbareRuimteNaam=Nieuwstaat&huisnummer=28&geldigOp=2015-01-01&pageSize=100"] = EMPTY;
    const again = await ask(fake, "Nieuwstaat 28, Utrecht");
    expect(again.object).toMatchObject({ identificatie: NEW, benadering: true });
    expect(again.notities).toContain(notes.BENADERING);
  });

  test("two objects at one address: the one in use, and how many", async () => {
    const fake = split();
    fake.bag[`adresseerbareobjecten?nummeraanduidingIdentificatie=${NEW_NUM}`] = atAddress(
      vbo(OLD, "Verblijfsobject ingetrokken", { begin: "2020-07-10" }),
      vbo(NEW, "Verblijfsobject in gebruik", { begin: "2020-07-10" }),
    );
    const r = await ask(fake, NEW_NUM);
    expect(r.object.identificatie).toBe(NEW);
    expect(r.notities).toContain(`2 objects have this address. The answer follows ${NEW} ("Verblijfsobject in gebruik"). The others: ${OLD}.`);
  });
});

describe("a pand", () => {
  const OLDPAND = "0344100000131504";
  const NEWPAND = "0344100000143616";
  const shape = square(137_000, 456_000);
  const other = (id: string, status: string, year: number) => pand(id, status, { begin: "2019-02-08", year, geometry: shape });
  const fake: Fake = {
    bag: {
      [`panden/${OLDPAND}/lvc`]: lvc(
        pand(OLDPAND, "Pand in gebruik", { begin: "2010-06-10", end: "2018-03-13", year: 1893, geometry: shape }),
        pand(OLDPAND, "Pand gesloopt", { begin: "2018-03-13", year: 1893, geometry: shape, versie: 2 }),
      ),
      "panden?bbox=137000,456000,137010,456010&huidig=true&pageSize=100": embedded("panden", [other(NEWPAND, "Pand in gebruik", 2017)]),
    },
  };

  test("demolished, and what stands there now", async () => {
    const r = await ask(fake, OLDPAND);
    expect(r.object).toEqual({ soort: "pand", identificatie: OLDPAND, adres: null });
    expect(r.panden.map((p: any) => p.status)).toEqual(["Pand in gebruik", "Pand gesloopt"]);
    expect(r.nuOpDezePlek).toEqual([{ pand: OLDPAND, identificatie: NEWPAND, bouwjaar: 2017, status: "Pand in gebruik", versieVanaf: "2019-02-08", aandeelPct: 100 }]);
    expect(r).not.toHaveProperty("tijdlijn");
    expect(r).not.toHaveProperty("eerderOpDezePlek");
    expect(r.notities).toContain(notes.ended("pand", OLDPAND, "Pand gesloopt", "2018-03-13") as string);
  });

  test("a cut list with nothing on the footprint does not say that there is nothing", async () => {
    const r = await ask({ bag: { ...fake.bag, "panden?bbox=137000,456000,137010,456010&huidig=true&pageSize=100": embedded("panden", [], true) } }, OLDPAND);
    expect(r.notities).toContain(notes.cutFootprint(OLDPAND));
    expect(r.notities.join(" ")).not.toContain("no pand that covers");
  });

  test("nothing on its place now", async () => {
    const r = await ask({ bag: { ...fake.bag, "panden?bbox=137000,456000,137010,456010&huidig=true&pageSize=100": EMPTY } }, OLDPAND, "2011-01-01");
    expect(r).not.toHaveProperty("nuOpDezePlek");
    expect(r.notities).toContain(`The register has no pand that covers 5 % or more of the footprint of ${OLDPAND} now. That does not say what is there instead (a street, a garden, water).`);
    expect(r.opDatum).toMatchObject({ datum: "2011-01-01", object: { identificatie: OLDPAND, status: "Pand in gebruik" }, panden: [] });
  });

  test("built since the register: what stood there before", async () => {
    const built: Fake = {
      bag: {
        [`panden/${NEWPAND}/lvc`]: lvc(pand(NEWPAND, "Bouwvergunning verleend", { begin: "2017-01-01", year: 2017, geometry: shape })),
        "panden?bbox=137000,456000,137010,456010&statusPand=Pand%20gesloopt&pageSize=100": embedded("panden", [other(OLDPAND, "Pand gesloopt", 1893)], true),
      },
    };
    const r = await ask(built, NEWPAND);
    expect(r.eerderOpDezePlek.map((p: any) => p.identificatie)).toEqual([OLDPAND]);
    expect(r.notities).toContain(notes.NEVER_BUILT);
    expect(r.notities).toContain(notes.cutFootprint(NEWPAND));
  });
});

describe("a street", () => {
  const ARENA = "0363300000001212";
  const names: Fake = { bag: { [`openbareruimten/${ARENA}/lvc`]: fixture("lvc-opr") } };

  test("by its name: the old name is in straten", async () => {
    const fake: Fake = { ...names, pdok: () => [{ weergavenaam: "Johan Cruijff Boulevard, Amsterdam", type: "weg", straatnaam: "Johan Cruijff Boulevard", woonplaatsnaam: "Amsterdam", openbareruimte_id: ARENA }] };
    const r = await ask(fake, "Johan Cruijff Boulevard, Amsterdam");
    expect(r.object).toEqual({ soort: "openbareruimte", identificatie: ARENA, adres: "Johan Cruijff Boulevard, Amsterdam" });
    expect(r.straten.map((s: any) => [s.naam, s.vanaf, s.tot])).toEqual([
      ["Arena boulevard", "1996-06-18", "2020-06-24"],
      ["Johan Cruijff Boulevard", "2020-06-24", null],
    ]);
    expect(r.administratief).toContain("woonplaats");
  });

  const search = (day: string) => `openbareruimten?woonplaatsNaam=Amsterdam&openbareRuimteNaam=Arena%20boulevard${day}&pageSize=100`;
  const hit = embedded("openbareruimten", [opr(ARENA, "Arena boulevard", { begin: "2014-01-10", end: "2020-06-24" })]);

  test("by its old name without a date: found on 2015", async () => {
    const r = await ask({ bag: { ...names.bag, [search("")]: EMPTY, [search("&geldigOp=2015-01-01")]: hit }, pdok: () => [] }, "Arena boulevard, Amsterdam");
    expect(r.object.identificatie).toBe(ARENA);
    expect(bagCalls().slice(0, 2)).toEqual([search(""), search("&geldigOp=2015-01-01")]);
  });

  test("by its old name with a date: that date first, and the name on it", async () => {
    const r = await ask({ bag: { ...names.bag, [search("&geldigOp=2019-01-01")]: hit }, pdok: () => [] }, "Arena boulevard, Amsterdam", "2019-01-01");
    expect(r.opDatum).toMatchObject({ datum: "2019-01-01", object: { identificatie: ARENA, naam: "Arena boulevard" } });
    expect(bagCalls()[0]).toBe(search("&geldigOp=2019-01-01"));
  });

  test("a street whose name ends in a number", async () => {
    const street = { weergavenaam: "Plein 1944, Nijmegen", type: "weg", straatnaam: "Plein 1944", woonplaatsnaam: "Nijmegen", openbareruimte_id: ARENA };
    const plein = (day: string) => `nummeraanduidingen?woonplaatsNaam=Nijmegen&openbareRuimteNaam=Plein&huisnummer=1944${day}&pageSize=100`;
    const fake: Fake = { bag: { ...names.bag, [plein("")]: EMPTY, [plein("&geldigOp=2015-01-01")]: EMPTY }, pdok: (url) => (url.searchParams.get("fq")?.startsWith("type:weg") ? [street] : []) };
    const r = await ask(fake, "Plein 1944, Nijmegen");
    expect(r.object.identificatie).toBe(ARENA);
  });

  test("streets of one name in several places are listed", async () => {
    const doc = (woonplaatsnaam: string) => ({ weergavenaam: `Kerkstraat, ${woonplaatsnaam}`, type: "weg", straatnaam: "Kerkstraat", woonplaatsnaam, openbareruimte_id: ARENA });
    const e = await refusal({ bag: {}, pdok: () => [doc("Kerk A"), doc("Kerk B")] }, "Kerkstraat");
    expect(e.message).toContain("several places");
    expect(e.hint).toContain("Kerk A");
    expect(e.hint).toContain("Kerk B");
  });

  test("an unknown street", async () => {
    const e = await refusal({ bag: {}, pdok: () => [] }, "Nergensweg");
    expect(e.message).toContain("no street");
    expect(e.hint).toContain("place");
  });
});

describe("limits and odd objects", () => {
  const base: Fake = split();

  test("more than three panden and more than two addresses are left out, with a note", async () => {
    const versions = [1, 2, 3, 4].map((i) => vbo(NEW, "Verblijfsobject in gebruik", { begin: `201${i}-01-01`, end: i < 4 ? `201${i + 1}-01-01` : undefined, pand: `034410000000000${i}`, adres: `034420000000000${i}`, versie: i }));
    const fake: Fake = { bag: { [`verblijfsobjecten/${NEW}/lvc`]: lvc(...versions) } };
    for (const i of [2, 3, 4]) fake.bag[`panden/034410000000000${i}/lvc`] = lvc(pand(`034410000000000${i}`, "Pand in gebruik", { begin: "2010-01-01" }));
    for (const i of [3, 4]) fake.bag[`nummeraanduidingen/034420000000000${i}/lvc`] = lvc(num(`034420000000000${i}`, "Naamgeving uitgegeven", { begin: "2010-01-01", street: STREET }));
    fake.bag[`openbareruimten/${STREET}/lvc`] = lvc(opr(STREET, "Voorbeeldstraat", { begin: "1990-01-01" }));
    const r = await ask(fake, NEW);
    expect(r.notities).toContain(notes.leftOut(1, "panden"));
    expect(r.notities).toContain(notes.leftOut(2, "addresses"));
    expect(r.tijdlijn[0]).toHaveProperty("panden");
    expect(r.tijdlijn[0]).toHaveProperty("hoofdadres");
    expect(bagCalls().filter((c) => c.startsWith("panden/"))).toHaveLength(3);
  });

  test("a building with more objects than three pages gives no classification", async () => {
    const fake: Fake = { ...base, bag: { ...base.bag } };
    const page = (n: string) => `verblijfsobjecten?pandIdentificatie=${PAND}&geldigOp=2020-07-10&expand=heeftAlsHoofdAdres&pageSize=100${n}`;
    for (const n of ["", "&page=2", "&page=3"]) fake.bag[page(n)] = embedded("verblijfsobjecten", [], true);
    const r = await ask(fake, NEW);
    expect(r).not.toHaveProperty("wijzigingen");
    expect(r.notities).toContain(notes.incomplete("2020-07-10"));
  });

  const inUse = (begin: string, end: string | undefined, area: number, panden: string[], versie: number) => {
    const item = vbo(NEW, "Verblijfsobject in gebruik", { begin, ...(end ? { end } : {}), area, versie });
    return { verblijfsobject: { ...item.verblijfsobject, maaktDeelUitVan: panden } };
  };
  const listOf = (pandId: string, day: string) => `verblijfsobjecten?pandIdentificatie=${pandId}&geldigOp=${day}&expand=heeftAlsHoofdAdres&pageSize=100`;

  test("an object in more than three panden: three lists, and the rest said", async () => {
    const panden = [1, 2, 3, 4].map((i) => `034410000000000${i}`);
    const fake: Fake = { bag: { [`verblijfsobjecten/${NEW}/lvc`]: lvc(inUse("2010-01-01", "2015-01-01", 50, panden, 1), inUse("2015-01-01", undefined, 60, panden, 2)) } };
    for (const id of panden) fake.bag[listOf(id, "2015-01-01")] = EMPTY;
    const r = await ask(fake, NEW);
    expect(bagCalls().filter((c) => c.startsWith("verblijfsobjecten?"))).toHaveLength(3);
    expect(r.notities).toContain("What changed together on 2015-01-01 was looked for in 3 of its 4 buildings only.");
    expect(r.notities.join(" ")).not.toContain("more panden of the change");
    expect(r.notities).toContain("The object itself is not in the list of its building on 2015-01-01, so what changed together with it was not worked out.");
  });

  test("in more than three panden, \"nothing else\" is only said of the three", async () => {
    const panden = [1, 2, 3, 4].map((i) => `034410000000000${i}`);
    const own = inUse("2015-01-01", undefined, 60, panden, 2);
    const fake: Fake = { bag: { [`verblijfsobjecten/${NEW}/lvc`]: lvc(inUse("2010-01-01", "2015-01-01", 50, panden, 1), own) } };
    for (const id of panden) fake.bag[listOf(id, "2015-01-01")] = embedded("verblijfsobjecten", [own]);
    const r = await ask(fake, NEW);
    expect(r.notities).toContain("What changed together on 2015-01-01 was looked for in 3 of its 4 buildings only.");
    expect(r.notities).not.toContain(notes.alone("2015-01-01"));
  });

  test("in more than three panden, \"no such change\" is only said of the three", async () => {
    const panden = [1, 2, 3, 4].map((i) => `034410000000000${i}`);
    const own = inUse("2015-01-01", undefined, 60, panden, 2);
    const beside = vbo("0344010000000007", "Verblijfsobject in gebruik", { begin: "2015-01-01", area: 40, versie: 2 });
    const fake: Fake = { bag: { [`verblijfsobjecten/${NEW}/lvc`]: lvc(inUse("2010-01-01", "2015-01-01", 50, panden, 1), own) } };
    for (const id of panden) {
      fake.bag[listOf(id, "2015-01-01")] = embedded("verblijfsobjecten", [own, beside]);
      fake.bag[listOf(id, "2014-12-31")] = embedded("verblijfsobjecten", [inUse("2010-01-01", "2015-01-01", 50, panden, 1), vbo("0344010000000007", "Verblijfsobject in gebruik", { begin: "2010-01-01", area: 40 })]);
    }
    const r = await ask(fake, NEW);
    expect(r.notities).toContain("What changed together on 2015-01-01 was looked for in 3 of its 4 buildings only.");
    expect(r.notities).not.toContain(notes.noKind("2015-01-01"));
  });

  test("what else changed that day under another document is named", async () => {
    const fake = split();
    const list = `verblijfsobjecten?pandIdentificatie=${PAND}&geldigOp=2020-07-10&expand=heeftAlsHoofdAdres&pageSize=100`;
    const more = structuredClone(fake.bag[list]) as any;
    more._embedded.verblijfsobjecten.push(vbo("0344010000000007", "Verblijfsobject in gebruik", { begin: "2020-07-10", area: 30, doc: "OTHER" }));
    fake.bag[list] = more;
    const r = await ask(fake, OLD);
    expect(r.wijzigingen[0]).toMatchObject({ soort: "splitsing", zeker: false });
    expect(r.notities).toContain("Also changed in the building on 2020-07-10, under another document: 0344010000000007.");
  });

  test("more days of change than two are said", async () => {
    const versions = [1, 2, 3, 4, 5].map((i) => inUse(`201${i + 2}-01-01`, i < 5 ? `201${i + 3}-01-01` : undefined, 50 + i, ["0344100000000001"], i));
    const fake: Fake = { bag: { [`verblijfsobjecten/${NEW}/lvc`]: lvc(...versions) } };
    const r = await ask(fake, NEW);
    // the first version was registered too early to be a new use; 2014 to 2017 are new areas
    expect(r.notities).toContain("2 more days of change were left out.");
  });

  test("a ligplaats without a pand: no changes, no footprint", async () => {
    const id = "0363020000000001";
    const ligplaats = { ligplaats: { identificatie: id, status: "Plaats aangewezen", voorkomen: { versie: 1, beginGeldigheid: "2010-01-01" } } };
    const r = await ask({ bag: { [`ligplaatsen/${id}/lvc`]: lvc(ligplaats) } }, id);
    expect(r.object).toEqual({ soort: "ligplaats", identificatie: id, adres: null });
    expect(r.panden).toEqual([]);
    for (const key of ["wijzigingen", "nuOpDezePlek", "eerderOpDezePlek", "fouten"]) expect(r).not.toHaveProperty(key);
    expect(r.notities ?? []).not.toContain(notes.PLACEHOLDER_AREA);
    expect(bagCalls()).toHaveLength(1);
  });
});

describe("the asked address on another day", () => {
  const OTHER = "0344200000000009";
  const note = (r: any) => r.notities.filter((n: string) => n.includes("not the asked one"));

  function moved(number: Parameters<typeof num>[2], adres: string): Fake {
    const fake = split();
    const item = (begin: string, end: string | undefined, id: string, versie: number) => vbo(NEW, "Verblijfsobject in gebruik", { begin, ...(end ? { end } : {}), area: 62, adres: id, versie });
    fake.bag[`verblijfsobjecten/${NEW}/lvc`] = lvc(item("2010-01-01", "2015-01-01", adres, 1), item("2015-01-01", undefined, NEW_NUM, 2));
    fake.bag[`nummeraanduidingen/${OTHER}/lvc`] = lvc(num(OTHER, "Naamgeving uitgegeven", number));
    fake.bag[`adresseerbareobjecten?nummeraanduidingIdentificatie=${NEW_NUM}`] = atAddress(vbo(NEW, "Verblijfsobject in gebruik", { begin: "2015-01-01", adres: NEW_NUM }));
    return fake;
  }

  test("another nummeraanduiding then: named, and said not to be the asked one", async () => {
    const r = await ask(moved({ begin: "2009-01-01", nr: 30, street: STREET }, OTHER), "Voorbeeldstraat 28, Utrecht", "2012-01-01");
    expect(note(r)).toEqual(["On 2012-01-01 the main address of the object was Voorbeeldstraat 30, 3512HJ, not the asked one."]);
  });

  const other = (r: any) => r.notities.filter((n: string) => n.includes("another nummeraanduiding"));

  test("another nummeraanduiding with the same written address: that is said, not another address", async () => {
    const r = await ask(moved({ begin: "2009-01-01", street: STREET }, OTHER), "Voorbeeldstraat 28, Utrecht", "2012-01-01");
    expect(other(r)).toEqual([`On 2012-01-01 the address had another nummeraanduiding (${OTHER}) in the register.`]);
    expect(note(r)).toEqual([]);
  });

  test("the same street and number at another postcode is the same address", async () => {
    const r = await ask(moved({ begin: "2009-01-01", postcode: "3512XX", street: STREET }, OTHER), "Voorbeeldstraat 28, Utrecht", "2012-01-01");
    expect(other(r)).toEqual([`On 2012-01-01 the address had another nummeraanduiding (${OTHER}) in the register.`]);
    expect(note(r)).toEqual([]);
  });

  const OLDSTREET = "0344300000000009";
  const changed = (first: Partial<Parameters<typeof num>[2]>): Fake => {
    const fake = split();
    fake.bag[`openbareruimten/${OLDSTREET}/lvc`] = lvc(opr(OLDSTREET, "Oudestraat", { begin: "1990-01-01" }));
    fake.bag[`nummeraanduidingen/${NEW_NUM}/lvc`] = lvc(num(NEW_NUM, "Naamgeving uitgegeven", { begin: "2019-02-04", end: "2020-01-01", street: STREET, ...first }), num(NEW_NUM, "Naamgeving uitgegeven", { begin: "2020-01-01", street: STREET, versie: 2 }));
    return fake;
  };

  test.each([
    ["another postcode", { postcode: "3512XX" }, "Voorbeeldstraat 28, 3512XX"],
    ["another street", { street: OLDSTREET }, "Oudestraat 28, 3512HJ"],
  ])("the same nummeraanduiding with %s then: shown, and not denied", async (_label, first, adres) => {
    const r = await ask(changed(first), "Voorbeeldstraat 28, Utrecht", "2019-06-01");
    expect(r.opDatum.adres).toBe(adres);
    expect(r.notities.join(" ")).not.toMatch(/main address|another nummeraanduiding/);
  });

  test("a second address of the object, whose street was not read: no claim that it is or is not the same", async () => {
    const fake = moved({ begin: "2009-01-01", street: STREET }, OTHER);
    fake.bag[`verblijfsobjecten/${NEW}/lvc`] = lvc(vbo(NEW, "Verblijfsobject in gebruik", { begin: "2010-01-01", area: 62, adres: OTHER }));
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht", "2012-01-01");
    expect(r.notities).toContain("On 2012-01-01 the main address of the object was Voorbeeldstraat 28, 3512HJ.");
    expect(other(r)).toEqual([]);
  });

  test("the same number and postcode in another street is another address", async () => {
    const fake = moved({ begin: "2009-01-01", street: "0344300000000009" }, OTHER);
    fake.bag["openbareruimten/0344300000000009/lvc"] = lvc(opr("0344300000000009", "Zijstraat", { begin: "1990-01-01" }));
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht", "2012-01-01");
    expect(note(r)).toEqual(["On 2012-01-01 the main address of the object was Zijstraat 28, 3512HJ, not the asked one."]);
  });

  test("another nummeraanduiding in a street with another id and the same name is the same address", async () => {
    const fake = moved({ begin: "2009-01-01", street: "0344300000000009" }, OTHER);
    fake.bag["openbareruimten/0344300000000009/lvc"] = lvc(opr("0344300000000009", "Voorbeeldstraat", { begin: "1990-01-01" }));
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht", "2012-01-01");
    expect(other(r)).toEqual([`On 2012-01-01 the address had another nummeraanduiding (${OTHER}) in the register.`]);
    expect(note(r)).toEqual([]);
  });

  test.each([["the street of that day", OLDSTREET], ["the asked street", STREET]])("%s could not be read: no claim that it is another address", async (_label, failing) => {
    const fake = moved({ begin: "2009-01-01", street: OLDSTREET }, OTHER);
    fake.bag[`openbareruimten/${OLDSTREET}/lvc`] = lvc(opr(OLDSTREET, "Zijstraat", { begin: "1990-01-01" }));
    fake.bag[`openbareruimten/${failing}/lvc`] = notFound("openbareruimte");
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht", "2012-01-01");
    expect(r.fouten.map((f: any) => f.onderdeel)).toContain(`openbareruimte ${failing}`);
    expect(r.notities.join(" ")).toContain("On 2012-01-01 the main address of the object was ");
    expect(note(r)).toEqual([]);
    expect(other(r)).toEqual([]);
  });

  test("one street id is one street, also when its history could not be read", async () => {
    const fake = moved({ begin: "2009-01-01", street: STREET }, OTHER);
    fake.bag[`openbareruimten/${STREET}/lvc`] = notFound("openbareruimte");
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht", "2012-01-01");
    expect(other(r)).toEqual([`On 2012-01-01 the address had another nummeraanduiding (${OTHER}) in the register.`]);
  });

  test("asked by the id of a nummeraanduiding: no word of an asked address", async () => {
    const r = await ask(moved({ begin: "2009-01-01", nr: 30, street: STREET }, OTHER), NEW_NUM, "2012-01-01");
    expect(r.notities).toContain("On 2012-01-01 the main address of the object was Voorbeeldstraat 30, 3512HJ.");
    expect(note(r)).toEqual([]);
  });

  test("a version without a main address says nothing of the address", async () => {
    const fake = split();
    fake.bag[`verblijfsobjecten/${NEW}/lvc`] = lvc(vbo(NEW, "Verblijfsobject in gebruik", { begin: "2010-01-01", end: "2015-01-01", versie: 1 }), vbo(NEW, "Verblijfsobject in gebruik", { begin: "2015-01-01", adres: NEW_NUM, versie: 2 }));
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht", "2012-01-01");
    expect(r.notities.join(" ")).not.toMatch(/main address|another nummeraanduiding/);
  });

  test("the same nummeraanduiding with another number then", async () => {
    const fake = split();
    const lijn = [num(NEW_NUM, "Naamgeving uitgegeven", { begin: "2019-02-04", end: "2020-01-01", nr: 26, street: STREET }), num(NEW_NUM, "Naamgeving uitgegeven", { begin: "2020-01-01", street: STREET, versie: 2 })];
    fake.bag[`nummeraanduidingen/${NEW_NUM}/lvc`] = lvc(...lijn);
    const r = await ask(fake, "Voorbeeldstraat 28, Utrecht", "2019-06-01");
    expect(note(r)).toEqual(["On 2019-06-01 the main address of the object was Voorbeeldstraat 26, 3512HJ, not the asked one."]);
  });

  test("the same address then: no note", async () => {
    expect(note(await ask(split(), "Voorbeeldstraat 28, Utrecht", "2019-06-01"))).toEqual([]);
  });

  test("an object asked by its id has no asked address", async () => {
    const r = await ask(moved({ begin: "2009-01-01", nr: 30, street: STREET }, OTHER), NEW, "2012-01-01");
    expect(note(r)).toEqual([]);
  });
});
