/** Ids in paths, the day of a question and the version that belongs to it. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { Downloads, noLinks, type Downloadable } from "../../../src/core/downloads.ts";
import { uriOf } from "../../../src/sources/dso/data.ts";
import { drive, runTest } from "../../support/effect.ts";
import { BOTH, call, callE, documentList, documents, fails, notes, OUTSIDE, P_HOST, regelingen, notFound, requests, route, session, TODAY, UTRECHT_PLAN, type Obj, type Request } from "./helpers.ts";

/** 24 December 2026, 23:00 in Amsterdam. */
const EVENING = Date.UTC(2026, 11, 24, 22);
const HOURS = 3_600_000;
const AHEAD = "geldigOp=2028-12-24&inWerkingOp=2028-12-24";
const URI = "_akn_nl_act_gm0344_2020_omgevingsplan";

describe("an id in a path", () => {
  test.each([
    ["/akn/nl/act/ws0616/2023-11-02/daa630c9-343b-4d36-8cda-1704ab358313", "_akn_nl_act_ws0616_2023_11_02_daa630c9_343b_4d36_8cda_1704ab358313"],
    ["/akn/nl/act/pv28/2024/omgevingsvisie-1", "_akn_nl_act_pv28_2024_omgevingsvisie_1"],
    ["/akn/nl/act/mnre1034/2020/reg_OW01", "_akn_nl_act_mnre1034_2020_reg_OW01"],
  ])("%s", (id, path) => {
    expect(uriOf(id)).toBe(path);
  });

  test("dso_text asks for a hyphenated id with _", async () => {
    const id = "/akn/nl/act/mnre1034/2020/reg-OW01";
    await fails("dso_text", { document: id });
    expect(requests(P_HOST)[0]).toStartWith("GET /regelingen/_akn_nl_act_mnre1034_2020_reg_OW01?");
  });
});

describe("the day of the question", () => {
  const base = () => regelingen(documents()).find((r) => r.identificatie === UTRECHT_PLAN) as Obj;
  const version = (n: number, begin: string, einde?: string): Obj => ({ ...base(), expressionId: `v${n}`, geregistreerdMet: { versie: n, beginGeldigheid: begin, ...(einde ? { eindGeldigheid: einde } : {}) } });
  const fresh = (): Obj => ({ identificatie: "/akn/nl/act/gm0344/2026/nieuw", expressionId: "n1", type: { waarde: "Omgevingsverordening" }, geregistreerdMet: { versie: 1, beginGeldigheid: "2026-12-25" } });

  /** Version 5 until 25 December, then version 6 and a new document. */
  function overMidnight() {
    let next = false;
    const p = (r: Request) => {
      if (r.path === "/ontwerpregelingen/_zoek") return { page: { totalElements: 0 } };
      if (r.path === "/regelingen/_zoek") {
        if (r.url.searchParams.has("inWerkingOp")) return documentList([version(6, "2026-12-25"), fresh()]);
        return documentList(next ? [version(6, "2026-12-25"), fresh()] : [version(5, "2026-09-18", "2026-12-25")]);
      }
      return undefined;
    };
    const s = session({ p });
    const turn = async () => {
      next = true;
      await s.at(EVENING + 2 * HOURS);
    };
    return { s, turn };
  }

  test("lists and annotations of the evening do not answer after midnight", async () => {
    const { s, turn } = overMidnight();
    await s.at(EVENING);
    const before = await s.call("dso_documents", { locatie: OUTSIDE, soort: "alles" });
    expect(before.regels[0]).toMatchObject({ versie: 5, tot: "2026-12-25" });
    expect(before.nog_niet_in_werking.map((r: Obj) => r.vanaf)).toEqual(["2026-12-25", "2026-12-25"]);
    await s.call("dso_rules", { locatie: OUTSIDE });
    await turn();
    const after = await s.call("dso_documents", { locatie: OUTSIDE, soort: "alles" });
    expect(after.datum).toBe("2026-12-25");
    expect(after.regels.map((r: Obj) => r.versie)).toContain(6);
    expect(after.nog_niet_in_werking).toBeUndefined();
    const rules = await s.call("dso_rules", { locatie: OUTSIDE });
    expect(rules.document.versie).toBe(6);
    expect(s.world.calls.filter((c) => c.url.includes("regeltekstannotaties"))).toHaveLength(2);
    await s.dispose();
  });

  test("a single document is read again after midnight", async () => {
    let n = 0;
    const p = (r: Request) => (r.path === `/regelingen/${URI}` ? version(++n + 4, "2026-09-18") : undefined);
    const s = session({ p });
    await s.at(EVENING);
    expect((await s.call("dso_text", { document: UTRECHT_PLAN })).document.versie).toBe(5);
    await s.at(EVENING + 2 * HOURS);
    expect((await s.call("dso_text", { document: UTRECHT_PLAN })).document.versie).toBe(6);
    await s.dispose();
  });

  test("the text and the annotations are asked for the day of the question", async () => {
    const s = session();
    await s.at(EVENING);
    await s.call("dso_rules", { locatie: OUTSIDE });
    await s.call("dso_text", { document: UTRECHT_PLAN });
    const asked = s.world.calls.map((c) => new URL(c.url)).filter((u) => u.hostname === P_HOST && !u.pathname.endsWith("/regelingen/_zoek"));
    expect(asked.map((u) => `${u.pathname.split("/").at(-1)}${u.search}`).sort()).toEqual([`${URI}?${TODAY}`, `documentstructuur?${TODAY}`, `_zoek?locatieSelectie=primair&${TODAY}`].sort());
    await s.dispose();
  });
});

describe("dso_text of a document that is not in force yet", () => {
  const id = "/akn/nl/act/pv26/2026/2_68";
  const uri = "_akn_nl_act_pv26_2026_2_68";
  const future: Obj = {
    identificatie: id,
    expressionId: `${id}/nld@1148`,
    type: { waarde: "Programma" },
    citeerTitel: "Beleidsprogramma Economie",
    publicatieID: `https://identifier.overheid.nl${id}/nld@1148`,
    geregistreerdMet: { versie: 1, beginInwerking: "2027-01-01", beginGeldigheid: "2027-01-01" },
  };
  const gone = notFound;
  const long = { _embedded: { documentComponenten: [{ type: "ARTIKEL", identificatie: "a", kop: "<Kop><Nummer>1</Nummer></Kop>", inhoud: `<Inhoud><Al>${"x".repeat(9_000)}</Al></Inhoud>` }] } };
  const p = (r: Request) => {
    if (r.path === `/regelingen/${uri}`) return r.url.searchParams.get("inWerkingOp") === "2028-12-24" ? future : gone();
    return r.path.endsWith("/documentstructuur") ? long : undefined;
  };

  test("read two years ahead, said first, with the link to the same version", async () => {
    const offered: Downloadable[] = [];
    const service = Downloads.of({ ...noLinks, offer: (d) => Effect.sync(() => ({ _tag: "link" as const, url: `https://example.org/d/${offered.push(d)}`, expiresAt: 0, downloads: 3 })) });
    const program = Effect.andThen(TestClock.setTime(EVENING), callE("dso_text", { document: id }));
    const out = await runTest(drive(Effect.provideService(program, Downloads, service)), { route: route({ p }), env: BOTH, clock: "test" });
    expect(out.document).toEqual({ id, soort: "Programma", titel: "Beleidsprogramma Economie", versie: 1, vanaf: "2027-01-01" });
    expect(out.let_op[0]).toBe("Not in force yet: shown as it will be on 2028-12-24, applying from 2027-01-01; an earlier coming version is not seen.");
    expect(requests(P_HOST)).toEqual([`GET /regelingen/${uri}?${TODAY}`, `GET /regelingen/${uri}?${AHEAD}`, `GET /regelingen/${uri}/documentstructuur?${AHEAD}`]);
    expect(offered[0]?.request.url).toEndWith(`/regelingen/${uri}/documentstructuur?${AHEAD}`);
  });

  test("not found on both days: unknown or not published, asked twice and no more", async () => {
    const e = await fails("dso_text", { document: "/akn/nl/act/gm0000/2020/niets" }, { p: gone });
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toContain("the id is unknown, or it applies only in between");
    expect(requests(P_HOST)).toHaveLength(2);
  });

  test("another failure is not asked again", async () => {
    await fails("dso_text", { document: id }, { p: () => new Response("{}", { status: 400 }) });
    expect(requests(P_HOST)).toHaveLength(1);
  });

  test("dso_rules names where to read it", async () => {
    const e = await fails("dso_rules", { locatie: OUTSIDE, document: id });
    expect(e.hint).toContain("nog_niet_in_werking");
    expect(e.hint).toContain("dso_text");
  });
});

describe("the end date of a version", () => {
  test("is not called a newer version", async () => {
    const ends = { ...(regelingen(documents()).find((r) => r.identificatie === UTRECHT_PLAN) as Obj), geregistreerdMet: { versie: 5, beginGeldigheid: "2026-09-18", eindGeldigheid: "2027-01-14" } };
    const out = await call("dso_text", { document: UTRECHT_PLAN }, { p: (r) => (r.path === `/regelingen/${URI}` ? ends : undefined) });
    expect(notes(out)).toContain("This version is valid until 2027-01-14.");
    expect(notes(out)).not.toContain("newer");
  });
});
