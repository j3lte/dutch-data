/** dso_documents and the pons: what an answer says about lists that are new, cut, empty or not looked at. */
import { describe, expect, test } from "bun:test";
import { fixture } from "./fixtures.ts";
import { ADDRESS, ADDRESS_RD, call, documentList, documents, INSIDE, notes, ONLY_P, ONLY_R, OUTSIDE, planList, plans, ponsAround, regelingen, type Obj, type Request } from "./helpers.ts";

const down = () => new Response("boom", { status: 503 });
const ahead = (r: Request) => r.url.searchParams.has("inWerkingOp");
const VERORDENING = "/akn/nl/act/pv26/2022/omgevingsverordening";
const TODAY_AND_LATER = (r: Request) => (r.path === "/regelingen/_zoek" ? fixture(ahead(r) ? "documents-utrecht-later" : "documents-utrecht-today") : undefined);
const only = (soort: string) => documentList(regelingen(documents()).filter((r) => r.type.waarde === soort));
const noDrafts = { page: { totalElements: 0, totalPages: 0 } };
const draft = (id: string, steps: Array<[string, string]>, publicatie?: string): Obj => ({
  identificatie: id,
  technischId: `_${id}`,
  type: { waarde: "Omgevingsplan" },
  citeerTitel: id,
  ...(publicatie ? { publicatieID: publicatie } : {}),
  procedureverloop: { procedurestappen: steps.map(([waarde, voltooidOp]) => ({ soortStap: { waarde }, voltooidOp })) },
});
const drafts = (rows: Obj[], totalPages = 1) => (r: Request) => (r.path === "/ontwerpregelingen/_zoek" ? { _embedded: { ontwerpregelingen: rows }, page: { totalElements: rows.length, totalPages } } : undefined);
const UNKNOWN = draft("unknown", [["Begin inzagetermijn", "2026-12-01"]]);
const lines = (out: Obj, part: string) => (out.let_op as string[]).filter((n) => n.includes(part));

describe("a new version of a document in force", () => {
  test.each(["ontwerp", "alles"])("soort=%s lists it as not yet in force, and says what it is", async (soort) => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort }, { p: TODAY_AND_LATER });
    expect(out.nog_niet_in_werking).toContainEqual(expect.objectContaining({ id: VERORDENING, versie: 8, vanaf: "2027-01-01", nieuwe_versie: true }));
    expect(out.nog_niet_in_werking.filter((r: Obj) => r.nieuwe_versie)).toHaveLength(1);
    expect(lines(out, "For nieuwe_versie")).toEqual(["For nieuwe_versie, dso_text and dso_rules give today's version: the coming text is at the row's link."]);
  });

  test("today's list is cut: a document in force for a while is not listed as coming, and it says so", async () => {
    const cut = documentList(regelingen(fixture("documents-utrecht-today") as Obj).slice(0, 1), 9);
    const p = (r: Request) => (r.path === "/regelingen/_zoek" ? (ahead(r) ? fixture("documents-utrecht-later") : cut) : undefined);
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "ontwerp" }, { p });
    expect(out.nog_niet_in_werking.map((r: Obj) => r.id)).not.toContain("/akn/nl/act/pv26/2025/2_44");
    expect(notes(out)).toContain("Not every document in force today was read, so a row in nog_niet_in_werking can be a new version without nieuwe_versie.");
  });

  test.each(["regels", "beleid"])("soort=%s says that decided documents were not looked for", async (soort) => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort });
    expect(lines(out, "two years ahead")).toEqual(["Documents that are decided but not in force yet are not in this answer: soort=ontwerp looks for them on one day, two years ahead."]);
  });

  test("the list of today fails for soort=ontwerp: the reason is told", async () => {
    const p = (r: Request) => (r.path === "/regelingen/_zoek" ? down() : undefined);
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "ontwerp" }, { p });
    expect(out.let_op[0]).toMatch(/^Not checked: documents that are decided but not in force yet\. .*HTTP 503/);
  });
});

describe("drafts", () => {
  const ontwerp = (p: (r: Request) => unknown) => call("dso_documents", { locatie: OUTSIDE, soort: "ontwerp" }, { p });

  test("an unknown term is not a closed one", async () => {
    const out = await ontwerp(drafts([UNKNOWN]));
    expect(notes(out)).toContain("No draft is known to be open for inzage on 2026-12-24; for 1 the term is unknown.");
    expect(notes(out)).not.toContain("No draft is open");
  });

  test("a cut list: no claim about open drafts", async () => {
    const out = await ontwerp(drafts([draft("a", [["Begin inzagetermijn", "2001-01-01"], ["Einde inzagetermijn", "2001-02-01"]])], 9));
    expect(notes(out)).not.toContain("open for inzage");
    expect(notes(out)).toContain("More drafts than were read");
  });

  test("old-style drafts are pointed at only when they are listed", async () => {
    expect(notes(await call("dso_documents", { locatie: OUTSIDE, soort: "ontwerp" }, {}, ONLY_P))).not.toContain("plannen_in_ontwikkeling.");
    expect(notes(await ontwerp(() => undefined))).not.toContain("are in plannen_in_ontwikkeling");
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "ontwerp" }, { r: () => fixture("plans-viewer") });
    expect(notes(out)).toContain("are in plannen_in_ontwikkeling");
  });

  test("a draft without a usable publication is said to have none", async () => {
    const out = await ontwerp(drafts([draft("a", [], "https://evil.example/x")]));
    expect(out.ontwerp[0].publicatie).toBeUndefined();
    expect(notes(out)).toContain("A draft without publicatie gives no usable link.");
  });
});

describe("groups that came back empty", () => {
  const empty = (out: Obj) => lines(out, "Searched and nothing found")[0];

  test.each([
    ["regels without old plans", "regels", { r: () => planList([]) }, "oude_plannen, plannen_in_ontwikkeling"],
    ["beleid without policy", "beleid", { p: () => only("Omgevingsplan") }, "beleid, oud_beleid"],
    ["no documents at all while old plans exist", "regels", { p: () => documentList([]) }, "omgevingsplan, regels, plannen_in_ontwikkeling"],
    [
      "nothing in development",
      "ontwerp",
      { p: (r: Request) => (r.path === "/ontwerpregelingen/_zoek" ? noDrafts : r.path === "/regelingen/_zoek" ? documents() : undefined), r: () => planList([]) },
      "plannen_in_ontwikkeling, ontwerp, nog_niet_in_werking",
    ],
  ])("%s", async (_label, soort, fake, names) => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort }, fake);
    expect(empty(out)).toBe(`Searched and nothing found: ${names}.`);
  });

  test("a part that failed or was cut is not said to be empty", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE }, { p: () => documentList([], 9), r: down });
    expect(empty(out)).toBeUndefined();
  });
});

describe("a parcel", () => {
  test("a hit can cover only a part of it", async () => {
    const out = await call("dso_documents", { locatie: ADDRESS });
    expect(notes(out)).toContain("Checked on the parcel, not only the address point: a listed document or plan can cover only a part of it (dso_zoning says where for old plans; dso_rules checks the address point).");
    expect(notes(await call("dso_documents", { locatie: OUTSIDE }))).not.toContain("Checked on the parcel");
  });
});

describe("Not checked notes come first", () => {
  test("before every other note", async () => {
    const out = await call("dso_documents", { locatie: INSIDE, soort: "alles" }, {}, ONLY_R);
    const kinds = (out.let_op as string[]).map((n) => n.startsWith("Not checked"));
    expect(kinds).toEqual([...kinds].sort((a, b) => Number(b) - Number(a)));
  });
});

describe("old plans and the pons", () => {
  const CAN = "The old plans listed can apply here next to the omgevingsplan (no pons at this place), but a rule in it can take precedence: see dso_rules.";
  const PRECEDENCE = "A rule in the omgevingsplan can take precedence over these old plans: see dso_rules.";

  test("no pons: they can apply, and the omgevingsplan can still take precedence", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE });
    expect(lines(out, "take precedence")).toEqual([CAN]);
  });

  test("the list of documents was cut: nothing is said about the pons", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE }, { p: () => documentList(regelingen(documents()), 9) });
    expect(notes(out)).not.toContain("no pons");
    expect(lines(out, "take precedence")).toEqual([PRECEDENCE]);
  });

  test("no omgevingsplan was found: neither the pons nor its rules are spoken of", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE }, { p: () => documentList([]) });
    expect(notes(out)).not.toContain("pons");
    expect(lines(out, "take precedence")).toEqual([]);
  });

  const inPons = (r: Request) => (r.path.endsWith("/regeltekstannotaties/_zoek") ? fixture("annotations-utrecht-pons") : undefined);

  test("a pons that replaces none of the plans listed does not name vervangen_plannen", async () => {
    const tam = plans().filter((p) => p.isTamPlan);
    const out = await call("dso_documents", { locatie: INSIDE }, { p: inPons, r: () => planList(tam) });
    expect(out.vervangen_plannen).toBeUndefined();
    expect(notes(out)).toContain("This point is in a pons, which replaces none of the old plans listed here.");
    expect(notes(out)).not.toContain("vervangen_plannen");
  });

  test("a cut list of replaced plans is said", async () => {
    const r = (q: Request) => (q.url.searchParams.has("ponsOmgevingsplan") ? planList(plans().slice(0, 1), `${q.url.href}&page=2`) : undefined);
    const p = (q: Request) => (q.path === "/regelingen/_zoek" ? ponsAround(ADDRESS_RD) : inPons(q));
    const out = await call("dso_documents", { locatie: ADDRESS }, { p, r });
    expect(notes(out)).toContain("Not every replaced plan was read (pons): a plan listed as applying can be replaced.");
  });

  test("without the P key the precedence is still said", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE }, {}, ONLY_R);
    expect(notes(out)).toContain(PRECEDENCE);
  });
});
