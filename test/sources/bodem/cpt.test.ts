/** bodem_cpt: cone resistance, friction and conductivity over depth of one CPT. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { COLUMNS } from "../../../src/sources/bodem/cpt-values.ts";
import { cptValues, type CptInput } from "../../../src/sources/bodem/cpt.ts";
import { runTest, world, type Route } from "../../support/effect.ts";
import { fixture, xml } from "./helpers.ts";

const ID = "CPT000000000001";
const MISSING = "-999999";

interface Fake {
  /** [track length, depth, conductivity, inclination, cone resistance, friction, friction ratio] */
  rows?: (number | null)[][];
  measured?: string[];
  offset?: string;
  datum?: string;
  method?: string;
  finalDepth?: string;
  predrilled?: string;
  regime?: string;
  deregistered?: boolean;
  underReview?: boolean;
  control?: [string, string];
  date?: string;
}

const DEFAULT_MEASURED = ["penetrationLength", "depth", "coneResistance", "electricalConductivity", "inclinationResultant"];

function values(rows: (number | null)[][]): string {
  return rows
    .map(([l, d = null, ec = null, incl = null, qc = null, fs = null, rf = null]) => {
      const t = Array<string>(25).fill(MISSING);
      for (const [column, v] of [[0, l], [1, d], [10, ec], [15, incl], [3, qc], [18, fs], [24, rf]] as const) if (v !== null && v !== undefined) t[column] = String(v);
      return t.join(",");
    })
    .join(";");
}

/** A made-up CPT object in the shape of a real one. */
function object(f: Fake = {}): string {
  const measured = f.measured ?? DEFAULT_MEASURED;
  const rows = f.rows ?? [[1, 1, 0.5, 0]];
  const offset = f.offset === "" ? `<cptcommon:offset uom="m" xsi:nil="true"/>` : `<cptcommon:offset uom="m">${f.offset ?? "2.000"}</cptcommon:offset>`;
  const control = f.control ? `<cptcommon:electricalConductivityBefore uom="S/m">${f.control[0]}</cptcommon:electricalConductivityBefore><cptcommon:electricalConductivityAfter uom="S/m">${f.control[1]}</cptcommon:electricalConductivityAfter>` : "";
  const parameters = COLUMNS.map(([n]) => `<cptcommon:${n}>${measured.includes(n) ? "ja" : "nee"}</cptcommon:${n}>`).join("");
  return `<dispatchDataResponse><brocom:responseType>dispatch</brocom:responseType><dispatchDocument><CPT_O><brocom:broId>${ID}</brocom:broId><brocom:qualityRegime>${f.regime ?? "IMBRO"}</brocom:qualityRegime><standardizedLocation><gml:pos>52.0 5.0</gml:pos></standardizedLocation><deliveredVerticalPosition><cptcommon:localVerticalReferencePoint>maaiveld</cptcommon:localVerticalReferencePoint>${offset}<cptcommon:verticalDatum>${f.datum ?? "NAP"}</cptcommon:verticalDatum><cptcommon:verticalPositioningMethod>${f.method ?? "RTKGPS0tot4cm"}</cptcommon:verticalPositioningMethod></deliveredVerticalPosition><cptcommon:predrilledDepth uom="m">${f.predrilled ?? "0.00"}</cptcommon:predrilledDepth><cptcommon:finalDepth uom="m">${f.finalDepth ?? "1.000"}</cptcommon:finalDepth>${control}<cptcommon:conePenetrationTest><om:phenomenonTime><gml:timePosition>${f.date ?? "2020-05-01T08:00:00+02:00"}</gml:timePosition></om:phenomenonTime><swe:TextEncoding decimalSeparator="." tokenSeparator="," blockSeparator=";"/><cptcommon:values>${values(rows)};</cptcommon:values></cptcommon:conePenetrationTest><cptcommon:parameters>${parameters}</cptcommon:parameters><brocom:underReview>${f.underReview ? "ja" : "nee"}</brocom:underReview><brocom:deregistered>${f.deregistered ? "ja" : "nee"}</brocom:deregistered></CPT_O></dispatchDocument></dispatchDataResponse>`;
}

const serve = (body: string): Route => (u) => (u.pathname.startsWith("/sr/cpt/v1/objects/") ? xml(body) : undefined);
const run = (f: Fake, input: Partial<CptInput> = {}) => runTest(cptValues({ cpt: ID, ...input }), { route: serve(object(f)) });
const flip = <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.flip(e);
const notes = (r: { opmerkingen: string[] }) => r.opmerkingen.join("\n");

/** Every cm from `from` to `to` m (by depth), with this conductivity. */
function line(from: number, to: number, ec: (m: number) => number | null = () => 0.5): (number | null)[][] {
  const n = Math.round((to - from) * 50);
  return Array.from({ length: n + 1 }, (_, i) => {
    const m = Math.round((from + i * 0.02) * 1000) / 1000;
    return [m, m, ec(m), 0];
  });
}

const SOIL = "This is the conductivity of soil and pore water together.";
const PAGE = "pagina is the page of TNO (DINOloket) for this CPT, with a tab for its graph. TNO does not document this address, so it may change. link is the XML of the BRO.";
const NUMBERS = "These are measurements. They do not say which soil this is, what it can bear or which foundation fits. Asked for that, give the numbers and no verdict, not even a probable one: a geotechnical engineer judges it, with the load and an investigation on the spot.";
const RATIO = "wrijvingsgetal is the friction ratio as BRO delivers it, not recalculated; wrijvingsgetalGem is the mean of those ratios.";

describe("a real CPT", () => {
  const real = (file: string, id: string, input: Partial<CptInput> = {}) => runTest(cptValues({ cpt: id, ...input }), { route: serve(fixture(file)) });

  test("facts, values and steps", async () => {
    const r = await real("object-cpt-ec.xml", " cpt000000044567 ");
    expect(world().calls.map((c) => c.url)).toEqual(["https://publiek.broservices.nl/sr/cpt/v1/objects/CPT000000044567"]);
    expect(r).toMatchObject({
      cpt: "CPT000000044567",
      soortGegeven: "meting",
      punt: { lat: 51.505876, lon: 3.717521 },
      datum: "2007-10-19",
      einddiepteM: 20,
      voorgeboordTotM: 0,
      referentiepunt: "maaiveld",
      hoogteMNAP: 1.31,
      hoogteMethode: "onbekend",
      kwaliteitsregime: "IMBRO/A",
      link: "https://publiek.broservices.nl/sr/cpt/v1/objects/CPT000000044567",
    });
    for (const name of ["conusweerstand", "plaatselijke wrijving", "wrijvingsgetal"]) expect(r.ookGemeten).not.toContain(name);
    expect(r.sondeerwaarden?.grootheden.map((g) => g.grootheid)).toEqual(["conusweerstand", "plaatselijke wrijving", "wrijvingsgetal"]);
    expect(r.pagina).toBe("https://www.dinoloket.nl/ondergrondgegevens?bro-id=CPT000000044567");
    expect(r.ookGemeten).not.toContain("elektrische geleidbaarheid");
    expect(r.ookGemeten).not.toContain("diepte");
    expect(r).not.toHaveProperty("inOnderzoek");
    expect(r.geleidbaarheid).toMatchObject({ eenheid: "S/m", langs: "diepte", gemetenVanM: 0.02, gemetenTotM: 19.62, nulwaarden: 0 });
    expect(r.geleidbaarheid).not.toHaveProperty("controleVoor");
    expect(r.stappen[0]).toHaveProperty("vanMNAP");
    expect(r.stappen.reduce((n, s) => n + s.metingen, 0)).toBe(r.geleidbaarheid?.metingen as number);
    expect(r.bron).toContain("BRO");
  });

  test("no conductivity: null with a reason, and how to find one", async () => {
    const r = await real("object-cpt-plain.xml", "CPT000000004594");
    expect(r.geleidbaarheid).toBeNull();
    expect(r.stappen).toEqual([]);
    expect(r.reden).toBe("This CPT did not measure electrical conductivity. Few do: bodem_nearby soort=sondering geleidbaarheid=true finds those.");
    expect(notes(r)).not.toContain("365");
    expect(notes(r)).not.toContain(SOIL);
  });

  // The expected numbers are of a separate calculation over the 16 rows of the fixture.
  test("no conductivity: cone resistance, friction and friction ratio", async () => {
    const r = await real("object-cpt-plain.xml", "CPT000000004594");
    const s = r.sondeerwaarden;
    expect(s).toMatchObject({ langs: "diepte", gemetenVanM: 0, gemetenTotM: 0.3, stapM: 0.02 });
    expect(s?.grootheden).toEqual([
      { grootheid: "conusweerstand", eenheid: "MPa", metingen: 16, zonderWaarde: 0, gem: 0.375, laagste: 0.112, laagsteOpM: 0, hoogste: 0.495, hoogsteOpM: 0.18 },
      { grootheid: "plaatselijke wrijving", eenheid: "MPa", metingen: 11, zonderWaarde: 5, gem: -0.001, laagste: -0.002, laagsteOpM: 0.1, hoogste: 0, hoogsteOpM: 0.16 },
      { grootheid: "wrijvingsgetal", eenheid: "%", metingen: 1, zonderWaarde: 15, gem: 0, laagste: 0, laagsteOpM: 0.16, hoogste: 0, hoogsteOpM: 0.16 },
    ]);
    expect(s?.stappen).toHaveLength(15);
    expect(s?.stappen[0]).toMatchObject({ vanM: 0, totM: 0.02, conusGem: 0.112, wrijvingGem: null, wrijvingsgetalGem: null });
    expect(s?.stappen[8]).toMatchObject({ vanM: 0.16, totM: 0.18, conusGem: 0.494, wrijvingGem: 0, wrijvingsgetalGem: 0, wrijvingsgetalMin: 0, wrijvingsgetalMax: 0 });
    expect(s?.stappen[14]).toMatchObject({ vanM: 0.28, totM: 0.3, conusGem: 0.474, conusMin: 0.465, conusMax: 0.483, wrijvingGem: -0.002 });
    expect(r.opmerkingen).toContain("plaatselijke wrijving: 11 readings are 0 or lower, between 0.1 and 0.3 m. They count as delivered; a friction ratio beside them says little.");
    expect(r.opmerkingen).toContain("The rows end at 0.3 m, above the end depth of 29.34 m.");
    expect(r.opmerkingen).toContain("sondeerwaarden: 16 readings are thinned to 15 steps. Min and Max of the cone resistance and the friction ratio keep a thin layer visible.");
    expect(r.opmerkingen).toContain(RATIO);
    expect(r.opmerkingen).toContain(NUMBERS);
    expect(r.opmerkingen).toContain(PAGE);
    expect(notes(r)).not.toContain("are missing");
  });

  test("a depth that starts at the predrilled hole: by track length", async () => {
    const r = await real("object-cpt-predrilled.xml", "CPT000000224863");
    expect(r.geleidbaarheid).toMatchObject({ langs: "sondeertrajectlengte", gemetenVanM: 1.3 });
    expect(r.sondeerwaarden).toMatchObject({ langs: "sondeertrajectlengte", gemetenVanM: 1.3 });
    expect(notes(r)).toContain("1.28 m too small");
    expect(notes(r)).toContain("predrilled hole");
  });

  test("no depth delivered: by track length", async () => {
    const r = await real("object-cpt-track.xml", "CPT000000007350");
    expect(r.geleidbaarheid?.langs).toBe("sondeertrajectlengte");
    expect(notes(r)).toContain("BRO delivered no depth");
  });

  test("the values of the dissipation tests are not read", async () => {
    const r = await real("object-cpt-dissipation.xml", "CPT000000249184");
    expect((r.geleidbaarheid?.metingen ?? 0) + (r.geleidbaarheid?.zonderWaarde ?? 0) + (r.geleidbaarheid?.nulwaarden ?? 0)).toBe(62);
    const cone = r.sondeerwaarden?.grootheden[0];
    expect((cone?.metingen ?? 0) + (cone?.zonderWaarde ?? 0)).toBe(62);
  });
});

describe("input", () => {
  test.each<[string, Partial<CptInput>]>([
    ["not an id", { cpt: "44567" }],
    ["a drilling id", { cpt: "BHR000000378640" }],
    ["vanM equal to totM", { vanM: 2, totM: 2 }],
    ["vanM above totM", { vanM: 3, totM: 2 }],
    ["equal after rounding to mm", { vanM: 2, totM: 2.0004 }],
  ])("%s is an input error without a request", async (_name, input) => {
    const e = await runTest(flip(cptValues({ cpt: ID, ...input })));
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect((e as { hint?: string }).hint).toBeString();
    expect(world().calls).toHaveLength(0);
  });

  test("an FRD id is sent to bodem_resistivity", async () => {
    const e = await runTest(flip(cptValues({ cpt: " frd000000000002 " })));
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect((e as { hint?: string }).hint).toBe("An FRD id is a formation resistance dossier, not a CPT: bodem_resistivity reads it with frd=FRD000000000002.");
    expect(world().calls).toHaveLength(0);
  });

  test("another wrong id is sent to bodem_nearby", async () => {
    const e = await runTest(flip(cptValues({ cpt: "BHR000000378640" })));
    expect((e as { hint?: string }).hint).toBe("A CPT id is CPT and 12 digits. Find one with bodem_nearby soort=sondering.");
  });

  test.each(["FRD12", "FRD0000000000023", "FRDX00000000002"])("%s is no whole FRD id: no call is promised with it", async (cpt) => {
    const e = await runTest(flip(cptValues({ cpt })));
    expect((e as { hint?: string }).hint).toBe("An FRD id is a formation resistance dossier, not a CPT, and has 12 digits: see bodem_resistivity.");
    expect(world().calls).toHaveLength(0);
  });

  test("an unknown id is an input error", async () => {
    const e = await runTest(flip(cptValues({ cpt: ID })), { route: serve(fixture("object-unknown.xml")) });
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect((e as { hint?: string }).hint).toContain("bodem_nearby soort=sondering.");
    expect((e as { hint?: string }).hint).not.toContain("geleidbaarheid");
  });

  test.each<[string, (x: string) => string]>([
    ["other parameters", (x) => x.replace("<cptcommon:poreRatio>nee</cptcommon:poreRatio>", "")],
    ["another separator", (x) => x.replace('tokenSeparator=","', 'tokenSeparator=" "')],
    ["a short row", (x) => x.replace(/<cptcommon:values>[^,]*,/, "<cptcommon:values>")],
    ["no test", (x) => x.replace(/conePenetrationTest/g, "otherTest")],
  ])("%s is an upstream error, never a guess", async (_name, change) => {
    const e = await runTest(flip(cptValues({ cpt: ID })), { route: serve(change(object())) });
    expect(e).toMatchObject({ _tag: "UpstreamError" });
    expect((e as { message: string }).message).toContain("shape");
  });

  test("an own step with more than 300 steps names the smallest that fits", async () => {
    const e = await runTest(flip(cptValues({ cpt: ID, stapM: 0.02 })), { route: serve(object({ rows: line(0, 10), finalDepth: "10" })) });
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect((e as { hint?: string }).hint).toContain("0.034");
  });
});

describe("range and steps", () => {
  test("0 to 200 m on a short CPT: the step follows the overlap with what was measured", async () => {
    const r = await run({ rows: line(1, 3) }, { vanM: 0, totM: 200 });
    expect(r.geleidbaarheid?.stapM).toBe(0.05);
    expect(r.stappen).toHaveLength(40);
    expect(r.stappen[0]).toMatchObject({ vanM: 1, totM: 1.05 });
    expect(r.stappen.at(-1)).toMatchObject({ totM: 3 });
  });

  test("metingen, lowest and highest are those of the range asked", async () => {
    const r = await run({ rows: line(0, 4, (m) => (m === 0 ? 1.5 : m === 2 ? 0.9 : 0.5)), finalDepth: "4" }, { vanM: 1, totM: 3 });
    expect(r.geleidbaarheid).toMatchObject({ gemetenVanM: 0, gemetenTotM: 4, metingen: 101, laagste: 0.5, laagsteOpM: 1, hoogste: 0.9, hoogsteOpM: 2 });
  });

  test("the NAP of a step is the height minus its depth", async () => {
    const r = await run({ rows: line(1, 2), offset: "1.310" }, { stapM: 0.5 });
    expect(r.stappen[0]).toMatchObject({ vanM: 1, totM: 1.5, vanMNAP: 0.31, totMNAP: -0.19, gem: 0.5, min: 0.5, max: 0.5, metingen: 25 });
  });

  test.each<[string, Fake]>([
    ["no height", { offset: "" }],
    ["another datum", { datum: "LAT" }],
    ["track length without inclination", { measured: ["penetrationLength", "electricalConductivity"], rows: [[1, null, 0.5]] }],
  ])("%s: no NAP keys at all", async (_name, f) => {
    const r = await run(f);
    expect(r.stappen[0]).not.toHaveProperty("vanMNAP");
    expect(r.stappen[0]).not.toHaveProperty("totMNAP");
  });

  test("a gap inside keeps its row", async () => {
    const r = await run({ rows: line(0, 1, (m) => (m > 0.2 && m < 0.6 ? null : 0.5)) }, { stapM: 0.2 });
    expect(r.stappen[1]).toMatchObject({ vanM: 0.2, totM: 0.4, metingen: 1 });
    expect(r.stappen[2]).toEqual({ vanM: 0.4, totM: 0.6, vanMNAP: 1.6, totMNAP: 1.4, gem: null, min: null, max: null, metingen: 0 });
  });

  test("a range without values says what was measured", async () => {
    const r = await run({ rows: line(1, 2), finalDepth: "2" }, { vanM: 5, totM: 6 });
    expect(r.geleidbaarheid).toMatchObject({ metingen: 0, laagste: null, hoogste: null, laagsteOpM: null, hoogsteOpM: null, stapM: null, gemetenVanM: 1, gemetenTotM: 2 });
    expect(r.stappen).toEqual([]);
    expect(notes(r)).toContain("There is no conductivity reading in the range asked. The nearest is at 2 m.");
    expect(notes(r)).toContain(SOIL);
  });

  const at = (...readings: [number, number | null][]) => readings.map(([m, ec]) => [m, m, ec, 0]);
  const WHOLE = at([1, 0.5], [1.5, 0.6], [3, 0.7], [3.5, 0.8]);
  const NONE = "There is no conductivity reading in the range asked.";
  const NONE_BUT_0 = "There is no conductivity reading other than 0 in the range asked.";

  test.each<[string, (number | null)[][], Partial<CptInput>, string]>([
    ["deeper than the readings", WHOLE, { vanM: 5, totM: 6 }, `${NONE} The nearest is at 3.5 m.`],
    ["deeper, without an end", WHOLE, { vanM: 5 }, `${NONE} The nearest is at 3.5 m.`],
    ["higher than the readings", WHOLE, { vanM: 0, totM: 0.5 }, `${NONE} The nearest is at 1 m.`],
    ["higher, without a start", WHOLE, { totM: 0.5 }, `${NONE} The nearest is at 1 m.`],
    ["between two readings", WHOLE, { vanM: 2, totM: 2.5 }, `${NONE} The nearest are at 1.5 m and 3 m.`],
    ["between two readings, with a missing one", at([1, 0.5], [2, null], [3, 0.7]), { vanM: 1.5, totM: 2.5 }, `${NONE} The nearest are at 1 m and 3 m.`],
    ["only a 0 in the range", at([1, 0.5], [2, 0], [3, 0.7]), { vanM: 1.5, totM: 2.5 }, `${NONE_BUT_0} The nearest other than 0 are at 1 m and 3 m.`],
    ["a 0 nearer than the nearest reading above 0", at([1, 0.5], [1.5, 0]), { vanM: 2, totM: 2.5 }, `${NONE} The nearest other than 0 is at 1 m.`],
    ["a reading below 0 nearest", at([1, 0.5], [2, -0.01], [3, 0]), { vanM: 2.5 }, `${NONE_BUT_0} The nearest other than 0 is at 2 m.`],
  ])("a range without a conductivity reading: %s", async (_name, rows, asked, said) => {
    const r = await run({ rows, finalDepth: "6" }, asked);
    expect(r.geleidbaarheid?.metingen).toBe(0);
    expect(r.opmerkingen.filter((n) => n.startsWith("There is no conductivity reading"))).toEqual([said]);
  });

  test.each<[string, (number | null)[][], Partial<CptInput>]>([
    ["a 0 and a missing one", at([1, 0], [1.02, null]), {}],
    ["only zeros", at([1, 0], [1.02, 0]), {}],
    ["only zeros, and a range without any", at([1, 0], [1.02, 0]), { vanM: 2 }],
    ["only missing ones", at([1, null], [1.02, null]), {}],
  ])("BRO lists conductivity but no value is usable: %s", async (_name, rows, asked) => {
    const r = await run({ rows }, asked);
    expect(r.geleidbaarheid).toBeNull();
    expect(r.stappen).toEqual([]);
    expect(r.reden).toContain("no usable reading");
    expect(notes(r)).not.toContain("There is no conductivity reading");
  });

  test("the tool says in the answer what it is about", async () => {
    const r = await run({ underReview: true, deregistered: true, control: ["-0.054", "-0.064"], date: "2023-04-21" });
    expect(r).toMatchObject({ inOnderzoek: true, datum: "2023-04-21", geleidbaarheid: { controleVoor: -0.054, controleNa: -0.064 } });
    expect(r.opmerkingen[0]).toContain("withdrawn");
  });
});

describe("notes: only what holds for this CPT", () => {
  const FLAT: Fake = { rows: line(0, 1), finalDepth: "1" };

  test("a plain one has only the note on soil and water", async () => {
    const r = await run({ rows: line(0.01, 0.99), finalDepth: "1" }, { stapM: 0.02 });
    expect(r.opmerkingen).toEqual([
      "BRO lists cone resistance or friction for this CPT, but it holds no reading of them, so sondeerwaarden is null.",
      `${SOIL} Clay conducts too. So this alone does not show whether the water is fresh or salt.`,
      PAGE,
    ]);
  });

  test.each<[string, Fake, string, string]>([
    ["track length with tilt", { rows: [[0, null, 0.5, 20], [10, null, 0.5, 20]], measured: ["penetrationLength", "electricalConductivity"], finalDepth: "10" }, "the real level is up to 0.60 m higher", "inclination is not recorded"],
    ["track length without inclination", { rows: [[1, null, 0.5]], measured: ["penetrationLength", "electricalConductivity"] }, "inclination is not recorded", "higher"],
    ["values of 2 S/m and more", { rows: [[1, 1, 2, 0], [1.02, 1.02, 4.35, 0]] }, "2 conductivity readings are 2 S/m or more, from 1 to 1.02 m.", "BRO accepts"],
    ["values of 9 S/m and more beside missing ones", { rows: [[1, 1, 9.5, 0], [1.02, 1.02, null, 0], [1.04, 1.04, 9, 0]] }, "BRO accepts 0 to 10 only", "below 0.1"],
    ["zeros", { rows: [[1, 1, 0, 0], [1.02, 1.02, 0.5, 0], [1.04, 1.04, 0, 0]] }, "2 conductivity readings are exactly 0, between 1 and 1.04 m: left out", "missing"],
    ["missing readings", { rows: [[1, 1, 0.5, 0], [1.02, 1.02, null, 0], [1.04, 1.04, 0.5, 0]] }, "1 conductivity reading is missing (rejected, not recorded or outside 0 to 10), the end of the test not counted.", "in the last"],
    ["the missing end of the test is no rejected reading", { rows: [[1, 1, 0.5, 0], [1.1, 1.1, null, 0], [1.2, 1.2, null, 0]] }, "no conductivity in the last 0.20 m", "missing"],
    ["nothing in a long last part", { rows: [[18, 18, 0.5, 0], [30, 30, null, 0]], finalDepth: "30" }, "There is no conductivity below 18 m, although the test went on to 30 m.", "most CPTs"],
    ["nothing in the last part", { rows: [[1, 1, 0.5, 0], [1.5, 1.5, null, 0]], finalDepth: "1.5" }, "no conductivity in the last 0.50 m", "rows end"],
    ["rows end above the end depth", { rows: [[1, 1, 0.5, 0]], finalDepth: "5" }, "The rows end at 1 m, above the end depth of 5 m.", "last"],
    ["rows without a depth", { rows: [[1, 1, 0.5, 0], [1.02, null, 0.5, 0]] }, "1 row has no depth", "track length"],
    ["all below the accuracy", { rows: [[1, 1, 0.05, 0]] }, "All conductivity readings are below 0.1 S/m.", "control"],
    ["a large control reading", { rows: [[1, 1, 0.1, 0]], control: ["0.01", "-0.06"] }, "control reading", "below 0.1"],
    ["IMBRO/A", { regime: "IMBRO/A" }, "IMBRO/A", "height"],
    ["unknown height method", { method: "onbekend" }, "positioning method is unknown", "IMBRO/A"],
    ["no height", { offset: "" }, "BRO gives no height for this CPT.", "higher"],
    ["height 0", { offset: "0.000" }, "0.00 can be a filled-in value", "no height"],
  ])("%s", async (_name, f, said, unsaid) => {
    const r = await run(f, { stapM: 0.5 });
    expect(notes(r)).toContain(said);
    expect(notes(r).replace(SOIL, "")).not.toContain(unsaid);
  });

  test("one reading is said in the singular, at one position", async () => {
    const r = await run({ rows: [[1, 1, 0, 0], [1.02, 1.02, 3, 0]] });
    expect(notes(r)).toContain("1 conductivity reading is 2 S/m or more, at 1.02 m.");
    expect(notes(r)).toContain("1 conductivity reading is exactly 0, at 1 m: left out of gem, min and max");
  });

  test("a tilt below a cm is not given as 0.00 m", async () => {
    const r = await run({ rows: [[1, null, 0.5, 0], [2, null, 0.5, 1]], measured: ["penetrationLength", "electricalConductivity"], finalDepth: "2" });
    expect(notes(r)).toContain("by the recorded tilt the real level is less than 0.01 m higher");
    expect(notes(r)).not.toContain("0.00 m higher");
  });

  test("a small control reading is not mentioned", async () => {
    const r = await run({ rows: [[1, 1, 0.5, 0]], control: ["-0.02", "0.02"] });
    expect(notes(r)).not.toContain("control reading");
  });

  test("nothing in the last part is not said of a range that stops before it", async () => {
    const r = await run({ rows: line(0, 2, (m) => (m > 1 ? null : 0.5)), finalDepth: "2" }, { totM: 0.5 });
    expect(notes(r)).not.toContain("in the last");
  });

  test("values of 2 S/m beside missing ones are not said to touch the limit of 10", async () => {
    const r = await run({ rows: [[1, 1, 3, 0], [1.02, 1.02, null, 0], [1.04, 1.04, 3, 0]] });
    expect(notes(r)).toContain("2 S/m or more");
    expect(notes(r)).not.toContain("BRO accepts");
  });

  test("rows that end 2 m above the end depth are mentioned, 0.9 m not", async () => {
    expect(notes(await run({ rows: line(0, 3), finalDepth: "5" }))).toContain("The rows end at 3 m");
    expect(notes(await run({ rows: line(0, 3), finalDepth: "3.9" }))).not.toContain("The rows end");
  });

  test("in a part of the CPT: the notes are on that part", async () => {
    const rows = line(0, 4, (m) => (m === 3 ? null : m < 2 ? 0.05 : m > 3.5 ? null : 0.9));
    const r = await run({ rows, finalDepth: "4" }, { totM: 1 });
    expect(notes(r)).toContain("All conductivity readings in this range are below 0.1 S/m.");
    expect(notes(r)).not.toContain("missing");
    expect(notes(r)).not.toContain("in the last");
    expect(notes(await run({ rows, finalDepth: "4" }, { totM: 3.5 }))).not.toContain("in the last");
    expect(notes(await run({ rows, finalDepth: "4" }, { totM: 3.8 }))).toContain("in the last 0.50 m");
  });

  test("a control reading is held against the whole CPT, not the part", async () => {
    const r = await run({ rows: line(0, 4, (m) => (m < 1 ? 0.05 : 0.9)), finalDepth: "4", control: ["0.04", "0.04"] }, { totM: 0.5 });
    expect(notes(r)).not.toContain("control reading");
  });

  test.each<[string, Partial<CptInput>, string | undefined]>([
    ["a chosen step", {}, "A smaller range with vanM and totM shows more detail."],
    ["an own step", { stapM: 1 }, "A smaller stapM shows more detail, if needed with a smaller range."],
    ["the smallest step", { stapM: 0.02 }, undefined],
  ])("what shows more detail: %s", async (_name, asked, said) => {
    const rows = Array.from({ length: 201 }, (_, i) => [i / 100, i / 100, 0.5, 0]);
    const thinned = (await run({ rows, finalDepth: "2" }, asked)).opmerkingen.find((n) => n.includes("are thinned to"));
    if (said) expect(thinned).toContain(said);
    else expect(thinned).toEndWith("visible.");
  });

  test("a step with only zeros is no gap", async () => {
    const r = await run({ rows: line(0, 3, (m) => (m >= 1 && m < 2 ? 0 : 0.002)), finalDepth: "3" }, { stapM: 1 });
    expect(r.stappen[1]).toMatchObject({ gem: null, metingen: 0, nulwaarden: 50 });
    expect(r.stappen[0]).toMatchObject({ nulwaarden: 0 });
    expect(r.stappen.reduce((n, s) => n + (s.nulwaarden ?? 0), 0)).toBe(r.geleidbaarheid?.nulwaarden as number);
  });

  test("without a zero no step has nulwaarden", async () => {
    const r = await run({ rows: line(0, 2), finalDepth: "2" }, { stapM: 1 });
    for (const step of r.stappen) expect(step).not.toHaveProperty("nulwaarden");
  });

  test("steps without values are not counted as steps the readings are thinned to", async () => {
    const r = await run({ rows: line(0, 10, (m) => (m > 0.5 ? 0 : 0.002)), finalDepth: "10" }, { stapM: 0.25 });
    expect(r.stappen).toHaveLength(40);
    expect(notes(r)).toContain("26 conductivity readings are thinned to 3 steps with values.");
  });

  test("two zeros at one position", async () => {
    const r = await run({ rows: [[0, 0, 0, 0], [0, 0, 0, 0], [0.02, 0.02, 0.5, 0]] });
    expect(notes(r)).toContain("2 conductivity readings are exactly 0, at 0 m: left out");
  });

  test("zeros at both ends have their steps", async () => {
    const r = await run({ rows: line(0, 3, (m) => (m < 1 || m > 2 ? 0 : 0.5)), finalDepth: "3" }, { stapM: 1 });
    expect(r.geleidbaarheid).toMatchObject({ gemetenVanM: 0, gemetenTotM: 3 });
    expect(r.stappen.reduce((n, s) => n + (s.nulwaarden ?? 0), 0)).toBe(r.geleidbaarheid?.nulwaarden as number);
  });

  test("thinned: said with both counts", async () => {
    const r = await run(FLAT, { stapM: 0.5 });
    expect(notes(r)).toContain("51 conductivity readings are thinned to 2 steps.");
  });

  test("the order", async () => {
    const r = await run(
      { rows: [[1, null, 3, 0], [1.02, null, null, 0], [1.04, null, 0, 0]], measured: ["penetrationLength", "electricalConductivity", "inclinationResultant"], regime: "IMBRO/A", method: "onbekend", deregistered: true, finalDepth: "9" },
      { stapM: 10 },
    );
    const starts = ["This record was withdrawn", "BRO delivered no depth", "The rows end", "This CPT did not measure conusweerstand", "1 conductivity reading is 2 S/m", "1 conductivity reading is exactly 0", "1 conductivity reading is missing", SOIL.slice(0, 20), "pagina is", "hoogteMNAP", "IMBRO/A"];
    expect(r.opmerkingen.map((n) => starts.findIndex((s) => n.startsWith(s)))).toEqual(starts.map((_, i) => i));
  });
});

/** Rows by depth: [m, cone resistance, friction, friction ratio, conductivity]. */
type Row = [number, (number | null)?, (number | null)?, (number | null)?, (number | null)?];
const cone = (...rows: Row[]) => rows.map(([d, qc = null, fs = null, rf = null, ec = null]) => [d, d, ec, 0, qc, fs, rf]);
const CONE = ["penetrationLength", "depth", "coneResistance", "localFriction", "frictionRatio", "inclinationResultant"];
const WITH_EC = [...CONE, "electricalConductivity"];
/** Every 2 cm from `from` to `to` m, with cone resistance 1, friction 0.01 and ratio 1. */
const even = (from: number, to: number, more: (m: number) => Row | undefined = () => undefined) => cone(...line(from, to).map(([m]) => more(m as number) ?? ([m as number, 1, 0.01, 1, 0.5] as Row)));
const plain = (f: Fake, input: Partial<CptInput> = {}) => run({ measured: CONE, finalDepth: "1", ...f }, input);
const STEP_KEYS = ["vanM", "totM", "vanMNAP", "totMNAP", "conusGem", "conusMin", "conusMax", "wrijvingGem", "wrijvingsgetalGem", "wrijvingsgetalMin", "wrijvingsgetalMax"];

describe("sondeerwaarden", () => {
  test("rows are sorted; missing is not 0, and 0 and a negative value count", async () => {
    const r = await plain({ rows: cone([1.04, 3, 0, 1.25], [1, null, -0.01, null], [1.02, 0, null, 2]) }, { stapM: 1 });
    expect(r.sondeerwaarden).toMatchObject({ gemetenVanM: 1, gemetenTotM: 1.04, stapM: 1 });
    expect(r.sondeerwaarden?.grootheden).toEqual([
      { grootheid: "conusweerstand", eenheid: "MPa", metingen: 2, zonderWaarde: 1, gem: 1.5, laagste: 0, laagsteOpM: 1.02, hoogste: 3, hoogsteOpM: 1.04 },
      { grootheid: "plaatselijke wrijving", eenheid: "MPa", metingen: 2, zonderWaarde: 1, gem: -0.005, laagste: -0.01, laagsteOpM: 1, hoogste: 0, hoogsteOpM: 1.04 },
      { grootheid: "wrijvingsgetal", eenheid: "%", metingen: 2, zonderWaarde: 1, gem: 1.6, laagste: 1.25, laagsteOpM: 1.04, hoogste: 2, hoogsteOpM: 1.02 },
    ]);
    expect(r.sondeerwaarden?.stappen).toEqual([
      { vanM: 1, totM: 2, vanMNAP: 1, totMNAP: 0, conusGem: 1.5, conusMin: 0, conusMax: 3, wrijvingGem: -0.005, wrijvingsgetalGem: 1.6, wrijvingsgetalMin: 1.3, wrijvingsgetalMax: 2 },
    ]);
    expect(r.opmerkingen).toContain("conusweerstand: 1 reading is 0 or lower, at 1.02 m. It counts as delivered; the friction ratio beside it says little.");
    expect(r.opmerkingen).toContain("plaatselijke wrijving: 2 readings are 0 or lower, between 1 and 1.04 m. They count as delivered; a friction ratio beside them says little.");
  });

  test("the first position with the lowest and highest, as delivered", async () => {
    const r = await plain({ rows: cone([1.02, 2.5], [1, 0.1234], [1.04, 0.1234], [1.06, 2.5]) });
    expect(r.sondeerwaarden?.grootheden[0]).toMatchObject({ laagste: 0.1234, laagsteOpM: 1, hoogste: 2.5, hoogsteOpM: 1.02 });
  });

  test("the order of the keys", async () => {
    const r = await run({ rows: even(0, 1), measured: WITH_EC });
    expect(Object.keys(r.sondeerwaarden as object)).toEqual(["langs", "gemetenVanM", "gemetenTotM", "stapM", "grootheden", "stappen"]);
    expect(Object.keys(r.sondeerwaarden?.grootheden[0] as object)).toEqual(["grootheid", "eenheid", "metingen", "zonderWaarde", "gem", "laagste", "laagsteOpM", "hoogste", "hoogsteOpM"]);
    for (const step of r.sondeerwaarden?.stappen ?? []) expect(Object.keys(step)).toEqual(STEP_KEYS);
    const keys = Object.keys(r);
    expect(keys.indexOf("sondeerwaarden")).toBe(keys.indexOf("geleidbaarheid") - 1);
    expect(keys.indexOf("pagina")).toBe(keys.indexOf("link") - 1);
    expect(keys.indexOf("ookGemeten")).toBeLessThan(keys.indexOf("sondeerwaarden"));
  });

  test("a quantity that was not measured has no row, null in the steps and one note", async () => {
    const r = await plain({ rows: even(0, 1), measured: ["penetrationLength", "depth", "coneResistance"] }, { stapM: 0.5 });
    expect(r.sondeerwaarden?.grootheden.map((g) => g.grootheid)).toEqual(["conusweerstand"]);
    expect(r.sondeerwaarden?.stappen[0]).toMatchObject({ conusGem: 1, wrijvingGem: null, wrijvingsgetalGem: null, wrijvingsgetalMin: null, wrijvingsgetalMax: null });
    expect(r.opmerkingen).toContain("This CPT did not measure plaatselijke wrijving and wrijvingsgetal.");
    expect(r.opmerkingen).toContain(NUMBERS);
    expect(notes(r)).not.toContain(RATIO);
    expect(notes(r)).toContain("Min and Max of the cone resistance keep a thin layer visible.");
  });

  test("a quantity measured without any value has a row with no readings", async () => {
    const r = await plain({ rows: cone([1, 2]) });
    expect(r.sondeerwaarden?.grootheden[2]).toEqual({ grootheid: "wrijvingsgetal", eenheid: "%", metingen: 0, zonderWaarde: 1, gem: null, laagste: null, laagsteOpM: null, hoogste: null, hoogsteOpM: null });
    expect(r.ookGemeten).not.toContain("wrijvingsgetal");
  });

  test.each<[string, Fake, string]>([
    ["none of the three measured", { rows: cone([1, 2, 0.1, 5]), measured: ["penetrationLength", "depth"] }, "This CPT did not measure conusweerstand, plaatselijke wrijving and wrijvingsgetal, so sondeerwaarden is null."],
    ["no value anywhere", { rows: cone([1]) }, "BRO lists cone resistance or friction for this CPT, but it holds no reading of them, so sondeerwaarden is null."],
  ])("%s: null with a note", async (_name, f, said) => {
    const r = await plain(f);
    expect(r.sondeerwaarden).toBeNull();
    expect(r.opmerkingen).toContain(said);
    expect(notes(r)).not.toContain(NUMBERS);
    expect(r.opmerkingen).toContain(PAGE);
  });

  test("null keeps the measured ones in ookGemeten", async () => {
    const r = await plain({ rows: cone([1]) });
    expect(r.ookGemeten).toEqual(expect.arrayContaining(["conusweerstand", "plaatselijke wrijving", "wrijvingsgetal"]));
  });

  test("missing between the first and last value is named per quantity", async () => {
    const r = await plain({ rows: cone([1, 1, 0.1, 1], [1.02, 1, 0.1, null], [1.04, 1, 0.1, 1], [1.06, 1, 0.1, null], [1.08, 1, 0.1, 1], [1.1, 1, 0.1, null]) });
    expect(r.opmerkingen).toContain("wrijvingsgetal: 2 readings are missing between 1.02 and 1.06 m, not counting the start and end of the test. A mean there is of the readings that remain; null means there are none. Missing is not 0.");
    expect(notes(r)).not.toContain("conusweerstand:");
  });

  test("friction missing at the start and the end is not named", async () => {
    const r = await plain({ rows: cone([1, 1], [1.02, 1, 0.1, 1], [1.04, 1]) });
    expect(notes(r)).not.toContain("are missing");
    expect(notes(r)).not.toContain("is missing");
    expect(r.sondeerwaarden?.grootheden[1]).toMatchObject({ metingen: 1, zonderWaarde: 2 });
  });

  test("a predrilled start counts from the bottom of the hole: by track length", async () => {
    const rows = [[1.3, 0, null, 0, 1], [1.32, 0.02, null, 0, 2]];
    const r = await plain({ rows, predrilled: "1.30", finalDepth: "1.32" }, { stapM: 0.5 });
    expect(r.sondeerwaarden).toMatchObject({ langs: "sondeertrajectlengte", gemetenVanM: 1.3, gemetenTotM: 1.32 });
    expect(notes(r)).toContain("predrilled hole");
    expect(r.geleidbaarheid).toBeNull();
  });

  test.each<[string, string[], (number | null)[][], boolean]>([
    ["with inclination", ["penetrationLength", "coneResistance", "inclinationResultant"], [[1, null, null, 0, 1]], true],
    ["without inclination", ["penetrationLength", "coneResistance"], [[1, null, null, null, 1]], false],
  ])("track length %s", async (_name, measured, rows, nap) => {
    const r = await plain({ rows, measured });
    expect(r.sondeerwaarden?.langs).toBe("sondeertrajectlengte");
    expect("vanMNAP" in (r.sondeerwaarden?.stappen[0] as object)).toBe(nap);
    expect(notes(r)).toContain("BRO delivered no depth");
  });

  test("a range: the summary and the steps are of that part, gemeten of the whole", async () => {
    const r = await plain({ rows: even(0, 4, (m) => (m === 2 ? [m, 9, 0.5, 5] : m === 0 ? [m, 20, 0.5, 5] : undefined)), finalDepth: "4" }, { vanM: 1, totM: 3 });
    expect(r.sondeerwaarden).toMatchObject({ gemetenVanM: 0, gemetenTotM: 4, stapM: 0.05 });
    expect(r.sondeerwaarden?.grootheden[0]).toMatchObject({ metingen: 101, laagste: 1, laagsteOpM: 1, hoogste: 9, hoogsteOpM: 2 });
    expect(r.sondeerwaarden?.stappen[0]).toMatchObject({ vanM: 1, totM: 1.05 });
    expect(r.sondeerwaarden?.stappen.at(-1)).toMatchObject({ vanM: 2.95, totM: 3 });
  });

  test("a range outside what was measured says what was", async () => {
    const r = await plain({ rows: even(1, 2), finalDepth: "2" }, { vanM: 5, totM: 6 });
    expect(r.sondeerwaarden).toMatchObject({ stapM: null, stappen: [], gemetenVanM: 1, gemetenTotM: 2 });
    expect(r.sondeerwaarden?.grootheden.map((g) => [g.metingen, g.gem])).toEqual([[0, null], [0, null], [0, null]]);
    expect(r.opmerkingen[0]).toBe("There is no cone resistance, friction or friction ratio in the range asked. This CPT has them from 1 to 2 m.");
  });

  test("an own step keeps a row for a gap", async () => {
    const r = await plain({ rows: cone([0, 1], [0.5, 2]) }, { stapM: 0.2 });
    expect(r.sondeerwaarden?.stapM).toBe(0.2);
    expect(r.sondeerwaarden?.stappen[1]).toMatchObject({ vanM: 0.2, totM: 0.4, conusGem: null, conusMin: null, conusMax: null });
    expect(r.sondeerwaarden?.stappen).toHaveLength(3);
  });

  test("an own step that is too fine, without conductivity, takes a fixed step and says so", async () => {
    const r = await plain({ rows: even(0, 10), finalDepth: "10" }, { stapM: 0.02 });
    expect(r.sondeerwaarden?.stapM).toBe(0.05);
    expect(r.sondeerwaarden?.stappen).toHaveLength(200);
    expect(r.opmerkingen).toContain("stapM 0.02 gives more than 300 steps for sondeerwaarden, so those are per 0.05 m.");
    expect(notes(r)).toContain("A smaller range with vanM and totM shows more detail.");
    expect(notes(r)).not.toContain("A smaller stapM");
  });

  test("an own step that is too fine, with conductivity, is an error as before", async () => {
    const e = await runTest(flip(cptValues({ cpt: ID, stapM: 0.02 })), { route: serve(object({ rows: even(0, 10), measured: WITH_EC, finalDepth: "10" })) });
    expect(e).toMatchObject({ _tag: "ToolInputError" });
  });

  test("the default step gives at most 60", async () => {
    const r = await plain({ rows: even(0, 30), finalDepth: "30" });
    expect(r.sondeerwaarden).toMatchObject({ stapM: 0.5 });
    expect(r.sondeerwaarden?.stappen).toHaveLength(60);
  });

  test("a thin layer shows in conusMax while conusGem hides it", async () => {
    const r = await plain({ rows: even(0, 2, (m) => (m === 0.5 ? [m, 20, 0.01, 1] : undefined)), finalDepth: "2" }, { stapM: 1 });
    expect(r.sondeerwaarden?.stappen[0]).toMatchObject({ conusGem: 1.38, conusMin: 1, conusMax: 20 });
  });

  test("the sentence on a finer step comes once", async () => {
    const r = await run({ rows: even(0, 4), measured: WITH_EC, finalDepth: "4" });
    expect(notes(r).split("shows more detail")).toHaveLength(2);
    expect(r.opmerkingen).toContain("sondeerwaarden: 201 readings are thinned to 40 steps. Min and Max of the cone resistance and the friction ratio keep a thin layer visible. A smaller range with vanM and totM shows more detail.");
    expect(r.opmerkingen).toContain("201 conductivity readings are thinned to 40 steps. min and max keep a thin layer visible.");
  });

  test("conductivity without a usable reading leaves the other values", async () => {
    const r = await run({ rows: cone([1, 2, 0.1, 5, 0]), measured: WITH_EC });
    expect(r.geleidbaarheid).toBeNull();
    expect(r.reden).toContain("no usable reading");
    expect(r.sondeerwaarden?.grootheden[0]).toMatchObject({ metingen: 1 });
  });

  test.each<[string, (x: string) => string]>([
    ["another separator", (x) => x.replace('tokenSeparator=","', 'tokenSeparator=" "')],
    ["a short row", (x) => x.replace(/<cptcommon:values>[^,]*,/, "<cptcommon:values>")],
    ["no test", (x) => x.replace(/conePenetrationTest/g, "otherTest")],
  ])("without conductivity, %s keeps the facts and says why there are no values", async (_name, change) => {
    const r = await runTest(cptValues({ cpt: ID }), { route: serve(change(object({ measured: CONE }))) });
    expect(r).toMatchObject({ cpt: ID, sondeerwaarden: null, geleidbaarheid: null, stappen: [], einddiepteM: 1 });
    expect(r.reden).toContain("did not measure electrical conductivity");
    expect(r.ookGemeten).toContain("conusweerstand");
    expect(notes(r)).toMatch(/The values of this CPT could not be read: .+\. So sondeerwaarden is null\./);
  });
});

describe("sondeerwaarden: a quantity without a reading", () => {
  const EMPTY = "BRO lists wrijvingsgetal for this CPT, but it holds no reading of it.";

  test("has its row and one note, and is in no other sentence", async () => {
    const r = await plain({ rows: cone([1, 0, 0], [1.02, 1, 0.1]) }, { stapM: 1 });
    expect(r.sondeerwaarden?.grootheden[2]).toMatchObject({ grootheid: "wrijvingsgetal", metingen: 0 });
    expect(r.opmerkingen).toContain(EMPTY);
    expect(r.opmerkingen).toContain("conusweerstand: 1 reading is 0 or lower, at 1 m. It counts as delivered.");
    expect(r.opmerkingen).toContain("sondeerwaarden: 2 readings are thinned to 1 step. Min and Max of the cone resistance keep a thin layer visible. A smaller stapM shows more detail, if needed with a smaller range.");
    expect(r.opmerkingen).not.toContain(RATIO);
    expect(notes(r)).not.toContain("did not measure conus");
  });

  test("two of them are named together", async () => {
    const r = await plain({ rows: cone([1, 1]) });
    expect(r.opmerkingen).toContain("BRO lists plaatselijke wrijving and wrijvingsgetal for this CPT, but it holds no reading of them.");
    expect(r.sondeerwaarden?.grootheden.map((g) => g.metingen)).toEqual([1, 0, 0]);
  });

  test("readings outside the range asked are readings of the CPT", async () => {
    const r = await plain({ rows: cone([1, 1, 0.1], [1.02, 1, 0.1], [1.04, 1, 0.1, 1]) }, { totM: 1.02, stapM: 1 });
    expect(notes(r)).not.toContain("holds no reading");
    expect(r.opmerkingen).toContain(RATIO);
    expect(thinnedOf(r)).toEqual(["sondeerwaarden: 2 readings are thinned to 1 step. Min and Max of the cone resistance keep a thin layer visible. A smaller stapM shows more detail, if needed with a smaller range."]);
  });

  test("thinned friction alone has no sentence on Min and Max", async () => {
    const r = await plain({ rows: cone([1, null, 0.1], [1.02, null, 0.1]) }, { stapM: 1 });
    expect(thinnedOf(r)).toEqual(["sondeerwaarden: 2 readings are thinned to 1 step. A smaller stapM shows more detail, if needed with a smaller range."]);
  });
});

const GAP = (name: string, count: string, where: string) => `${name}: ${count} missing ${where}, not counting the start and end of the test. A mean there is of the readings that remain; null means there are none. Missing is not 0.`;
/** The friction ratio is missing at 1.02, 1.04 and 1.08 m; the other two are everywhere. */
const HOLES = cone([1, 1, 0.1, 1], [1.02, 1, 0.1, null], [1.04, 1, 0.1, null], [1.06, 1, 0.1, 1], [1.08, 1, 0.1, null], [1.1, 1, 0.1, 1]);
const edges = (r: { sondeerwaarden: { stappen: { vanM: number; totM: number }[] } | null }) => r.sondeerwaarden?.stappen.map((s) => [s.vanM, s.totM]);
const thinnedOf = (r: { opmerkingen: string[] }) => r.opmerkingen.filter((n) => n.includes("are thinned to"));

describe("sondeerwaarden: what is missing", () => {
  test("a part without any reading says so without claiming other readings", async () => {
    const r = await plain({ rows: HOLES }, { vanM: 1.02, totM: 1.04 });
    expect(r.sondeerwaarden?.grootheden[2]).toMatchObject({ metingen: 0, gem: null });
    expect(r.opmerkingen).toContain(GAP("wrijvingsgetal", "2 readings are", "between 1.02 and 1.04 m"));
  });

  test("one missing reading is said in the singular", async () => {
    const r = await plain({ rows: HOLES }, { vanM: 1.08 });
    expect(r.opmerkingen).toContain(GAP("wrijvingsgetal", "1 reading is", "at 1.08 m"));
  });

  test("a gap that closes after the range asked is still a gap", async () => {
    const r = await plain({ rows: HOLES }, { totM: 1.02 });
    expect(r.opmerkingen).toContain(GAP("wrijvingsgetal", "1 reading is", "at 1.02 m"));
  });

  test("gaps outside the range asked are not counted", async () => {
    expect(notes(await plain({ rows: HOLES }, { vanM: 1.1 }))).not.toContain("missing");
    expect(notes(await plain({ rows: HOLES }, { totM: 1 }))).not.toContain("missing");
  });
});

describe("sondeerwaarden: the steps", () => {
  test("the edges count from vanM", async () => {
    const r = await plain({ rows: even(1, 2), finalDepth: "2" }, { vanM: 1.01, stapM: 0.5 });
    expect(edges(r)).toEqual([[1.01, 1.51], [1.51, 2.01]]);
  });

  test("the last step stops at totM", async () => {
    const r = await plain({ rows: even(1, 2), finalDepth: "2" }, { vanM: 1, totM: 1.7, stapM: 0.5 });
    expect(edges(r)).toEqual([[1, 1.5], [1.5, 1.7]]);
  });

  test("a row without any of the three values is not a reading", async () => {
    const r = await plain({ rows: cone([1, 1], [1.02], [1.04, 1]) }, { stapM: 1 });
    expect(thinnedOf(r)).toEqual(["sondeerwaarden: 2 readings are thinned to 1 step. Min and Max of the cone resistance keep a thin layer visible. A smaller stapM shows more detail, if needed with a smaller range."]);
  });

  test("a step without values is not counted as one the readings are thinned to", async () => {
    const r = await plain({ rows: cone([1, 1], [1.02, 1], [2.1, 1]), finalDepth: "2.1" }, { stapM: 0.5 });
    expect(r.sondeerwaarden?.stappen).toHaveLength(3);
    expect(thinnedOf(r)[0]).toStartWith("sondeerwaarden: 3 readings are thinned to 2 steps with values. ");
  });

  test("one reading in every step is not thinned", async () => {
    const r = await plain({ rows: cone([1.1, 1], [1.6, 1], [2.1, 1]), finalDepth: "2.1" }, { stapM: 0.5 });
    expect(r.sondeerwaarden?.stappen).toHaveLength(3);
    expect(thinnedOf(r)).toEqual([]);
  });
});

describe("sondeerwaarden: notes on the values", () => {
  test("a friction ratio of 0 has no note of its own", async () => {
    const r = await plain({ rows: cone([1, 1, 0.1, 0], [1.02, 1, 0.1, 0]) });
    expect(notes(r)).not.toContain("0 or lower");
  });

  test("the friction ratio is not mentioned when it was not measured", async () => {
    const r = await plain({ rows: cone([1, 1, 0]), measured: ["penetrationLength", "depth", "coneResistance", "localFriction"] });
    expect(r.opmerkingen).toContain("plaatselijke wrijving: 1 reading is 0 or lower, at 1 m. It counts as delivered.");
  });

  test("a friction ratio in the rows of a CPT that did not measure it is not mentioned", async () => {
    const r = await plain({ rows: cone([1, 1, 0, 0.5]), measured: ["penetrationLength", "depth", "coneResistance", "localFriction"] });
    expect(r.opmerkingen).toContain("plaatselijke wrijving: 1 reading is 0 or lower, at 1 m. It counts as delivered.");
    expect(r.sondeerwaarden?.grootheden.map((g) => g.grootheid)).not.toContain("wrijvingsgetal");
  });

  test("without a friction ratio beside a reading of 0 or lower, the ratio is not mentioned", async () => {
    const r = await plain({ rows: cone([1, 1, 0], [1.02, 1, -0.01], [1.04, 1, 0.1, 10]) });
    expect(r.opmerkingen).toContain("plaatselijke wrijving: 2 readings are 0 or lower, between 1 and 1.02 m. They count as delivered.");
  });

  test("a friction ratio beside only some of the readings of 0 or lower", async () => {
    const r = await plain({ rows: cone([1, 0, 0], [1.02, 0, -0.01, 1]) });
    expect(r.opmerkingen).toContain("conusweerstand: 2 readings are 0 or lower, between 1 and 1.02 m. They count as delivered; a friction ratio beside them says little.");
    expect(r.opmerkingen).toContain("plaatselijke wrijving: 2 readings are 0 or lower, between 1 and 1.02 m. They count as delivered; a friction ratio beside them says little.");
  });

  test("only a ratio beside a reading of the range asked counts", async () => {
    const r = await plain({ rows: cone([1, 1, 0], [1.02, 1, 0, 1]) }, { totM: 1 });
    expect(r.opmerkingen).toContain("plaatselijke wrijving: 1 reading is 0 or lower, at 1 m. It counts as delivered.");
  });

  test("the note on what the numbers cannot tell stands once, after the range notes and before the positions", async () => {
    const r = await run({ rows: even(1, 2), measured: WITH_EC, finalDepth: "9" }, { vanM: 5, totM: 6 });
    const starts = ["There is no cone resistance", "There is no conductivity reading", "These are measurements.", "The rows end"];
    expect(r.opmerkingen.slice(0, 4).map((n, i) => n.startsWith(starts[i] as string))).toEqual([true, true, true, true]);
    expect(r.opmerkingen[2]).toBe(NUMBERS);
    expect(r.opmerkingen.filter((n) => n === NUMBERS)).toHaveLength(1);
  });

  test.each<[string, Partial<CptInput>]>([
    ["between two readings", { vanM: 1.5, totM: 2.5 }],
    ["up to the first reading and a gap", { vanM: 0, totM: 0.999 }],
  ])("a range without a reading: %s", async (name, asked) => {
    const r = await plain({ rows: cone([1, 1, 0.1, 1], [3, 1, 0.1, 1]), finalDepth: "3" }, asked);
    const where = name === "between two readings" ? "This CPT has them between 1 and 3 m, but not in this range." : "This CPT has them from 1 to 3 m.";
    expect(r.opmerkingen[0]).toBe(`There is no cone resistance, friction or friction ratio in the range asked. ${where}`);
  });

  test("between two readings, with conductivity readings in the range", async () => {
    const rows = cone([1, 1, null, null, 0.5], [2, null, null, null, 0.5], [3, 1, null, null, 0.5]);
    const r = await plain({ rows, measured: ["penetrationLength", "depth", "coneResistance", "electricalConductivity"], finalDepth: "3" }, { vanM: 1.5, totM: 2.5 });
    expect(r.geleidbaarheid?.metingen).toBe(1);
    expect(r.opmerkingen[0]).toBe("There is no cone resistance in the range asked. This CPT has it between 1 and 3 m, but not in this range.");
  });

  test.each<[string, Partial<CptInput>]>([
    ["ending at the first reading's gap", { vanM: 0, totM: 1.5 }],
    ["starting in the gap before the last", { vanM: 1.5 }],
  ])("a range that only partly holds readings has no note on the range: %s", async (_name, asked) => {
    const r = await plain({ rows: cone([1, 1, 0.1, 1], [3, 1, 0.1, 1]), finalDepth: "3" }, asked);
    expect(notes(r)).not.toContain("in the range asked");
  });

  test.each<[string, string[], Row, string]>([
    ["one quantity at one position", ["coneResistance"], [1, 1], "There is no cone resistance in the range asked. This CPT has it at 1 m."],
    ["two quantities", ["coneResistance", "frictionRatio"], [1, 1, null, 1], "There is no cone resistance or friction ratio in the range asked. This CPT has them at 1 m."],
    ["three quantities", ["coneResistance", "localFriction", "frictionRatio"], [1, 1, 0.1, 1], "There is no cone resistance, friction or friction ratio in the range asked. This CPT has them at 1 m."],
    ["a quantity without any value is not said to be there", ["coneResistance", "localFriction"], [1, 1], "There is no cone resistance in the range asked. This CPT has it at 1 m."],
  ])("a range outside what was measured: %s", async (_name, quantities, row, said) => {
    const r = await plain({ rows: cone(row), measured: ["penetrationLength", "depth", ...quantities] }, { vanM: 5 });
    expect(r.opmerkingen[0]).toBe(said);
  });
});
