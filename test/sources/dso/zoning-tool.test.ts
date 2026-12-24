/** dso_zoning: what the old plans in force allow at a place. */
import { describe, expect, test } from "bun:test";
import { fixture } from "./fixtures.ts";
import { ADDRESS, ADDRESS_RD, call, fails, noObjects, notes, ONLY_R, OUTSIDE, P_HOST, planList, plans, ponsAround, R_HOST, REPLACED, requests, type Obj, type Request } from "./helpers.ts";

const STAD = "NL.IMRO.0344.BPSTADSKANTOVTERM-0601";
const PDF = "NL.IMRO.03440000VIGBPH11-";
const PARAPLU = ["NL.IMRO.0344.BPCHWALGREGUTRECHT-VA01", "NL.IMRO.0344.BPALGREGBOUWENGEBR-VA01"];
const planOf = (r: Request) => decodeURIComponent(r.path.split("/")[2] ?? "");
const isObjects = (r: Request) => r.path.endsWith("/planobjecten/_zoek");
const pdf = (r: Request) => (isObjects(r) && planOf(r) === PDF ? noObjects() : undefined);
const byId = (out: Obj, id: string): Obj => out.plannen.find((p: Obj) => p.id === id);
const names = (rows: Obj[]) => rows.map((r) => `${r.naam}: ${r.op}`).sort();
const down = () => new Response("boom", { status: 500 });

describe("dso_zoning", () => {
  test("an address: what each plan allows, with where it lies on the parcel", async () => {
    const out = await call("dso_zoning", { locatie: ADDRESS }, { r: pdf });
    expect(out.plaats.perceel).toBe("HTG00-G-8576 (6771 m2)");
    expect(out.kaart).toContain("locatie-x=149173.642");
    // paraplu plans last
    expect(out.plannen.map((p: Obj) => p.id).slice(-2)).toEqual(PARAPLU);
    const plan = byId(out, STAD);
    expect(plan).toMatchObject({ naam: "Stadskantoor en OV-terminal", soort: "bestemmingsplan", status: "onherroepelijk", datum: "2011-03-15", bouwvlak: "adres" });
    expect(names(plan.bestemming)).toEqual(["Maatschappelijk: adres", "Waarde - Archeologie - 1: deel van perceel", "Waarde - Archeologie - 2: adres", "Water: deel van perceel"]);
    expect(plan.maten).toEqual([{ naam: "maximum bebouwingspercentage terrein (%)", waarde: "10", op: "deel van perceel" }]);
    expect(plan.opmerking.join(" ")).toContain("No bouwhoogte in this plan at the address point does not mean there is no limit");
    expect(plan.opmerking.join(" ")).toContain("18, 11");
    expect(notes(out)).toContain("can take precedence");
    expect(notes(out)).toContain("apply here next to the omgevingsplan");
    expect(notes(out)).toContain("No legal advice");
  });

  test("only a PDF says nothing about bestemming or height", async () => {
    const out = await call("dso_zoning", { locatie: ADDRESS }, { r: pdf });
    const plan = byId(out, PDF);
    expect(plan).not.toHaveProperty("bestemming");
    expect(plan).not.toHaveProperty("bouwvlak");
    expect(plan.opmerking.join(" ")).toContain("only a PDF");
    expect(plan.opmerking.join(" ")).not.toContain("bouwhoogte in this plan");
    expect(plan.link).toStartWith("http");
    // nothing to place on the parcel
    expect(requests(R_HOST).filter((r) => r.includes(encodeURIComponent(PDF)))).toEqual([]);
  });

  test("no objects from a plan that is not a PDF is not no bestemming", async () => {
    const r = (q: Request) => (isObjects(q) && planOf(q) === STAD ? noObjects() : undefined);
    const out = await call("dso_zoning", { locatie: OUTSIDE }, { r });
    expect(byId(out, STAD).opmerking.join(" ")).toContain("not the same as no bestemming");
  });

  test("a coordinate is asked once per plan and has no op", async () => {
    const out = await call("dso_zoning", { locatie: OUTSIDE });
    expect(requests(R_HOST)).toHaveLength(5);
    expect(byId(out, STAD).bouwvlak).toBe(true);
    expect(byId(out, STAD).bestemming[0].op).toBeUndefined();
  });

  test("one of the two contains calls fails: the objects stay, without where they lie", async () => {
    const r = (q: Request) => (isObjects(q) && planOf(q) === STAD && q.body?._geo.contains?.type === "MultiPoint" ? down() : undefined);
    const out = await call("dso_zoning", { locatie: ADDRESS }, { r });
    const plan = byId(out, STAD);
    expect(plan.bestemming.map((b: Obj) => b.op)).toEqual([undefined, undefined, undefined, undefined]);
    expect(plan.opmerking.join(" ")).toContain("Where on the parcel these lie was not checked");
    expect(byId(out, PARAPLU[0] as string).bestemming[0].op).toBeDefined();
  });

  test("one plan fails: the others answer and it is named", async () => {
    const r = (q: Request) => (isObjects(q) && planOf(q) === STAD ? down() : undefined);
    const out = await call("dso_zoning", { locatie: OUTSIDE }, { r });
    expect(out.plannen).toHaveLength(4);
    expect(byId(out, STAD)).toBeUndefined();
    expect(notes(out)).toMatch(new RegExp(`Not checked: plan ${STAD} \\(Stadskantoor en OV-terminal\\).*HTTP 500`));
  });

  test("every plan fails: the tool fails", async () => {
    const e = await fails("dso_zoning", { locatie: OUTSIDE }, { r: (q) => (isObjects(q) ? down() : undefined) });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 500 });
  });

  test("more than 15 plans: paraplu plans are cut first, and the rest is named", async () => {
    const base = plans()[0] as Obj;
    const many = Array.from({ length: 17 }, (_, i) => ({ ...base, id: `NL.IMRO.0344.P${i}`, isTamPlan: false, isParapluplan: i < 2 }));
    const out = await call("dso_zoning", { locatie: ADDRESS }, { r: (q) => (q.path === "/plannen/_zoek" ? planList(many) : undefined) });
    expect(out.plannen).toHaveLength(15);
    expect(notes(out)).toContain("Only 15 of 17 plans were read. Not read: NL.IMRO.0344.P0, NL.IMRO.0344.P1.");
    // 1 search and 3 per plan, none refused by the queue
    expect(requests(R_HOST)).toHaveLength(46);
    expect(notes(out)).not.toContain("Not checked: plan");
  });

  test("pons at the address: replaced plans apart and not read", async () => {
    const p = (q: Request) => {
      if (q.path === "/regelingen/_zoek") return ponsAround(ADDRESS_RD);
      return q.path.endsWith("/regeltekstannotaties/_zoek") ? fixture("annotations-utrecht-pons") : undefined;
    };
    const out = await call("dso_zoning", { locatie: ADDRESS }, { p });
    expect(out.vervangen_plannen.map((x: Obj) => x.id)).toEqual(REPLACED.filter((id) => id !== "NL.IMRO.0344.BPTAMWARMBEURSGEB-VA01"));
    expect(byId(out, STAD)).toBeUndefined();
    expect(out.plannen).toHaveLength(3);
    expect(notes(out)).toContain("This point is in a pons");

    // asked by name, a replaced plan is read with that said
    const asked = await call("dso_zoning", { locatie: ADDRESS, plan: STAD }, { p });
    expect(asked.plannen.map((x: Obj) => x.id)).toEqual([STAD]);
    expect(notes(asked)).toContain(`${STAD} is replaced here by the omgevingsplan`);
    // the answer to one plan has no vervangen_plannen to point at
    expect(notes(asked)).not.toContain("vervangen_plannen");
    expect(notes(asked)).not.toContain("take precedence");

    const other = await call("dso_zoning", { locatie: ADDRESS, plan: out.plannen[0].id }, { p });
    expect(notes(other)).toContain("This point is in a pons: the omgevingsplan has replaced some old plans here, but not this one.");
    expect(notes(other)).not.toContain("vervangen_plannen");
    expect(notes(other)).toContain("take precedence");
  });

  test("pons only elsewhere on the parcel, and unknown", async () => {
    const elsewhere = (q: Request) => {
      if (q.path === "/regelingen/_zoek") return ponsAround(ADDRESS_RD);
      if (!q.path.endsWith("/regeltekstannotaties/_zoek")) return undefined;
      return fixture(q.body?.geometrie.type === "Point" ? "annotations-utrecht" : "annotations-utrecht-pons");
    };
    const out = await call("dso_zoning", { locatie: ADDRESS }, { p: elsewhere });
    expect(out.plannen).toHaveLength(5);
    expect(notes(out)).toContain("Part of the parcel is in a pons");

    const unknown = (q: Request) => {
      if (q.path === "/regelingen/_zoek") return ponsAround(ADDRESS_RD);
      return q.path.endsWith("/regeltekstannotaties/_zoek") ? { _links: {} } : undefined;
    };
    expect(notes(await call("dso_zoning", { locatie: ADDRESS }, { p: unknown }))).toContain("It could not be told");
  });

  test.each([
    ["without the P key", ONLY_R, {}, "DSO_API_KEY is not set here"],
    ["with the P API down", undefined, { p: down }, "HTTP 500"],
    ["with a refused P key", undefined, { p: () => new Response("{}", { status: 401 }) }, "refused the key in DSO_API_KEY"],
  ])("%s the pons is not checked, and it says so", async (_label, env, fake, why) => {
    const out = await call("dso_zoning", { locatie: ADDRESS }, fake, env);
    expect(out.plannen).toHaveLength(5);
    expect(notes(out)).toContain("Not checked: the pons, so");
    expect(notes(out)).toContain(why);
  });

  test("a plan that is not among those in force here is read, with that said", async () => {
    const r = (q: Request) => (q.path === "/plannen/_zoek" ? planList(plans().slice(1)) : undefined);
    const out = await call("dso_zoning", { locatie: OUTSIDE, plan: "NL.IMRO.0344.BPTAMWARMBEURSGEB-VA01" }, { r });
    expect(out.plannen).toHaveLength(1);
    expect(notes(out)).toContain("is not among the plans in force at this place");
    expect(notes(out)).not.toContain("apply here");
    expect(notes(out)).not.toContain("take precedence");
  });

  const viewer = (q: Request) => (q.path === "/plannen/_zoek" ? fixture("plans-viewer") : q.path.endsWith("/planobjecten/_zoek") ? noObjects() : undefined);

  test("plans in development are named and not read; policy is left out", async () => {
    const out = await call("dso_zoning", { locatie: OUTSIDE }, { r: viewer });
    expect(out.plannen.map((p: Obj) => p.id)).toEqual(["NL.IMRO.0599.BP1091LijnbkCools-va02"]);
    expect(notes(out)).toContain("Plans in development at this place, not in force: NL.IMRO.0599.BP1143LijnbkCools-va02 (Lijnbaankwartier-Coolsingel, herziening 2025), ");
  });

  test("a plan in development is read when asked for, and said to be not in force", async () => {
    const out = await call("dso_zoning", { locatie: OUTSIDE, plan: "NL.IMRO.0599.BP1143LijnbkCools-va02" }, { r: viewer });
    expect(out.plannen.map((p: Obj) => [p.id, p.regel_status])).toEqual([["NL.IMRO.0599.BP1143LijnbkCools-va02", "in ontwikkeling"]]);
    expect(notes(out)).toContain("NL.IMRO.0599.BP1143LijnbkCools-va02 is not in force");
    // what holds for plans that apply would contradict that
    expect(notes(out)).not.toContain("apply here");
    expect(notes(out)).not.toContain("take precedence");
  });

  test.each([
    ["in a pons", "annotations-utrecht-pons"],
    ["with a pons that can not be told", undefined],
  ])("a plan in development %s gets no pons note", async (_label, annotations) => {
    const p = (q: Request) => {
      if (q.path === "/regelingen/_zoek") return ponsAround([149000, 411000]);
      return q.path.endsWith("/regeltekstannotaties/_zoek") ? (annotations ? fixture(annotations) : { _links: {} }) : undefined;
    };
    const out = await call("dso_zoning", { locatie: OUTSIDE, plan: "NL.IMRO.0599.BP1143LijnbkCools-va02" }, { p, r: viewer });
    expect(notes(out)).toContain("is not in force");
    expect(notes(out)).not.toContain("pons");
    expect(notes(out)).not.toContain("take precedence");
  });

  test("only plans in development: no plan in force, not no plan at all", async () => {
    const r = (q: Request) => (q.path === "/plannen/_zoek" ? planList(plans("plans-viewer").slice(0, 2)) : undefined);
    const out = await call("dso_zoning", { locatie: OUTSIDE }, { r });
    expect(out.plannen).toBeUndefined();
    expect(notes(out)).toContain("No old plan in force was found here");
  });

  test("an unknown plan id", async () => {
    const e = await fails("dso_zoning", { locatie: OUTSIDE, plan: "NL.IMRO.0000.NOPE-VA01" });
    expect(e._tag).toBe("ToolInputError");
    expect(e.hint).toContain("dso_documents");
  });

  test("no old plan at all is not that anything may be built", async () => {
    const out = await call("dso_zoning", { locatie: "10000,600000" }, { r: () => planList([]) });
    expect(out.plannen).toBeUndefined();
    expect(notes(out)).toContain("No old plan was found here. That does not mean that anything may be built");
    expect(requests(P_HOST)).toHaveLength(1);
  });

  test("without the R key and with a refused one", async () => {
    const missing = await fails("dso_zoning", { locatie: OUTSIDE }, {}, { DSO_API_KEY: "fake-presenteren-key-0000" });
    expect(missing.message).toContain("DSO_PLANNEN_API_KEY is not set here");
    expect(requests(R_HOST)).toEqual([]);
    const refused = await fails("dso_zoning", { locatie: OUTSIDE }, { r: () => new Response("", { status: 401 }) });
    expect(refused.message).toContain("refused the key in DSO_PLANNEN_API_KEY");
  });

  test("a gemeente has no point", async () => {
    const e = await fails("dso_zoning", { locatie: "gemeente Utrecht" });
    expect(e.hint).toContain("address");
  });
});
