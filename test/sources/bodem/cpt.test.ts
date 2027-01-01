/** bodem_cpt: conductivity over depth of one CPT. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { COLUMNS } from "../../../src/sources/bodem/cpt-values.ts";
import { cptConductivity, type CptInput } from "../../../src/sources/bodem/cpt.ts";
import { runTest, world, type Route } from "../../support/effect.ts";
import { fixture, xml } from "./helpers.ts";

const ID = "CPT000000000001";
const MISSING = "-999999";

interface Fake {
  /** [track length, depth, conductivity, inclination] */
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
    .map(([l, d = null, ec = null, incl = null]) => {
      const t = Array<string>(25).fill(MISSING);
      for (const [column, v] of [[0, l], [1, d], [10, ec], [15, incl]] as const) if (v !== null && v !== undefined) t[column] = String(v);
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
const run = (f: Fake, input: Partial<CptInput> = {}) => runTest(cptConductivity({ cpt: ID, ...input }), { route: serve(object(f)) });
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

describe("a real CPT", () => {
  const real = (file: string, id: string, input: Partial<CptInput> = {}) => runTest(cptConductivity({ cpt: id, ...input }), { route: serve(fixture(file)) });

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
    expect(r.ookGemeten).toContain("conusweerstand");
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
    expect(r.reden).toContain("did not measure");
    expect(notes(r)).toContain("365");
    expect(notes(r)).not.toContain(SOIL);
    expect(notes(r)).toContain("bodem_nearby soort=sondering geleidbaarheid=true");
  });

  test("a depth that starts at the predrilled hole: by track length", async () => {
    const r = await real("object-cpt-predrilled.xml", "CPT000000224863");
    expect(r.geleidbaarheid).toMatchObject({ langs: "sondeertrajectlengte", gemetenVanM: 1.3 });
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
    const e = await runTest(flip(cptConductivity({ cpt: ID, ...input })));
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect((e as { hint?: string }).hint).toBeString();
    expect(world().calls).toHaveLength(0);
  });

  test("an unknown id is an input error", async () => {
    const e = await runTest(flip(cptConductivity({ cpt: ID })), { route: serve(fixture("object-unknown.xml")) });
    expect(e).toMatchObject({ _tag: "ToolInputError" });
    expect((e as { hint?: string }).hint).toContain("bodem_nearby");
  });

  test.each<[string, (x: string) => string]>([
    ["other parameters", (x) => x.replace("<cptcommon:poreRatio>nee</cptcommon:poreRatio>", "")],
    ["another separator", (x) => x.replace('tokenSeparator=","', 'tokenSeparator=" "')],
    ["a short row", (x) => x.replace(/<cptcommon:values>[^,]*,/, "<cptcommon:values>")],
    ["no test", (x) => x.replace(/conePenetrationTest/g, "otherTest")],
  ])("%s is an upstream error, never a guess", async (_name, change) => {
    const e = await runTest(flip(cptConductivity({ cpt: ID })), { route: serve(change(object())) });
    expect(e).toMatchObject({ _tag: "UpstreamError" });
    expect((e as { message: string }).message).toContain("shape");
  });

  test("an own step with more than 300 steps names the smallest that fits", async () => {
    const e = await runTest(flip(cptConductivity({ cpt: ID, stapM: 0.02 })), { route: serve(object({ rows: line(0, 10), finalDepth: "10" })) });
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
    expect(notes(r)).toContain("from 1 to 2 m");
    expect(notes(r)).toContain(SOIL);
  });

  test("BRO lists conductivity but no value is usable", async () => {
    const r = await run({ rows: [[1, 1, 0, 0], [1.02, 1.02, null, 0]] });
    expect(r.geleidbaarheid).toBeNull();
    expect(r.stappen).toEqual([]);
    expect(r.reden).toContain("no usable reading");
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
    expect(r.opmerkingen).toEqual([`${SOIL} Clay conducts too. So this alone does not show whether the water is fresh or salt.`]);
  });

  test.each<[string, Fake, string, string]>([
    ["track length with tilt", { rows: [[0, null, 0.5, 20], [10, null, 0.5, 20]], measured: ["penetrationLength", "electricalConductivity"], finalDepth: "10" }, "the real level is up to 0.60 m higher", "inclination is not recorded"],
    ["track length without inclination", { rows: [[1, null, 0.5]], measured: ["penetrationLength", "electricalConductivity"] }, "inclination is not recorded", "higher"],
    ["values of 2 S/m and more", { rows: [[1, 1, 2, 0], [1.02, 1.02, 4.35, 0]] }, "2 readings are 2 S/m or more, from 1 to 1.02 m.", "BRO accepts"],
    ["values of 9 S/m and more beside missing ones", { rows: [[1, 1, 9.5, 0], [1.02, 1.02, null, 0], [1.04, 1.04, 9, 0]] }, "BRO accepts 0 to 10 only", "below 0.1"],
    ["zeros", { rows: [[1, 1, 0, 0], [1.02, 1.02, 0.5, 0], [1.04, 1.04, 0, 0]] }, "2 readings are exactly 0, between 1 and 1.04 m: left out", "missing"],
    ["missing readings", { rows: [[1, 1, 0.5, 0], [1.02, 1.02, null, 0], [1.04, 1.04, 0.5, 0]] }, "1 reading is missing (rejected, not recorded or outside 0 to 10), the end of the test not counted.", "in the last"],
    ["the missing end of the test is no rejected reading", { rows: [[1, 1, 0.5, 0], [1.1, 1.1, null, 0], [1.2, 1.2, null, 0]] }, "no conductivity in the last 0.20 m", "missing"],
    ["nothing in a long last part", { rows: [[18, 18, 0.5, 0], [30, 30, null, 0]], finalDepth: "30" }, "There is no conductivity below 18 m, although the test went on to 30 m.", "most CPTs"],
    ["nothing in the last part", { rows: [[1, 1, 0.5, 0], [1.5, 1.5, null, 0]], finalDepth: "1.5" }, "no conductivity in the last 0.50 m", "rows end"],
    ["rows end above the end depth", { rows: [[1, 1, 0.5, 0]], finalDepth: "5" }, "The rows end at 1 m, above the end depth of 5 m.", "last"],
    ["rows without a depth", { rows: [[1, 1, 0.5, 0], [1.02, null, 0.5, 0]] }, "1 row has no depth", "track length"],
    ["all below the accuracy", { rows: [[1, 1, 0.05, 0]] }, "All readings are below 0.1 S/m.", "control"],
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
    expect(notes(r)).toContain("1 reading is 2 S/m or more, at 1.02 m.");
    expect(notes(r)).toContain("1 reading is exactly 0, at 1 m: left out of gem, min and max");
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
    expect(notes(r)).toContain("All readings in this range are below 0.1 S/m.");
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
    expect(r.stappen[0]).not.toHaveProperty("nulwaarden");
    expect(r.stappen.reduce((n, s) => n + (s.nulwaarden ?? 0), 0)).toBe(r.geleidbaarheid?.nulwaarden as number);
  });

  test("steps without values are not counted as steps the readings are thinned to", async () => {
    const r = await run({ rows: line(0, 10, (m) => (m > 0.5 ? 0 : 0.002)), finalDepth: "10" }, { stapM: 0.25 });
    expect(r.stappen).toHaveLength(40);
    expect(notes(r)).toContain("26 readings are thinned to 3 steps with values.");
  });

  test("two zeros at one position", async () => {
    const r = await run({ rows: [[0, 0, 0, 0], [0, 0, 0, 0], [0.02, 0.02, 0.5, 0]] });
    expect(notes(r)).toContain("2 readings are exactly 0, at 0 m: left out");
  });

  test("zeros at both ends have their steps", async () => {
    const r = await run({ rows: line(0, 3, (m) => (m < 1 || m > 2 ? 0 : 0.5)), finalDepth: "3" }, { stapM: 1 });
    expect(r.geleidbaarheid).toMatchObject({ gemetenVanM: 0, gemetenTotM: 3 });
    expect(r.stappen.reduce((n, s) => n + (s.nulwaarden ?? 0), 0)).toBe(r.geleidbaarheid?.nulwaarden as number);
  });

  test("thinned: said with both counts", async () => {
    const r = await run(FLAT, { stapM: 0.5 });
    expect(notes(r)).toContain("51 readings are thinned to 2 steps.");
  });

  test("the order", async () => {
    const r = await run(
      { rows: [[1, null, 3, 0], [1.02, null, null, 0], [1.04, null, 0, 0]], measured: ["penetrationLength", "electricalConductivity", "inclinationResultant"], regime: "IMBRO/A", method: "onbekend", deregistered: true, finalDepth: "9" },
      { stapM: 10 },
    );
    const starts = ["This record was withdrawn", "BRO delivered no depth", "1 reading is 2 S/m", "1 reading is exactly 0", "1 reading is missing", "The rows end", SOIL.slice(0, 20), "hoogteMNAP", "IMBRO/A"];
    expect(r.opmerkingen.map((n) => starts.findIndex((s) => n.startsWith(s)))).toEqual(starts.map((_, i) => i));
  });
});
