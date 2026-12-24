/** Notes of dso_rules, dso_zoning and dso_text on what is missing, doubled or not in force. */
import { describe, expect, test } from "bun:test";
import { TestClock } from "effect/testing";
import { NO_ARTICLES } from "../../../src/sources/dso/client.ts";
import { fixture } from "./fixtures.ts";
import { ADDRESS, call, documentList, documents, fails, INSIDE, notes, OUTSIDE, planList, plans, R_HOST, regelingen, requests, session, UTRECHT_PLAN, type Obj, type Request } from "./helpers.ts";

const STAD = "NL.IMRO.0344.BPSTADSKANTOVTERM-0601";
const PDF = "NL.IMRO.03440000VIGBPH11-";
const planOf = (r: Request) => decodeURIComponent(r.path.split("/")[2] ?? "");
const isObjects = (r: Request) => r.path.endsWith("/planobjecten/_zoek");
const down = () => new Response("boom", { status: 500 });
const stad = () => plans().find((p) => p.id === STAD) as Obj;

describe("dso_rules", () => {
  const annotations = (reply: unknown) => (r: Request) => (r.path.endsWith("/regeltekstannotaties/_zoek") ? reply : undefined);

  test("in a pons: old plans can still count, and where to look", async () => {
    const out = await call("dso_rules", { locatie: INSIDE }, { p: annotations(fixture("annotations-utrecht-pons")) });
    expect(notes(out)).toContain("This point is in a pons: the omgevingsplan has replaced old plans here, but some, such as TAM plans, still count: see dso_documents and dso_zoning.");
  });

  test("a pons that could not be told", async () => {
    const out = await call("dso_rules", { locatie: OUTSIDE }, { p: annotations({ _links: {}, geselecteerdeLocatieRefs: [] }) });
    expect(out.pons).toBe("onbekend");
    expect(notes(out)).toContain("It could not be told whether this point is in a pons: old plans (bestemmingsplannen) can apply here as well, see dso_documents and dso_zoning.");
  });

  test("a second document of the same kind is named", async () => {
    const list = regelingen(documents());
    const plan = list.find((d) => d.identificatie === UTRECHT_PLAN) as Obj;
    const second = { ...plan, identificatie: "/akn/nl/act/gm0344/2025/tweede", citeerTitel: "Tweede omgevingsplan" };
    const out = await call("dso_rules", { locatie: OUTSIDE }, { p: (r) => (r.path === "/regelingen/_zoek" ? documentList([...list, second]) : undefined) });
    expect(notes(out)).toContain("There is more than one Omgevingsplan at this point; also here: /akn/nl/act/gm0344/2025/tweede (Tweede omgevingsplan). Give document an id to read another.");
    const one = await call("dso_rules", { locatie: OUTSIDE, document: UTRECHT_PLAN });
    expect(notes(one)).not.toContain("more than one");
  });

  test("an id with spaces around it", async () => {
    const out = await call("dso_rules", { locatie: OUTSIDE, document: `  ${UTRECHT_PLAN} ` });
    expect(out.document.id).toBe(UTRECHT_PLAN);
  });

  test("the reply of a document without articles is told by one shared text", async () => {
    const reply = Response.json({ detail: `Deze regeling ${NO_ARTICLES}-objecten.` }, { status: 400 });
    const e = await fails("dso_rules", { locatie: OUTSIDE }, { p: annotations(reply) });
    expect(e.message).toContain("has no articles");
  });
});

describe("dso_zoning", () => {
  test("the plan id: trimmed, and only an IMRO id", async () => {
    for (const plan of ["..", "../x", "/akn/nl/act/x", "NL.IMRO.../x"]) await fails("dso_zoning", { locatie: OUTSIDE, plan });
    expect(requests(R_HOST)).toEqual([]);
    const out = await call("dso_zoning", { locatie: OUTSIDE, plan: ` ${STAD} ` });
    expect(out.plannen.map((p: Obj) => p.id)).toEqual([STAD]);
    expect((await call("dso_zoning", { locatie: OUTSIDE, plan: "" })).plannen.length).toBeGreaterThan(1);
  });

  test("a PDF plan is not asked for objects, and unknown is not no", async () => {
    const out = await call("dso_zoning", { locatie: ADDRESS });
    const plan = out.plannen.find((p: Obj) => p.id === PDF);
    expect(plan).not.toHaveProperty("bestemming");
    expect(plan).not.toHaveProperty("bouwvlak");
    expect(plan.opmerking.join(" ")).toContain("only a PDF");
    expect(requests(R_HOST).filter((r) => r.includes(encodeURIComponent(PDF)))).toEqual([]);
  });

  test("a plan without objects leaves bestemming and bouwvlak out", async () => {
    const out = await call("dso_zoning", { locatie: OUTSIDE }, { r: (q) => (isObjects(q) && planOf(q) === STAD ? { _embedded: {} } : undefined) });
    const plan = out.plannen.find((p: Obj) => p.id === STAD);
    expect(plan).not.toHaveProperty("bestemming");
    expect(plan).not.toHaveProperty("bouwvlak");
  });

  const HEIGHTS = "The plans give different heights here: report the value per plan.";
  const height = (waarde: string) => ({ _embedded: { bestemmingsvlakken: [], maatvoeringen: [{ id: "m", naam: "maatvoering", omvang: [{ naam: "maximum bouwhoogte (m)", waarde }] }] } });
  const two = [0, 1].map((i) => ({ ...stad(), id: `NL.IMRO.0344.H${i}` }));
  const withHeights = (a: string, b: string) => (q: Request) => (q.path === "/plannen/_zoek" ? planList(two as never) : isObjects(q) ? height(planOf(q).endsWith("H0") ? a : b) : undefined);

  test("plans with different heights", async () => {
    const out = await call("dso_zoning", { locatie: OUTSIDE }, { r: withHeights("10", "12") });
    expect(out.plannen[0].maten).toEqual([{ naam: "maximum bouwhoogte (m)", waarde: "10" }]);
    expect(notes(out)).toContain(HEIGHTS);
  });

  test("plans with the same height", async () => {
    expect(notes(await call("dso_zoning", { locatie: OUTSIDE }, { r: withHeights("10", "10") }))).not.toContain(HEIGHTS);
  });

  test("only the PDF plan answers: the tool still fails", async () => {
    const r = (q: Request) => (isObjects(q) ? down() : undefined);
    const e = await fails("dso_zoning", { locatie: OUTSIDE }, { r });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 500 });
  });
});

describe("dso_text of an old plan", () => {
  const read = (over: Obj) => call("dso_text", { document: STAD }, { r: (q) => (q.path === `/plannen/${STAD}` ? { ...stad(), ...over } : undefined) });

  test("in development: not in force", async () => {
    const out = await read({ regelStatus: "in ontwikkeling" });
    expect(notes(out)).toContain("This plan is not in force: it is a plan in development, and what it says does not apply yet.");
    expect(notes(out)).not.toContain("pons");
  });

  test("policy binds no citizen", async () => {
    const out = await read({ regelBinding: "indirect bindend" });
    expect(out.document.regel_binding).toBe("indirect bindend");
    expect(notes(out)).toContain("This plan is policy (indirect bindend): it binds no citizen.");
    expect(notes(out)).not.toContain("pons");
  });

  test("in force: a pons can have replaced it", async () => {
    expect(notes(await read({}))).toContain("A pons can have replaced this plan at a place: dso_zoning says whether it still counts there.");
  });

  test("a TAM plan is never replaced", async () => {
    expect(notes(await read({ isTamPlan: true }))).not.toContain("pons");
  });
});

describe("a plan text that is not whole", () => {
  const cut = { _embedded: { teksten: [{ id: "a", titel: "Artikel 1 Begrippen", inhoud: "<p>x</p>", volgnummer: 1, kruimelpad: [{ titel: "Regels" }] }] }, _links: { prev: { href: "x" } } };
  const MINUTES = 60_000;
  const reads = () => requests(R_HOST).filter((r) => r.includes("/teksten")).length;

  test.each([
    ["cut: read again soon", cut, 2],
    ["whole: kept", { ...cut, _links: {} }, 1],
  ])("%s", async (_label, reply, asked) => {
    const s = session({ r: (q) => (q.path.endsWith("/teksten") ? reply : undefined) });
    await s.call("dso_text", { document: STAD });
    await s.run(TestClock.adjust(5 * MINUTES));
    await s.call("dso_text", { document: STAD });
    expect(reads()).toBe(1);
    await s.run(TestClock.adjust(60 * MINUTES));
    await s.call("dso_text", { document: STAD });
    expect(reads()).toBe(asked);
    await s.dispose();
  });
});
