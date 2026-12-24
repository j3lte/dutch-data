/** dso_rules: which articles of one document apply at a place. */
import { describe, expect, test } from "bun:test";
import { fixture } from "./fixtures.ts";
import { ADDRESS, call, documentList, fails, INSIDE, notes, ONLY_R, OUTSIDE, P_HOST, pdokDocs, requests, session, TODAY, UTRECHT_PLAN, type Obj, type Request } from "./helpers.ts";

const PLAN_URI = "_akn_nl_act_gm0344_2020_omgevingsplan";
const ON = (name: string, structure?: string) => (r: Request) => {
  if (r.path.endsWith("/regeltekstannotaties/_zoek")) return fixture(`annotations-${name}`);
  return r.path.endsWith("/documentstructuur") ? fixture(`structure-${structure ?? name}`) : undefined;
};
const artikelen = (rows: Obj[] | undefined) => (rows ?? []).map((r) => r.artikel);
const down = () => new Response("boom", { status: 500 });

describe("dso_rules", () => {
  test("the articles of the omgevingsplan at a point, by how they apply", async () => {
    const out = await call("dso_rules", { locatie: OUTSIDE });
    expect(out.document).toEqual({ id: UTRECHT_PLAN, soort: "Omgevingsplan", titel: "Omgevingsplan gemeente Utrecht", versie: 5, sinds: "2026-09-18" });
    expect(out.plaats.rd).toBe("149000,411000");
    expect(out.datum).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(out.kaart).toContain("locatie-x=149000&locatie-y=411000");
    expect(artikelen(out.hier_specifiek)).toEqual(["4.9", "6.76", "6.77", "6.78", "8.1", "9.12"]);
    expect(out.hier_specifiek[2]).toMatchObject({ artikel: "6.77", titel: "Wonen", geldt_op: "tijdelijke deel van het omgevingsplan" });
    expect(out.hele_gebied).toEqual([
      { hoofdstuk: "Hoofdstuk 1 Algemene bepalingen", artikelen: 1 },
      { hoofdstuk: "Hoofdstuk 22 Activiteiten", artikelen: 2 },
      { hoofdstuk: "Hoofdstuk 23 Slotbepalingen", artikelen: 1 },
    ]);
    expect(out.alleen_activiteit).toBeUndefined();
    expect(out.niet_getoond).toBeUndefined();
    expect(out.pons).toBe("nee");
    expect(notes(out)).toContain("Checked at this one point");
    expect(notes(out)).toContain("No legal advice");
    // the voorbeschermingsregels at this point can change the answer
    expect(notes(out)).toContain("/akn/nl/act/gm0344/2026/Regelinga44d27cdbfa1498d847f11d6696e2cde");
    expect(requests(P_HOST)).toEqual([
      "POST /regelingen/_zoek?size=200&_expand=true",
      `POST /regelingen/${PLAN_URI}/regeltekstannotaties/_zoek?locatieSelectie=primair&${TODAY}`,
      `GET /regelingen/${PLAN_URI}/documentstructuur?${TODAY}`,
    ]);
  });

  test("an address is checked at its address point only", async () => {
    const s = session();
    const out = await s.call("dso_rules", { locatie: ADDRESS });
    const bodies = s.world.calls.flatMap((c) => (c.body ? [JSON.parse(c.body)] : []));
    expect(bodies.map((b) => b.geometrie)).toEqual(Array(2).fill({ type: "Point", coordinates: [149173.642, 410924.71] }));
    expect(notes(out)).toContain("Checked at the address point only: elsewhere on the parcel other rules can apply");
    expect(notes(out)).not.toContain("m apart");
    const n = s.world.calls.length;
    await s.call("dso_rules", { locatie: ADDRESS, zoek: "wonen" });
    expect(s.world.calls).toHaveLength(n);
    await s.dispose();
  });

  test("an article that applies only through an activity is listed apart, with that said", async () => {
    const out = await call("dso_rules", { locatie: OUTSIDE }, { p: ON("eindhoven") });
    expect(artikelen(out.alleen_activiteit)).toEqual(["8.4"]);
    expect(out.alleen_activiteit[0]).toMatchObject({ geldt_op: "", eigen_locaties: "ruimtelijke regels tijdelijk deel vervallen", activiteit_op: "Ambtsgebied Gemeente Eindhoven" });
    expect(artikelen(out.hier_specifiek)).not.toContain("8.4");
    expect(notes(out)).toContain("By its own location a rule in alleen_activiteit does not apply at this point");
  });

  test("an article cut at max is counted, per list", async () => {
    const out = await call("dso_rules", { locatie: OUTSIDE, max: 2 }, { p: ON("eindhoven") });
    expect(artikelen(out.hier_specifiek)).toEqual(["1.8", "3.5"]);
    expect(out.niet_getoond).toEqual({ hier_specifiek: 1, alleen_activiteit: 1 });
    expect(notes(out)).toContain("Not every article is shown");
  });

  test("normen with their value and articles", async () => {
    const out = await call("dso_rules", { locatie: OUTSIDE }, { p: ON("norms", "utrecht") });
    expect(out.normen.length).toBeGreaterThan(0);
    expect(Object.keys(out.normen[0])).toEqual(expect.arrayContaining(["naam", "waarde", "locaties", "artikelen"]));
  });

  test("zoek lists the general articles that match", async () => {
    const out = await call("dso_rules", { locatie: OUTSIDE, zoek: "voorrangsbepaling" });
    expect(artikelen(out.hele_gebied_treffers)).toEqual(["22.1"]);
    expect(out.gezocht_op).toBe("tekst");
    expect(out.hier_specifiek).toBeUndefined();
  });

  test("zoek without a hit does not read as no rule", async () => {
    const out = await call("dso_rules", { locatie: OUTSIDE, zoek: "zzzzzz" });
    expect(notes(out)).toContain("No rule at this point matched");
  });

  test("leden that do not apply here are on the row", async () => {
    const out = await call("dso_rules", { locatie: OUTSIDE }, { p: ON("eindhoven") });
    const rows = [...(out.hier_specifiek ?? []), ...(out.alleen_activiteit ?? [])] as Obj[];
    expect(rows.some((r) => r.leden_niet_hier)).toBe(true);
  });

  test("in a pons: said, and the old plan no longer counts", async () => {
    const out = await call("dso_rules", { locatie: INSIDE }, { p: ON("utrecht-pons", "utrecht") });
    expect(out.pons).toBe("ja");
    expect(notes(out)).toContain("replaced the old plans here");
  });

  test("no rules tied to the point is not nothing applies", async () => {
    const p = (r: Request) => (r.path.endsWith("/regeltekstannotaties/_zoek") ? { _links: {}, geselecteerdeLocatieRefs: [] } : undefined);
    const out = await call("dso_rules", { locatie: OUTSIDE }, { p });
    expect(out.pons).toBe("onbekend");
    expect(notes(out)).toContain("no article of this document to this point");
  });

  test("no document of the asked kind: an input error with what is there", async () => {
    const p = () => documentList([{ identificatie: "/akn/nl/act/gm0344/x", type: { waarde: "Programma" }, expressionId: "e" }]);
    const e = await fails("dso_rules", { locatie: OUTSIDE, document: "omgevingsverordening" }, { p });
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toContain("No omgevingsverordening was found at this point");
    expect(e.hint).toContain("/akn/nl/act/gm0344/x (Programma)");
  });

  test("nothing at all at the point", async () => {
    const e = await fails("dso_rules", { locatie: "10000,600000" }, { p: () => documentList([]) });
    expect(e.hint).toContain("at sea");
  });

  test("an old plan id belongs to the other tools", async () => {
    const e = await fails("dso_rules", { locatie: OUTSIDE, document: "NL.IMRO.0344.BPX-VA01" });
    expect(e.hint).toContain("dso_zoning");
    expect(e.hint).toContain("dso_text");
  });

  test("a document without articles points to dso_text", async () => {
    const p = (r: Request) => (r.path.endsWith("/regeltekstannotaties/_zoek") ? Response.json({ detail: "Deze regeling ondersteunt geen Regeltekst-objecten.", status: 400 }, { status: 400 }) : undefined);
    const e = await fails("dso_rules", { locatie: OUTSIDE, document: "/akn/nl/act/pv26/2023/omgevingsvisie" }, { p });
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toContain("has no articles");
    expect(e.hint).toContain("dso_text");
  });

  test("a gemeente has no point", async () => {
    const e = await fails("dso_rules", { locatie: "gemeente Utrecht" }, { pdok: () => undefined });
    expect(e._tag).toBe("ToolInputError");
    expect(e.hint).toContain("address");
  });

  test("an address without a parcel is answered at its point", async () => {
    const pdok = (u: URL) => ((u.searchParams.get("fq") ?? "").startsWith("type:perceel") ? pdokDocs() : undefined);
    const out = await call("dso_rules", { locatie: ADDRESS }, { pdok });
    expect(out.hier_specifiek).toHaveLength(6);
  });

  test("without the P key: keyNeeded, and nothing is sent", async () => {
    const e = await fails("dso_rules", { locatie: OUTSIDE }, {}, ONLY_R);
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toContain("DSO_API_KEY is not set here");
    expect(requests(P_HOST)).toEqual([]);
  });

  test.each([
    ["401", () => new Response("{}", { status: 401 })],
    ["the 400 with Ongeautoriseerd", () => new Response("fout/id/concept/Ongeautoriseerd", { status: 400 })],
  ])("a refused key (%s)", async (_label, p) => {
    const e = await fails("dso_rules", { locatie: OUTSIDE }, { p });
    expect(e.message).toContain("refused the key in DSO_API_KEY");
  });

  test("a failing part fails the tool", async () => {
    const p = (r: Request) => (r.path.endsWith("/documentstructuur") ? down() : undefined);
    expect(await fails("dso_rules", { locatie: OUTSIDE }, { p })).toMatchObject({ _tag: "UpstreamError", status: 500 });
  });
});
