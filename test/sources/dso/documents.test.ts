/** dso_documents: which documents and old plans cover a place. */
import { describe, expect, test } from "bun:test";
import { world } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";
import { ADDRESS, call, documentList, documents, fails, INSIDE, notes, ONLY_P, ONLY_R, OUTSIDE, P_HOST, pdokDocs, planList, plans, ponsAround, ADDRESS_RD, R_HOST, regelingen, requests, session, UTRECHT_PLAN, type Obj, type Request } from "./helpers.ts";

const ids = (rows: Obj[] | undefined) => (rows ?? []).map((r) => r.id);
const ALL_PLANS = plans().map((p) => p.id);
const annotations = (name: string) => (r: Request) => (r.path.endsWith("/regeltekstannotaties/_zoek") ? fixture(name) : undefined);
const down = () => new Response("boom", { status: 500 });
const ADVICE = "No legal advice";

describe("dso_documents", () => {
  test("a point: the rules in force, the old plans beside them, and what is not shown", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE });
    expect(out.plaats).toEqual({ naam: OUTSIDE, rd: "149000,411000" });
    expect(out.datum).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(out.kaart).toBe("https://omgevingswet.overheid.nl/regels-op-de-kaart/documenten?locatie-stelsel=RD&locatie-x=149000&locatie-y=411000");
    expect(out.regels).toHaveLength(6);
    expect(out.regels).toContainEqual({ id: UTRECHT_PLAN, soort: "Omgevingsplan", titel: "Omgevingsplan gemeente Utrecht", van: "gemeente Utrecht", versie: 5, sinds: "2026-09-18", tot: null });
    expect(out.beleid).toBeUndefined();
    expect(out.niet_getoond).toBe("AMvB 6, Omgevingsvisie 2, Programma 11, Ministeriële Regeling 1");
    expect(ids(out.oude_plannen)).toEqual(ALL_PLANS);
    expect(out.oude_plannen[3]).toEqual({ id: "NL.IMRO.0344.BPSTADSKANTOVTERM-0601", naam: "Stadskantoor en OV-terminal", soort: "bestemmingsplan", status: "onherroepelijk", datum: "2011-03-15", alleen_pdf: null });
    expect(out.oude_plannen.filter((p: Obj) => p.alleen_pdf).map((p: Obj) => p.id)).toEqual(["NL.IMRO.03440000VIGBPH11-"]);
    expect(out.vervangen_plannen).toBeUndefined();
    expect(notes(out)).toContain("apply here next to the omgevingsplan");
    expect(notes(out)).toContain(ADVICE);
    // outside the pons box: no annotations asked
    expect(requests(P_HOST)).toEqual(["POST /regelingen/_zoek?size=200&_expand=true"]);
    expect(requests(R_HOST)).toEqual(["POST /plannen/_zoek?pageSize=100&regelStatus=geldend%2Cin%20ontwikkeling"]);
    expect(world().calls).toHaveLength(2);
  });

  test("an address: the points on its parcel, one MultiPoint for both APIs", async () => {
    const out = await call("dso_documents", { locatie: ADDRESS });
    expect(out.plaats).toMatchObject({ naam: "Wolvenhoek 1, 5211HH 's-Hertogenbosch", rd: "149173.642,410924.71", perceel: "HTG00-G-8576 (6771 m2)" });
    const bodies = world().calls.flatMap((c) => (c.body ? [JSON.parse(c.body)] : []));
    expect(bodies[0].geometrie?.type ?? bodies[1].geometrie.type).toBe("MultiPoint");
    expect(bodies.some((b) => b._geo?.intersects?.type === "MultiPoint")).toBe(true);
  });

  test("a second call for the same place asks nothing", async () => {
    const s = session();
    const first = await s.call("dso_documents", { locatie: OUTSIDE });
    const n = s.world.calls.length;
    expect(await s.call("dso_documents", { locatie: OUTSIDE })).toEqual(first);
    expect(s.world.calls).toHaveLength(n);
    await s.dispose();
  });

  test("beleid: visies and programma's, the old plans only counted", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "beleid" });
    expect(out.beleid).toHaveLength(13);
    expect(out.regels).toBeUndefined();
    expect(out.oude_plannen).toBeUndefined();
    expect(out.niet_getoond).toContain("oude_plannen 5");
    expect(requests(R_HOST)).toHaveLength(1);
  });

  const viewer = () => fixture("plans-viewer");

  test("plans in development and old-style policy are listed apart, with their status", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "alles" }, { r: viewer });
    expect(ids(out.oude_plannen)).toEqual(["NL.IMRO.0599.BP1091LijnbkCools-va02"]);
    expect(ids(out.plannen_in_ontwikkeling)).toEqual(["NL.IMRO.0599.BP1143LijnbkCools-va02", "NL.IMRO.0599.BP1143LijnbkCools-va01", "NL.IMRO.0995.BP00060-OW01"]);
    expect(out.plannen_in_ontwikkeling[0]).toMatchObject({ status: "vastgesteld", datum: "2025-10-02", regel_status: "in ontwikkeling" });
    expect(out.oud_beleid.map((p: Obj) => [p.id, p.regel_status])).toEqual([
      ["NL.IMRO.0000.BZKovi20Novi-3000", "geldend"],
      ["NL.IMRO.0000.IMsv14GVZ-2000", "in ontwikkeling"],
      ["NL.IMRO.0014.SV009LevendeRuimte-vg01", "geldend"],
    ]);
  });

  test.each([
    ["regels", ["oude_plannen", "plannen_in_ontwikkeling"], "oud_beleid 3"],
    ["beleid", ["oud_beleid"], "oude_plannen 1, plannen_in_ontwikkeling 3"],
    ["ontwerp", ["plannen_in_ontwikkeling"], "oude_plannen 1, oud_beleid 3"],
  ])("soort=%s lists its groups and counts the others", async (soort, shown, hidden) => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort }, { r: viewer });
    expect(["oude_plannen", "plannen_in_ontwikkeling", "oud_beleid"].filter((g) => out[g])).toEqual(shown);
    expect(out.niet_getoond).toContain(hidden);
  });

  test("a status or binding that is not known is shown, not dropped", async () => {
    const base = plans()[0] as Obj;
    const rows = [
      { ...base, id: "NL.IMRO.0000.A", regelStatus: "vervallen" },
      { ...base, id: "NL.IMRO.0000.B", regelBinding: "zelfbindend" },
    ];
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "alles" }, { r: () => planList(rows) });
    expect(out.oude_plannen).toMatchObject([{ id: "NL.IMRO.0000.A", regel_status: "vervallen" }]);
    expect(out.oud_beleid).toMatchObject([{ id: "NL.IMRO.0000.B", regel_status: "geldend", regel_binding: "zelfbindend" }]);
  });

  test("pons at the address: replaced plans apart, a TAM plan stays", async () => {
    const out = await call("dso_documents", { locatie: INSIDE }, { p: annotations("annotations-utrecht-pons") });
    expect(ids(out.vervangen_plannen)).toEqual(["NL.IMRO.0344.BPSTADSKANTOVTERM-0601", "NL.IMRO.03440000VIGBPH11-"]);
    expect(ids(out.oude_plannen)).toContain("NL.IMRO.0344.BPTAMWARMBEURSGEB-VA01");
    expect(ids(out.oude_plannen)).toHaveLength(3);
    expect(notes(out)).toContain("pons");
    expect(notes(out)).not.toContain("next to the omgevingsplan");
    expect(requests(R_HOST)).toContain("POST /plannen/_zoek?pageSize=100&regelStatus=geldend&regelBinding=burgerbindend&ponsOmgevingsplan=true");
  });

  test("pons only elsewhere on the parcel: every plan stays, with a note", async () => {
    const p = (r: Request) => {
      if (r.path === "/regelingen/_zoek") return ponsAround(ADDRESS_RD);
      if (!r.path.endsWith("/regeltekstannotaties/_zoek")) return undefined;
      return fixture(r.body?.geometrie.type === "Point" ? "annotations-utrecht" : "annotations-utrecht-pons");
    };
    const out = await call("dso_documents", { locatie: ADDRESS }, { p });
    expect(ids(out.oude_plannen)).toEqual(ALL_PLANS);
    expect(out.vervangen_plannen).toBeUndefined();
    expect(notes(out)).toContain("Part of the parcel is in a pons, the address point is not");
    expect(requests(R_HOST)).toHaveLength(1);
  });

  test("pons unknown: every plan stays, and it says the pons was not told", async () => {
    const p = (r: Request) => (r.path.endsWith("/regeltekstannotaties/_zoek") ? { _links: {}, geselecteerdeLocatieRefs: [] } : undefined);
    const out = await call("dso_documents", { locatie: INSIDE }, { p });
    expect(ids(out.oude_plannen)).toEqual(ALL_PLANS);
    expect(notes(out)).toContain("could not be told whether the omgevingsplan has replaced");
  });

  test("without the P key: old plans listed, documents and pons not checked", async () => {
    const out = await call("dso_documents", { locatie: INSIDE }, {}, ONLY_R);
    expect(out.regels).toBeUndefined();
    expect(ids(out.oude_plannen)).toEqual(ALL_PLANS);
    expect(notes(out)).toContain("Not checked: the omgevingsplan, verordeningen");
    expect(notes(out)).toContain("DSO_API_KEY is not set here");
    expect(notes(out)).toContain("Not checked: the pons, so");
    expect(notes(out)).not.toContain("next to the omgevingsplan");
  });

  test("without the R key: documents listed, old plans not checked and may apply", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE }, {}, ONLY_P);
    expect(out.regels).toHaveLength(6);
    expect(out.oude_plannen).toBeUndefined();
    expect(notes(out)).toContain("Not checked: old plans (bestemmingsplannen) at this place, which may apply.");
    expect(notes(out)).toContain("DSO_PLANNEN_API_KEY is not set here");
  });

  test.each([
    ["401", () => new Response("{}", { status: 401 })],
    ["the 400 with Ongeautoriseerd", () => new Response("<fout>http://x/fout/id/concept/Ongeautoriseerd</fout>", { status: 400 })],
  ])("a refused P key (%s): said so, old plans still listed", async (_label, p) => {
    const out = await call("dso_documents", { locatie: OUTSIDE }, { p });
    expect(out.regels).toBeUndefined();
    expect(ids(out.oude_plannen)).toEqual(ALL_PLANS);
    expect(notes(out)).toMatch(/Not checked: the omgevingsplan.*refused the key in DSO_API_KEY/);
  });

  test("one API down, the other answers", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE }, { r: down });
    expect(out.regels).toHaveLength(6);
    expect(out.oude_plannen).toBeUndefined();
    expect(notes(out)).toMatch(/Not checked: old plans.*HTTP 500/);
  });

  test("nothing from the one API that answers is still said to be nothing found", async () => {
    const out = await call("dso_documents", { locatie: "10000,600000" }, { p: () => documentList([]), r: down });
    expect(notes(out)).toContain("Nothing was found here");
    expect(notes(out)).toContain("Not checked: old plans");
  });

  test("both down: the tool fails, it does not answer with nothing", async () => {
    const e = await fails("dso_documents", { locatie: OUTSIDE }, { p: down, r: down });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 500 });
  });

  test("a reply without the list is an outage, not an empty answer", async () => {
    const e = await fails("dso_documents", { locatie: OUTSIDE }, { p: () => ({ page: { totalElements: 3 } }), r: () => ({}) });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 503 });
  });

  const SOME = { regelingen: regelingen(documents()) };
  const NONE = { regelingen: [] };
  test.each<[string, (page: string | null) => object]>([
    ["rows", () => ({ _embedded: SOME, page: { totalElements: 300 } })],
    ["an empty list and a count", () => ({ _embedded: NONE, page: { totalElements: 300 } })],
    ["an empty list", () => ({ _embedded: NONE })],
    ["a count of 0", () => ({ page: { totalElements: 0 } })],
    ["an empty second page", (page) => (page === "2" ? { _embedded: NONE } : { _embedded: SOME, page: { totalElements: 300, totalPages: 3 } })],
  ])("an answer without its number of pages is an outage: %s", async (_label, answer) => {
    const e = await fails("dso_documents", { locatie: OUTSIDE }, { p: (r) => answer(r.url.searchParams.get("page")), r: () => ({}) });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 503, message: expect.stringContaining("number of pages") });
  });

  test.each([
    ["an empty list", { _embedded: { regelingen: [] }, page: { number: 1, size: 200, totalElements: 0, totalPages: 0 } }],
    ["no list at all, as P leaves empty lists out", { page: { number: 1, size: 200, totalElements: 0, totalPages: 0 } }],
  ])("nothing found (%s): said as such, not as no rules", async (_label, empty) => {
    const out = await call("dso_documents", { locatie: "10000,600000" }, { p: () => empty, r: () => planList([]) });
    expect(out.regels).toBeUndefined();
    expect(out.oude_plannen).toBeUndefined();
    expect(notes(out)).toContain("Nothing was found here. That does not mean that no rules apply");
  });

  test("more pages are taken, and a limit that is reached is told", async () => {
    const one = regelingen(documents()).filter((r) => r.identificatie === UTRECHT_PLAN);
    const out = await call("dso_documents", { locatie: OUTSIDE }, { p: () => documentList(one, 9), r: (r) => planList(plans().slice(0, 1), `${r.url.href}&page=2`) });
    expect(requests(P_HOST)).toHaveLength(5);
    expect(requests(P_HOST)[1]).toBe("POST /regelingen/_zoek?size=200&_expand=true&page=2");
    expect(requests(R_HOST)).toHaveLength(5);
    expect(notes(out)).toContain("More documents than were read");
    expect(notes(out)).toContain("More old plans than were read");
  });

  test("a gemeente: its own documents only, old plans are per address", async () => {
    const out = await call("dso_documents", { locatie: "gemeente Utrecht" }, { pdok: () => undefined });
    expect(out.regels).toHaveLength(6);
    expect(out.oude_plannen).toBeUndefined();
    expect(notes(out)).toContain("only the documents of the gemeente itself");
    expect(notes(out)).toContain("Old plans and old-style policy are listed per address only");
    expect(JSON.parse(world().calls.at(-1)?.body ?? "")).toEqual({ bevoegdGezag: ["gm0344"] });
    expect(requests(R_HOST)).toEqual([]);
  });

  test("an address without a parcel: the point only, and it says so", async () => {
    const pdok = (u: URL) => ((u.searchParams.get("fq") ?? "").startsWith("type:perceel") ? pdokDocs() : undefined);
    const out = await call("dso_documents", { locatie: ADDRESS }, { pdok });
    expect(out.plaats.perceel).toBeUndefined();
    expect(notes(out)).toContain("Only the address point was checked");
  });

  test("an input that is no place has a usable hint", async () => {
    const e = await fails("dso_documents", { locatie: "Kerkstraat" });
    expect(e._tag).toBe("ToolInputError");
    expect(e.hint).toContain("Dam 1, Amsterdam");
  });
});

describe("dso_documents soort=ontwerp", () => {
  const draft = (id: string, begin: string, einde: string): Obj => ({
    identificatie: id,
    technischId: `_${id}`,
    type: { waarde: "Omgevingsplan" },
    citeerTitel: `Ontwerp ${id}`,
    aangeleverdDoorEen: { naam: "gemeente Utrecht" },
    besluitMetadata: { citeerTitel: `Besluit ${id}` },
    publicatieID: `https://identifier.overheid.nl/${id}`,
    procedureverloop: { procedurestappen: [{ soortStap: { waarde: "Begin inzagetermijn" }, voltooidOp: begin }, { soortStap: { waarde: "Einde inzagetermijn" }, voltooidOp: einde }] },
  });
  const list = (...rows: Obj[]) => () => ({ _embedded: { ontwerpregelingen: rows }, page: { totalElements: rows.length, totalPages: 1 } });

  test("open drafts first, closed ones counted and the latest shown", async () => {
    const p = list(draft("a", "2001-01-01", "2001-02-01"), draft("b", "2002-01-01", "2002-02-01"), draft("open", "2000-01-01", "2099-01-01"), draft("c", "2003-01-01", "2003-02-01"), draft("d", "2004-01-01", "2004-02-01"), draft("later", "2098-01-01", "2099-01-01"));
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "ontwerp" }, { p });
    expect(out.ontwerp.map((d: Obj) => [d.id, d.staat])).toEqual([["open", "ter inzage"], ["later", "nog niet begonnen"], ["d", "gesloten"], ["c", "gesloten"], ["b", "gesloten"]]);
    expect(out.ontwerp[0]).toEqual({ id: "open", technischId: "_open", soort: "Omgevingsplan", titel: "Ontwerp open", van: "gemeente Utrecht", besluit: "Besluit open", begin: "2000-01-01", einde: "2099-01-01", staat: "ter inzage", publicatie: "https://identifier.overheid.nl/open" });
    expect(out.ontwerp_gesloten).toBe(4);
    expect(notes(out)).toContain("drafts of every kind");
    expect(notes(out)).not.toContain("are in plannen_in_ontwikkeling");
    expect(requests(R_HOST)).toHaveLength(1);
    expect(requests(P_HOST).filter((r) => r.includes("ontwerp"))).toEqual(["POST /ontwerpregelingen/_zoek?size=200"]);
  });

  test("no open draft: said for the date of today", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "ontwerp" }, { p: list(draft("a", "2001-01-01", "2001-02-01")) });
    expect(notes(out)).toContain(`No draft is open for inzage on ${out.datum}`);
  });

  test("a gemeente: its own drafts, by bevoegd gezag", async () => {
    const out = await call("dso_documents", { locatie: "gemeente Utrecht", soort: "ontwerp" });
    expect(JSON.parse(world().calls.at(-1)?.body ?? "")).toEqual({ bevoegdGezag: ["gm0344"] });
    expect(notes(out)).toContain("not those of the provincie, waterschap or Rijk");
    expect(out.ontwerp.length + (out.ontwerp_gesloten ?? 0)).toBeGreaterThanOrEqual(38);
  });

  test("with only the plannen key: the old plans in development, and the drafts named as not checked", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "ontwerp" }, { r: () => fixture("plans-viewer") }, ONLY_R);
    expect(out.ontwerp).toBeUndefined();
    expect(out.plannen_in_ontwikkeling).toHaveLength(3);
    expect(notes(out)).toContain("Not checked: drafts (ontwerpregelingen) at this place");
    expect(notes(out)).toContain("DSO_API_KEY is not set here");
  });

  test("alles: documents, old plans and drafts", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "alles" });
    expect([out.regels.length, out.beleid.length, out.overig.length]).toEqual([6, 13, 7]);
    expect(out.oude_plannen).toHaveLength(5);
    expect(out.ontwerp.length).toBeGreaterThan(0);
    expect(out.niet_getoond).toBeUndefined();
  });
});

describe("dso, a document that a decided version will take over", () => {
  const rotterdam = "/akn/nl/act/gm0599/2020/omgevingsplan";
  const saved = () => fixture("documents-rotterdam") as Obj;
  const p = (r: Request) => {
    if (r.path === "/regelingen/_zoek") return saved();
    return r.path.split("/").length === 3 ? regelingen(saved())[0] : undefined;
  };

  test("documents says until when the version counts", async () => {
    const out = await call("dso_documents", { locatie: OUTSIDE }, { p });
    expect(out.regels[0]).toMatchObject({ id: rotterdam, versie: 3, sinds: "2025-12-25", tot: "2027-01-14" });
  });

  test.each([
    ["dso_rules", { locatie: OUTSIDE }],
    ["dso_text", { document: rotterdam }],
    ["dso_text", { document: rotterdam, zoek: "bouwen" }],
  ])("%s %j says until when the version counts", async (name, input) => {
    const out = await call(name, input, { p });
    expect(out.document.tot).toBe("2027-01-14");
    expect(notes(out)).toContain("This version is valid until 2027-01-14.");
  });
});

describe("dso_documents, what is decided but not in force yet", () => {
  const today = () => fixture("documents-utrecht-today");
  const later = () => fixture("documents-utrecht-later");
  const ahead = (r: Request) => r.url.searchParams.has("inWerkingOp");
  const p = (r: Request) => (r.path === "/regelingen/_zoek" ? (ahead(r) ? later() : today()) : undefined);

  test.each(["ontwerp", "alles"])("soort=%s lists the documents of two years ahead that today does not have", async (soort) => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort }, { p });
    expect(out.nog_niet_in_werking).toEqual([
      expect.objectContaining({ id: "/akn/nl/act/pv26/2022/omgevingsverordening", versie: 8, nieuwe_versie: true }),
      { id: "/akn/nl/act/pv26/2026/2_68", soort: "Programma", titel: expect.any(String), van: "provincie Utrecht", versie: 1, vanaf: "2027-01-01", nieuwe_versie: null, link: null },
      expect.objectContaining({ id: "/akn/nl/act/pv26/2026/12_70_gm0344" }),
    ]);
    const day = `${Number(out.datum.slice(0, 4)) + 2}${out.datum.slice(4)}`.replace("-02-29", "-02-28");
    expect(requests(P_HOST)).toContain(`POST /regelingen/_zoek?size=200&geldigOp=${day}&inWerkingOp=${day}`);
  });

  test.each(["regels", "beleid"])("soort=%s does not ask for them", async (soort) => {
    const out = await call("dso_documents", { locatie: OUTSIDE, soort }, { p });
    expect(out.nog_niet_in_werking).toBeUndefined();
    expect(requests(P_HOST).filter((r) => r.includes("inWerkingOp"))).toEqual([]);
  });

  test.each(["ontwerp", "alles"])("soort=%s: that search failing is said, and the rest answers", async (soort) => {
    const failing = (r: Request) => (r.path === "/regelingen/_zoek" && ahead(r) ? down() : undefined);
    const out = await call("dso_documents", { locatie: OUTSIDE, soort }, { p: failing });
    expect(out.ontwerp.length).toBeGreaterThan(0);
    expect(out.nog_niet_in_werking).toBeUndefined();
    expect(notes(out)).toContain("Not checked: documents that are decided but not in force yet. ");
  });

  test("without the list of today nothing can be told apart, and it says so", async () => {
    const failing = (r: Request) => (r.path === "/regelingen/_zoek" ? down() : undefined);
    const out = await call("dso_documents", { locatie: OUTSIDE, soort: "ontwerp" }, { p: failing });
    expect(out.ontwerp.length).toBeGreaterThan(0);
    expect(notes(out)).toContain("Not checked: documents that are decided but not in force yet.");
  });
});

describe("dso, what is said about missing and refused keys", () => {
  const address = { locatie: ADDRESS };
  const refusing = () => new Response("{}", { status: 401 });
  const times = (text: string, piece: string) => text.split(piece).length - 1;

  test.each(["regels", "beleid", "ontwerp", "alles"])("soort=%s with no key names both keys, once", async (soort) => {
    const e = await fails("dso_documents", { ...address, soort }, {}, {});
    expect(e.message).toContain("one of these is enough");
    expect(e.message).toContain("DSO_API_KEY is not set here");
    expect(e.message).toContain("DSO_PLANNEN_API_KEY is not set here");
    expect(requests(P_HOST).concat(requests(R_HOST))).toEqual([]);
  });

  test("a gemeente with no key names only the key that lists its documents", async () => {
    const e = await fails("dso_documents", { locatie: "gemeente Utrecht" }, {}, {});
    expect(e.message).toContain("DSO_API_KEY is not set here");
    expect(e.message).not.toContain("DSO_PLANNEN_API_KEY");
  });

  test.each([UTRECHT_PLAN, "NL.IMRO.0344.BPVOGELENBUURT-VA01"])("dso_text %s with no key names both keys", async (document) => {
    const e = await fails("dso_text", { document }, {}, {});
    expect(e.message).toContain("DSO_API_KEY is not set here");
    expect(e.message).toContain("DSO_PLANNEN_API_KEY is not set here");
  });

  test("both keys refused: both named, the long explanation once", async () => {
    const e = await fails("dso_documents", address, { p: refusing, r: refusing });
    expect(e.message).toContain("DSO_API_KEY");
    expect(e.message).toContain("DSO_PLANNEN_API_KEY");
    expect(times(e.message, "request a new one")).toBe(1);
    expect(times(e.message, "(HTTP 401)")).toBe(1);
  });

  test("one missing key is explained once in an answer, later gaps only name it", async () => {
    const out = await call("dso_documents", { ...address, soort: "alles" }, {}, ONLY_R);
    const all = notes(out);
    expect(times(all, "It unlocks")).toBe(1);
    expect(times(all, "DSO_API_KEY is not set here")).toBeGreaterThan(1);
    expect(all).toContain("Not checked: the pons, so the omgevingsplan may have replaced some of these old plans.");
    expect(times(all, "Not checked: the pons was")).toBe(0);
  });

  test("a refused key is explained once in an answer", async () => {
    const out = await call("dso_documents", { ...address, soort: "alles" }, { p: refusing });
    expect(times(notes(out), "request a new one")).toBe(1);
    expect(times(notes(out), "For the same reason as above.")).toBeGreaterThan(0);
  });
});
