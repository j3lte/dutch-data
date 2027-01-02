/** nearbyInvestigations: CPTs and drillings around a place. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { nearbyInvestigations, type NearbyInput, type NearbyResult, type PutResult } from "../../../src/sources/bodem/nearby.ts";
import type { Bodem } from "../../../src/sources/bodem/types.ts";
import { json, runTest, testSession, world, type Route } from "../../support/effect.ts";
import { kindOf, refused, searches, searchXml, xml, type Obj } from "./helpers.ts";
import { collections, areaRoute, PUNT } from "./wells-helpers.ts";

const PLACE = "52.0868,5.1184";
/** One degree of latitude is about 111 km: metres north of the place. */
const north = (m: number) => 52.0868 + m / 111_195;

function obj(n: number, m: number, more: Partial<Obj> = {}): Obj {
  return { id: `X${String(n).padStart(3, "0")}`, lat: north(m), lon: 5.1184, depth: 10, date: "2020-05-01", ...more };
}

function input(more: Partial<NearbyInput> = {}): NearbyInput {
  return { locatie: PLACE, soort: "sondering", straalM: 500, limit: 20, ...more };
}

const cpt = (...o: Obj[]): Route => searches({ cpt: searchXml("cpt", o) });
const drillings = (gt: Obj[], g: Obj[] = [], p: Obj[] = []): Route => searches({ bhrgt: searchXml("bhrgt", gt), bhrg: searchXml("bhrg", g), bhrp: searchXml("bhrp", p) });
const objects = (i: NearbyInput) => nearbyInvestigations(i) as Bodem<NearbyResult>;
const wells = (i: NearbyInput) => nearbyInvestigations(i) as Bodem<PutResult>;
const flip = <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.flip(e);
const ids = (r: { items: Record<string, unknown>[] }) => r.items.map((x) => x.bron);
const notes = (r: { opmerkingen?: string[] }) => (r.opmerkingen ?? []).join("\n");

describe("nearbyInvestigations", () => {
  test("nearest first, ties by id, outside the circle dropped, counted against shown", async () => {
    const r = await runTest(objects(input({ limit: 2 })), { route: cpt(obj(3, 100), obj(2, 100), obj(1, 300), obj(4, 520), obj(5, 0, { deregistered: true })) });
    expect(r.gevonden).toBe(3);
    expect(r.getoond).toBe(2);
    expect(ids(r)).toEqual(["X002", "X003"]);
    expect(r.items[0]).toMatchObject({ register: "CPT", afstandM: 100, einddiepteM: 10, datum: "2020-05-01", hoogteMNAP: 1.5, kwaliteitsregime: "IMBRO" });
    expect(r.items[0]).not.toHaveProperty("referentie");
    expect(r.items[0]).not.toHaveProperty("inOnderzoek");
    expect(r.registers).toEqual([{ register: "CPT", gevonden: 3, objectLink: "https://publiek.broservices.nl/sr/cpt/v1/objects/{bron}", pagina: "https://www.dinoloket.nl/ondergrondgegevens?bro-id={bron}" }]);
    expect(r.soortGegeven).toBe("meting");
    expect(r.bron).toContain("BRO");
    expect(r).not.toHaveProperty("onvolledig");
  });

  const VIEW = "To view a CPT, put its bron in registers.pagina: the page of TNO (DINOloket), with a tab for its graph. TNO does not document this address.";

  test.each<[string, Partial<NearbyInput>, number]>([
    ["items", {}, 10],
    ["diepste", { minDiepteM: 30 }, 10],
  ])("how to view a CPT is said when one is shown as %s", async (_name, more, m) => {
    // BRO filters the depth itself; the second search, without it, finds the shallow one
    const route: Route = (_u, init) => xml(searchXml("cpt", String(init?.body).includes("depthInterval") ? [] : [obj(1, m)]));
    const r = await runTest(objects(input(more)), { route });
    expect(r.opmerkingen).toContain(VIEW);
  });

  test("no page and no note without a CPT", async () => {
    const r = await runTest(objects(input({ soort: "boring" })), { route: drillings([obj(1, 200)]) });
    expect(r.opmerkingen ?? []).not.toContain(VIEW);
    for (const register of r.registers) expect(register).not.toHaveProperty("pagina");
    expect((await runTest(objects(input()), { route: cpt() })).opmerkingen ?? []).not.toContain(VIEW);
  });

  test("a drilling search merges three registers", async () => {
    const r = await runTest(objects(input({ soort: "boring" })), { route: drillings([obj(1, 200)], [obj(2, 100)], [obj(3, 150)]) });
    expect(ids(r)).toEqual(["X002", "X003", "X001"]);
    expect(r.items.map((x) => x.register)).toEqual(["BHR-G", "BHR-P", "BHR-GT"]);
    expect(r.registers.map((x) => x.register)).toEqual(["BHR-GT", "BHR-G", "BHR-P"]);
  });

  test("columns appear only when a row needs them, on every row", async () => {
    const r = await runTest(objects(input()), { route: cpt(obj(1, 10, { referentie: "waterbodem", underReview: true }), obj(2, 20)) });
    expect(r.items.map((x) => [x.referentie, x.inOnderzoek])).toEqual([
      ["waterbodem", true],
      ["maaiveld", false],
    ]);
  });

  test("IMBRO/A is explained once and a height of 0.00 is doubted", async () => {
    const r = await runTest(objects(input()), { route: cpt(obj(1, 10, { regime: "IMBRO/A", offset: "0.000" }), obj(2, 20, { regime: "IMBRO/A" })) });
    expect(r.opmerkingen?.filter((n) => n.startsWith("IMBRO/A"))).toHaveLength(1);
    expect(notes(r)).toContain("0.00");
  });

  test("minDiepteM filters drillings, counts unknown depths and keeps BHR-P when at most 5", async () => {
    const r = await runTest(objects(input({ soort: "boring", minDiepteM: 5 })), { route: drillings([obj(1, 10, { depth: 5 }), obj(2, 20, { depth: 4 }), obj(3, 30, { depth: undefined })]) });
    expect(ids(r)).toEqual(["X001"]);
    expect(r.zonderBekendeDiepte).toBe(1);
    expect(r).not.toHaveProperty("diepste");
    expect(r.registers.find((x) => x.register === "BHR-P")).toMatchObject({ gevonden: 0 });
  });

  test("BHR-P is skipped above 5 m and the answer says so", async () => {
    const r = await runTest(objects(input({ soort: "boring", minDiepteM: 6 })), { route: drillings([obj(1, 10)]) });
    expect(world().calls.map((c) => kindOf(new URL(c.url))).sort()).toEqual(["bhrg", "bhrgt"]);
    expect(r.registers.find((x) => x.register === "BHR-P")?.overgeslagen).toContain("5 m");
    expect(notes(r)).toContain("BHR-P");
  });

  test("when minDiepteM removes everything the deepest one is given", async () => {
    const r = await runTest(objects(input({ soort: "boring", minDiepteM: 30 })), { route: drillings([obj(1, 10, { depth: 12 }), obj(2, 20, { depth: 25 }), obj(3, 900, { depth: 80 })]) });
    expect(r.gevonden).toBe(0);
    expect(r.diepste).toMatchObject({ bron: "X002", einddiepteM: 25, afstandM: 20 });
    expect(notes(r)).toContain("Nothing found reaches 30 m");
    expect(notes(r)).toContain("straalM");
  });

  test("with a register down the answer claims only what was found, and says it is incomplete", async () => {
    const route = searches({ bhrgt: searchXml("bhrgt", [obj(1, 10, { depth: 12 })]), bhrg: () => xml("<html/>") });
    const r = await runTest(objects(input({ soort: "boring", minDiepteM: 30 })), { route });
    expect(r.onvolledig).toBe(true);
    expect(notes(r)).toContain("Nothing found reaches 30 m");
    expect(notes(r)).not.toContain("Nothing in this circle");
  });

  test("CPT: BRO filters the depth; with nothing left it asks again without for the deepest", async () => {
    const route: Route = (_u, c) => xml(searchXml("cpt", c.body?.includes("depthInterval") ? [] : [obj(1, 10, { depth: 12 })]));
    const r = await runTest(objects(input({ minDiepteM: 30 })), { route });
    expect(world().calls).toHaveLength(2);
    expect(r.gevonden).toBe(0);
    expect(r.diepste).toMatchObject({ bron: "X001", einddiepteM: 12 });
  });

  test("CPT: a filtered answer with hits is one request", async () => {
    const r = await runTest(objects(input({ minDiepteM: 8 })), { route: cpt(obj(1, 10)) });
    expect(world().calls).toHaveLength(1);
    expect(r.gevonden).toBe(1);
    expect(notes(r)).toContain("without a known end depth are not counted");
  });

  test("CPT: the second search refused leaves no diepste and says so", async () => {
    const route: Route = (_u, c) => (c.body?.includes("depthInterval") ? xml(searchXml("cpt", [])) : refused());
    const r = await runTest(objects(input({ minDiepteM: 30 })), { route });
    expect(r.gevonden).toBe(0);
    expect(r).not.toHaveProperty("diepste");
    expect(notes(r)).toContain("deepest");
  });

  test.each<[string, string[], number]>([
    ["2020", ["X001", "X002", "X003"], 1],
    ["2020-03", ["X001", "X002", "X003"], 1],
    ["2020-04-01", ["X001", "X003"], 1],
    ["2021-01-01", [], 1],
  ])("vanaf %s", async (vanaf, want, unknown) => {
    const route = cpt(obj(1, 10, { date: "2020" }), obj(2, 20, { date: "2020-03" }), obj(3, 30, { date: "2020-05-01" }), obj(4, 40, { date: "2019-12-31" }), obj(5, 50, { date: undefined }));
    const r = await runTest(objects(input({ vanaf })), { route });
    expect(ids(r)).toEqual(want);
    expect(r.zonderBekendeDatum).toBe(unknown);
  });

  test("the treatment of a partial date is said only when one passes on it", async () => {
    const partial = await runTest(objects(input({ vanaf: "2020-04-01" })), { route: cpt(obj(1, 10, { date: "2020" })) });
    expect(notes(partial)).toContain("year or month");
    const full = await runTest(objects(input({ vanaf: "2020-04-01" })), { route: cpt(obj(1, 10, { date: "2021-01-01" })) });
    expect(notes(full)).not.toContain("year or month");
  });

  test.each(["20-01-01", "2020-13-01", "2020-02-30", "spring"])("vanaf %s is an input error", async (vanaf) => {
    const e = await runTest(flip(nearbyInvestigations(input({ vanaf }))));
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect(world().calls).toHaveLength(0);
  });

  test("a street or town is no place", async () => {
    const e = await runTest(flip(nearbyInvestigations(input({ locatie: "Damstraat, Amsterdam" }))), {
      route: () => new Response(JSON.stringify({ response: { numFound: 1, docs: [{ type: "weg", weergavenaam: "Damstraat, Amsterdam", centroide_ll: "POINT(4.89 52.37)" }] } })),
    });
    expect((e as { message: string }).message).toStartWith('locatie "Damstraat, Amsterdam" is not an address');
  });

  test("one register failing or refused leaves the others, marked", async () => {
    const route = searches({ bhrgt: searchXml("bhrgt", [obj(1, 10)]), bhrg: refused, bhrp: () => xml("<html/>") });
    const r = await runTest(objects(input({ soort: "boring" })), { route });
    expect(ids(r)).toEqual(["X001"]);
    expect(r.onvolledig).toBe(true);
    expect(r.registers.find((x) => x.register === "BHR-G")?.fout).toContain("more than 2000");
    expect(r.registers.find((x) => x.register === "BHR-P")?.fout).toBeString();
    expect(r.registers.find((x) => x.register === "BHR-P")).not.toHaveProperty("gevonden");
  });

  test("all refused is an input error", async () => {
    const e = await runTest(flip(nearbyInvestigations(input({ soort: "boring" }))), { route: searches({ bhrgt: refused, bhrg: refused, bhrp: refused }) });
    expect(e).toMatchObject({ _tag: "ToolInputError" });
  });

  test("all failing is that error, also next to a refusal", async () => {
    const down = () => xml("<html/>");
    const e = await runTest(flip(nearbyInvestigations(input({ soort: "boring" }))), { route: searches({ bhrgt: refused, bhrg: down, bhrp: down }) });
    expect(e).toMatchObject({ _tag: "UpstreamError" });
  });
});

describe("nearbyInvestigations soort=put", () => {
  const place = `${PUNT.lat},${PUNT.lon}`;
  const c = collections([{ pk: 1, northM: 800, tubes: [{ n: 1, top: -1, series: [["GLD000000000001", "2010-01-01", "2026-11-01"]] }] }]);
  const put = (more: Partial<NearbyInput> = {}): NearbyInput => ({ locatie: place, soort: "put", limit: 20, ...more });

  test("searches 1 000 m by default and answers like the other kinds", async () => {
    const r = await runTest(wells(put()), { route: areaRoute(c) });
    expect(r).toMatchObject({ locatie: place, soort: "put", straalM: 1000, gevonden: 1, punt: { lat: PUNT.lat, lon: PUNT.lon } });
    expect(r.punt.x).toBeNumber();
    expect(r.reeksen[0]?.gld).toBe("GLD000000000001");
  });

  test("a postcode says which of its addresses was taken, for every soort", async () => {
    const found = { response: { numFound: 1, docs: [{ type: "adres", weergavenaam: "Domplein 21, 3512JE Utrecht", centroide_ll: `POINT(${PUNT.lon} ${PUNT.lat})`, id: "adr-1", score: 12 }] } };
    const located = (rest: Route): Route => (u, init) => (u.pathname.includes("locatieserver") ? json(found) : rest(u, init));
    const note = "A postcode covers several addresses; this is about one of them: Domplein 21, 3512JE Utrecht.";
    const well = await runTest(wells(put({ locatie: "3512JE" })), { route: located(areaRoute(c)) });
    expect(well.opmerkingen?.[0]).toBe(note);
    const cpts = await runTest(objects(input({ locatie: "3512 je" })), { route: located(cpt(obj(1, 10))) });
    expect(cpts.opmerkingen?.[0]).toBe(note);
  });

  test("keeps the notes of the place", async () => {
    const r = await runTest(wells(put({ locatie: `${PUNT.lon},${PUNT.lat}`, straalM: 900 })), { route: areaRoute(c) });
    expect(r.straalM).toBe(900);
    expect(r.opmerkingen?.[0]).toContain("swapped");
  });

  test("the default radius of the other kinds is 500 m", async () => {
    const r = await runTest(objects(input({ straalM: undefined })), { route: cpt(obj(1, 10)) });
    expect(r.straalM).toBe(500);
  });

  test.each<[NearbyInput, string]>([
    [put({ vanaf: "2020" }), "vanaf"],
    [put({ minDiepteM: 5 }), "minDiepteM"],
    [input({ reeksVanaf: "2020" }), "reeksVanaf"],
    [input({ soort: "boring", reeksVanaf: "2020" }), "reeksVanaf"],
  ])("a parameter of another soort is an input error (%#)", async (i, param) => {
    const e = await runTest(flip(nearbyInvestigations(i)));
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect((e as { message: string }).message).toContain(param);
    expect((e as { hint?: string }).hint).toBeString();
    expect(world().calls).toHaveLength(0);
  });
});

/** BRO leaves out CPTs that miss the depth (and those without one); the fake does too. */
function cptByDepth(objects: readonly Obj[], without?: () => Response): Route {
  return (_u, init) => {
    const from = (JSON.parse(String(init?.body)) as { depthInterval?: { beginDepth: number } }).depthInterval?.beginDepth;
    if (from === undefined && without) return without();
    return xml(searchXml("cpt", from === undefined ? objects : objects.filter((o) => (o.depth ?? -1) >= from)));
  };
}

describe("why the list is empty: minDiepteM x vanaf x what was found x soort", () => {
  const shallow = obj(1, 10, { depth: 12, date: "2022-03-01" });
  const old = obj(2, 20, { depth: 40, date: "1998-05-01" });
  const blank = obj(3, 30, { depth: undefined, date: undefined });
  const undated = obj(4, 40, { depth: 40, date: undefined });

  const since = "2020-01-01";
  const tooShallow = "Nothing found reaches 30 m in this circle; diepste is the deepest one found. A larger straalM may find a deeper one.";
  const tooShallowSince = `Nothing found that was done on or after ${since} reaches 30 m in this circle; diepste is the deepest of those. A larger straalM may find a deeper one.`;
  const allOld = (n: number) => `None of the ${n} found in this circle is dated on or after ${since}: the newest dated one is of 1998-05-01.`;
  const noDates = `None of the 1 found in this circle has a known date, so none can be shown to be on or after ${since}.`;
  const noDepth = "None of the 1 found has a known end depth, so none can be shown to reach 30 m.";
  const older = "1 older one reaches 30 m: leave vanaf out to list it.";
  const unknown = "1 without a known date reaches 30 m.";
  const none = "None of them is known to reach 30 m.";

  /** [found, minDiepteM, vanaf, gevonden, notes] */
  type Row = [string, Obj[], boolean, boolean, number, string[]];
  const sets: [string, Obj[], [number, string[]], [number, string[]], [number, string[]], [number, string[]]][] = [
    // name, objects, neither, vanaf only, minDiepteM only, both
    ["nothing", [], [0, []], [0, []], [0, []], [0, []]],
    ["only too shallow", [shallow], [1, []], [1, []], [0, [tooShallow]], [0, [tooShallowSince]]],
    ["only too old", [old], [1, []], [0, [allOld(1)]], [1, []], [0, [allOld(1), older]]],
    ["only without date or depth", [blank], [1, []], [0, [noDates]], [0, [noDepth]], [0, [noDates, none]]],
    ["only deep without date", [undated], [1, []], [0, [noDates]], [1, []], [0, [noDates, unknown]]],
    ["old deep and new shallow", [old, shallow], [2, []], [1, []], [1, []], [0, [tooShallowSince, older]]],
  ];
  const rows: Row[] = sets.flatMap(([name, o, a, b, c, d]): Row[] => [
    [name, o, false, false, ...a],
    [name, o, false, true, ...b],
    [name, o, true, false, ...c],
    [name, o, true, true, ...d],
  ]);
  const fixed = (n: string) => n.startsWith("For CPTs") || n.startsWith("BHR-P") || n.startsWith("To view a CPT");

  test.each(rows.flatMap((r) => (["sondering", "boring"] as const).map((soort) => [soort, ...r] as const)))(
    "%s, %s (minDiepteM %p, vanaf %p)",
    async (soort, _name, found, deep, dated, gevonden, expected) => {
      const i = input({ soort, ...(deep ? { minDiepteM: 30 } : {}), ...(dated ? { vanaf: "2020" } : {}) });
      const r = await runTest(objects(i), { route: soort === "sondering" ? cptByDepth(found) : drillings(found) });
      expect(r.gevonden).toBe(gevonden);
      expect((r.opmerkingen ?? []).filter((n) => !fixed(n))).toEqual(expected);
    },
  );

  const refusedAgain = () => refused();

  test("BRO refuses the search without depth: the date note counts only the CPTs that reach it", async () => {
    const r = await runTest(objects(input({ minDiepteM: 30, vanaf: "2020" })), { route: cptByDepth([old, shallow], refusedAgain) });
    expect(r.opmerkingen?.slice(0, 2)).toEqual([`None of the 1 CPTs found that reach 30 m is dated on or after ${since}: the newest dated one is of 1998-05-01.`, "Leave vanaf out to list them."]);
  });

  test("BRO refuses the search without depth and none reaches it: that is said", async () => {
    const r = await runTest(objects(input({ minDiepteM: 30, vanaf: "2020" })), { route: cptByDepth([shallow], refusedAgain) });
    expect(r.gevonden).toBe(0);
    expect(r.opmerkingen?.[0]).toBe("No CPT found in this circle reaches 30 m.");
  });
});

describe("geleidbaarheid: only CPTs with electrical conductivity", () => {
  /** The list of the whole country; any other search would be wrong. */
  const country = (...o: Obj[]): Route => (_u, init) => (String(init?.body).includes("electricalConductivity") ? xml(searchXml("cpt", o)) : undefined);
  const conductive = (more: Partial<NearbyInput> = {}) => input({ geleidbaarheid: true, straalM: undefined, ...more });
  const run = (more: Partial<NearbyInput>, ...o: Obj[]) => runTest(objects(conductive(more)), { route: country(...o) });
  const first = "Only CPTs with electrical conductivity are counted here";

  const near = obj(1, 800, { depth: 12, date: "2022-03-01" });
  const deep = obj(2, 9_000, { depth: 40, date: "1998-05-01" });
  const far = obj(3, 30_000, { depth: 60, date: "2023-01-01" });
  const farthest = obj(4, 60_000, { depth: 80, date: "2024-01-01" });

  test("10 km by default, nearest first, the rest of the list left out", async () => {
    const r = await run({}, far, deep, near, farthest);
    expect(r.straalM).toBe(10_000);
    expect(ids(r)).toEqual(["X001", "X002"]);
    expect(r.gevonden).toBe(2);
    expect(r.registers[0]).toMatchObject({ register: "CPT", gevonden: 2 });
    expect(r.opmerkingen?.[0]).toBe(`${first} (4 in the whole country, rarely measured). bodem_cpt reads the values.`);
    expect(r).not.toHaveProperty("dichtstbijzijnde");
    expect(world().calls).toHaveLength(1);
  });

  test("minDiepteM and vanaf are filtered here, and unknown depths counted", async () => {
    const r = await run({ minDiepteM: 30, straalM: 50_000 }, near, deep, far, obj(5, 100, { depth: undefined }));
    expect(ids(r)).toEqual(["X002", "X003"]);
    expect(r.zonderBekendeDiepte).toBe(1);
    expect(notes(r)).not.toContain("For CPTs");
    const s = await run({ vanaf: "2020" }, near, deep);
    expect(ids(s)).toEqual(["X001"]);
  });

  test.each<[string, Partial<NearbyInput>, string | undefined, string]>([
    ["neither", { straalM: 500 }, "X001", "The nearest one that fits is at 0.8 km. Use straalM=800 to include it."],
    ["minDiepteM", { straalM: 500, minDiepteM: 30 }, "X002", "The nearest one that fits is at 9.0 km. Use straalM=9000 to include it."],
    ["vanaf", { straalM: 500, vanaf: "2023" }, "X003", "The nearest one that fits is at 30.0 km. Use straalM=30000 to include it."],
    ["both, beyond 50 km", { straalM: 50_000, minDiepteM: 70, vanaf: "2020" }, "X004", "The nearest one that fits is at 60.0 km."],
    ["none in the country", { minDiepteM: 100 }, undefined, "No CPT with electrical conductivity in the whole country is known to fit these filters."],
  ])("nothing in the circle, %s", async (_name, more, nearest, said) => {
    const r = await run(more, near, deep, far, farthest);
    expect(r.gevonden).toBe(0);
    expect(r.dichtstbijzijnde?.bron).toBe(nearest as never);
    expect(notes(r)).toContain(said);
    expect(r.opmerkingen?.[0]).toStartWith(first);
    if (nearest === "X004") expect(notes(r)).not.toContain("Use straalM");
  });

  test("a CPT without a known end depth is not the nearest that reaches minDiepteM", async () => {
    const r = await run({ straalM: 500, minDiepteM: 5 }, obj(1, 1000, { depth: undefined }), obj(2, 2000));
    expect(r.dichtstbijzijnde?.bron).toBe("X002");
  });

  test("the straalM to use is rounded up to the next 100 m, and the nearest row is like the others", async () => {
    const r = await run({ straalM: 500 }, obj(1, 1_234, { regime: "IMBRO/A" }));
    expect(notes(r)).toContain("Use straalM=1300 to include it.");
    expect(notes(r)).toContain("An empty circle is normal.");
    expect(notes(r)).toContain("put its bron in registers.pagina");
    expect(notes(r)).toContain("IMBRO/A");
    expect(r.dichtstbijzijnde).toMatchObject({ bron: "X001", afstandM: 1234, einddiepteM: 10 });
  });

  test.each<[number, boolean, boolean]>([
    [10_000, true, false],
    [50_000, true, false],
    [500, false, true],
    [3000, false, false],
  ])("radius %i m (geleidbaarheid %p): a larger straalM is suggested %p", async (straalM, filter, suggested) => {
    const route: Route = filter ? country(obj(1, 10, { depth: 12 })) : searches({ bhrgt: searchXml("bhrgt", [obj(1, 10, { depth: 12 })]), bhrg: searchXml("bhrg", []) });
    const more: Partial<NearbyInput> = filter ? { geleidbaarheid: true } : { soort: "boring" };
    const r = await runTest(objects(input({ ...more, straalM, minDiepteM: 30 })), { route });
    expect(notes(r)).toContain("Nothing found reaches 30 m");
    expect(notes(r).includes("A larger straalM")).toBe(suggested);
  });

  test("two places use one cached list", async () => {
    const s = testSession({ route: country(near) });
    try {
      await s.run(objects(conductive()));
      await s.run(objects(conductive({ locatie: "51.9,4.5" })));
      expect(s.world.calls.filter((c) => c.url.includes("broservices"))).toHaveLength(1);
    } finally {
      await s.dispose();
    }
  });

  test.each<[string, Route]>([
    ["is refused", () => refused()],
    ["is no XML", () => xml("<html/>")],
  ])("a search that %s is an error, not an empty answer", async (_name, route) => {
    const e = await runTest(flip(nearbyInvestigations(conductive())), { route });
    expect(e).toMatchObject({ _tag: "UpstreamError" });
  });

  test.each(["boring", "put"] as const)("the hint for geleidbaarheid with soort=%s names both measurements", async (soort) => {
    const e = await runTest(flip(nearbyInvestigations(input({ soort, geleidbaarheid: true }))));
    const { hint } = e as { hint?: string };
    expect(hint).toContain("soort=sondering");
    expect(hint).toContain("bodem_resistivity");
  });

  test("a circle too large for wells names the tool that finds their formation resistance dossiers", async () => {
    const hintOf = async (soort: "put" | "boring") => ((await runTest(flip(nearbyInvestigations(input({ soort, straalM: 10_000 }))))) as { hint?: string }).hint;
    expect(await hintOf("put")).toContain("bodem_resistivity");
    expect(await hintOf("boring")).not.toContain("bodem_resistivity");
  });

  test.each<[string, NearbyInput, string]>([
    ["with boring", input({ soort: "boring", geleidbaarheid: true }), "geleidbaarheid"],
    ["with put", input({ soort: "put", geleidbaarheid: true }), "geleidbaarheid"],
    ["a large radius without it", input({ straalM: 3001 }), "straalM"],
    ["a large radius with false", input({ straalM: 3001, geleidbaarheid: false }), "straalM"],
    ["a large radius for wells", input({ soort: "put", straalM: 5000 }), "straalM"],
  ])("%s is an input error without a request", async (_name, i, said) => {
    const e = await runTest(flip(nearbyInvestigations(i)));
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect((e as { message: string }).message).toContain(said);
    expect((e as { hint?: string }).hint).toBeString();
    expect(world().calls).toHaveLength(0);
  });

  test("false is the same as absent", async () => {
    const r = await runTest(objects(input({ geleidbaarheid: false, straalM: undefined })), { route: cpt(obj(1, 10)) });
    expect(r.straalM).toBe(500);
    expect(notes(r)).not.toContain("conductivity");
  });
});
