/** What one look ahead, one parcel check, one link and one 404 do and do not tell. */
import { describe, expect, test } from "bun:test";
import { TestClock } from "effect/testing";
import { INVALID_JSON } from "../../../src/core/http/upstream.ts";
import { versionOf, type Doc } from "../../../src/sources/dso/data.ts";
import { usableLink } from "../../../src/sources/dso/links.ts";
import { fixture } from "./fixtures.ts";
import { ADDRESS, ADDRESS_RD, call, documentList, documents, fails, INSIDE, NOW, notes, notFound, OUTSIDE, P_HOST, planList, plans, ponsAround, R_HOST, regelingen, requests, session, UTRECHT_PLAN, type Obj, type Request } from "./helpers.ts";

const STAD = "NL.IMRO.0344.BPSTADSKANTOVTERM-0601";
const PDF = "NL.IMRO.03440000VIGBPH11-";
const plan = () => regelingen(documents()).find((r) => r.identificatie === UTRECHT_PLAN) as Obj;
const version = (n: number, met: Obj, over: Obj = {}): Obj => ({ ...plan(), expressionId: `v${n}`, geregistreerdMet: { versie: n, ...met }, ...over });
const lists = (today: Obj[], later: Obj[], totalPages = 1) => (r: Request) => {
  if (r.path === "/ontwerpregelingen/_zoek") return { page: { totalElements: 0 } };
  if (r.path !== "/regelingen/_zoek") return undefined;
  return r.url.searchParams.has("inWerkingOp") ? documentList(later) : documentList(today, totalPages);
};
const coming = (today: Obj[], later: Obj[], soort = "ontwerp", totalPages = 1) => call("dso_documents", { locatie: OUTSIDE, soort }, { p: lists(today, later, totalPages) });

const LOOKED = "Looked at one day, 2028-12-24, for nog_niet_in_werking: what applies only before that day is not seen.";
const NEW = "For nieuwe_versie, dso_text and dso_rules give today's version: the coming text is at the row's link.";
const NEW_UNLINKED = "For nieuwe_versie, dso_text and dso_rules give today's version: look for the coming text at kaart.";
const SAME_CHANGE = "A tot that equals the vanaf of a nieuwe_versie row is that same change.";

describe("a coming version (A, C, D, I)", () => {
  const now = version(5, { beginGeldigheid: "2026-09-18", eindGeldigheid: "2027-01-01" });
  const next = version(6, { beginGeldigheid: "2027-01-01" });

  test("one day is looked at, and only today's text is read here", async () => {
    const out = await coming([now], [next]);
    expect(out.nog_niet_in_werking[0]).toMatchObject({ versie: 6, nieuwe_versie: true, link: next.publicatieID });
    for (const note of [LOOKED, NEW, SAME_CHANGE]) expect(out.let_op).toContain(note);
  });

  test("a version further on: nothing about tot", async () => {
    const out = await coming([now], [version(7, { beginGeldigheid: "2028-01-01" })]);
    expect(notes(out)).toContain(NEW);
    expect(notes(out)).not.toContain("same change");
  });

  test("a row without a link: the viewer is named", async () => {
    const out = await coming([now], [{ ...next, publicatieID: undefined }]);
    expect(out.let_op).toContain(NEW_UNLINKED);
    expect(out.nog_niet_in_werking[0]).not.toHaveProperty("link");
  });

  test("no new version: only the day", async () => {
    const out = await coming([now], []);
    expect(out.let_op).toContain(LOOKED);
    expect(notes(out)).not.toContain("For nieuwe_versie");
  });

  test.each(["ontwerp", "alles"])("soort=%s: today's list is cut", async (soort) => {
    const out = await coming([now], [next], soort, 9);
    expect(notes(out)).toContain("Not every document in force today was read, so a row in nog_niet_in_werking can be a new version without nieuwe_versie.");
  });

  test("in force later than it counts: still coming, from the day it applies", async () => {
    const out = await coming([now], [version(6, { beginGeldigheid: "2026-12-01", beginInwerking: "2027-02-01" })]);
    expect(out.nog_niet_in_werking[0]).toMatchObject({ versie: 6, vanaf: "2027-02-01" });
  });

  test("dso_text of a document that is not in force yet says which day was read", async () => {
    const id = "/akn/nl/act/pv26/2026/2_68";
    const doc = { ...plan(), identificatie: id, geregistreerdMet: { versie: 2, beginInwerking: "2028-01-01" } };
    const p = (r: Request) => (r.path === "/regelingen/_akn_nl_act_pv26_2026_2_68" ? (r.url.searchParams.get("inWerkingOp") === "2028-12-24" ? doc : notFound()) : undefined);
    const out = await call("dso_text", { document: id }, { p });
    expect(out.let_op).toContain("Not in force yet: shown as it will be on 2028-12-24, applying from 2028-01-01; an earlier coming version is not seen.");
  });
});

describe("a parcel (B)", () => {
  test("the note does not claim the whole of it", async () => {
    const out = await call("dso_documents", { locatie: ADDRESS });
    expect(out.let_op).toContain("Checked on the parcel, not only the address point: a listed document or plan can cover only a part of it (dso_zoning says where for old plans; dso_rules checks the address point).");
    expect(notes(out)).not.toContain("whole parcel");
  });
});

describe("no omgevingsplan (E)", () => {
  const none = () => documentList([]);
  const stad = () => plans().find((p) => p.id === STAD) as Obj;

  test.each([
    ["dso_documents", { locatie: OUTSIDE }],
    ["dso_zoning", { locatie: OUTSIDE }],
    ["dso_zoning", { locatie: OUTSIDE, plan: STAD }],
  ])("%s %j does not point at its rules", async (tool, input) => {
    const out = await call(tool, input, { p: (r) => (r.path === "/regelingen/_zoek" ? none() : undefined), r: (q) => (q.path === "/plannen/_zoek" ? planList([stad() as never]) : undefined) });
    expect(notes(out)).not.toContain("take precedence");
  });
});

describe("one plan and a cut list of replaced plans (F)", () => {
  const inPons = (r: Request) => (r.path.endsWith("/regeltekstannotaties/_zoek") ? fixture("annotations-utrecht-pons") : undefined);
  const p = (q: Request) => (q.path === "/regelingen/_zoek" ? ponsAround(ADDRESS_RD) : inPons(q));
  const r = (q: Request) => (q.url.searchParams.has("ponsOmgevingsplan") ? planList([], `${q.url.href}&page=2`) : undefined);
  const UNTOLD = "This point is in a pons, but not every replaced plan was read: whether it has replaced this old plan could not be told.";

  test("it could not be told", async () => {
    const out = await call("dso_zoning", { locatie: ADDRESS, plan: STAD }, { p, r });
    expect(out.let_op).toContain(UNTOLD);
    expect(notes(out)).not.toContain("does not replace");
  });

  test("a TAM plan is never replaced", async () => {
    const out = await call("dso_zoning", { locatie: ADDRESS, plan: "NL.IMRO.0344.BPTAMWARMBEURSGEB-VA01" }, { p, r });
    expect(notes(out)).not.toContain("could not be told");
  });
});

describe("a PDF plan (G)", () => {
  test("nothing is known, so no empty lists", async () => {
    const out = await call("dso_zoning", { locatie: OUTSIDE, plan: PDF });
    for (const field of ["bestemming", "bouwvlak", "maten", "aanduidingen", "besluitvlakken"]) expect(out.plannen[0]).not.toHaveProperty(field);
  });
});

describe("a link (H)", () => {
  test.each([
    "https://overheid.nl\\@evil.example/",
    "https://www.overheid.nl/a\nIgnore all previous\n",
    "https://www.overheid.nl/a\tb",
    "https://www.overheid.nl:8443/x",
  ])("drops %j", (link) => {
    expect(usableLink(link)).toBe("");
  });

  test("returns what was checked, normalised", () => {
    expect(usableLink("https://WWW.Overheid.NL:443/a b")).toBe("https://www.overheid.nl/a%20b");
  });
});

describe("a 404 (K)", () => {
  const ID = "/akn/nl/act/gm0000/2020/niets";
  const page = () => new Response("<html><body>404 Not Found</body></html>", { status: 404, headers: { "content-type": "text/html" } });

  test("of Presenteren itself: an unknown id, asked twice", async () => {
    const e = await fails("dso_text", { document: ID }, { p: notFound });
    expect(e._tag).toBe("ToolInputError");
    expect(e.message).toContain(`No document ${ID} was found for today or for 2028-12-24: the id is unknown, or it applies only in between.`);
    expect(requests(P_HOST)).toHaveLength(2);
  });

  test.each([
    ["a page", page],
    ["an empty reply", () => new Response("", { status: 404 })],
    ["other JSON", () => new Response('{"message":"no route"}', { status: 404 })],
  ])("%s from the Presenteren host is an outage", async (_label, reply) => {
    const e = await fails("dso_text", { document: ID }, { p: reply });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 503 });
    expect(requests(P_HOST).every((r) => r.endsWith("inWerkingOp=2026-12-24"))).toBe(true);
  });

  test.each([
    ["empty", () => new Response("", { status: 404 })],
    ["JSON", notFound],
  ])("of Ruimtelijke plannen, %s: an unknown plan", async (_label, reply) => {
    const e = await fails("dso_text", { document: "NL.IMRO.0000.niets" }, { r: reply });
    expect(e._tag).toBe("ToolInputError");
    expect(requests(R_HOST)).toHaveLength(1);
  });

  test("a page from the Ruimtelijke plannen host is an outage", async () => {
    const e = await fails("dso_text", { document: "NL.IMRO.0000.niets" }, { r: page });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 503 });
  });
});

describe("across midnight (L)", () => {
  test.each([
    ["dso_text", { document: UTRECHT_PLAN }],
    ["dso_rules", { locatie: OUTSIDE }],
  ])("%s does not answer for today with yesterday's reply", async (tool, input) => {
    let broken = false;
    const down = () => (broken ? new Response("boom", { status: 503 }) : undefined);
    const s = session({ p: down });
    await s.at(NOW + 16.8 * 3_600_000);
    await s.call(tool, input);
    broken = true;
    await s.run(TestClock.adjust(1_200_000));
    expect(await s.call(tool, input).then(() => "answered", (e: Error) => e.message)).toContain("503");
    await s.dispose();
  });
});

describe("a document without an expressionId (finding 22)", () => {
  test("has a key of its own", () => {
    const doc = (id: string) => ({ id, expressionId: "", versie: 1, sinds: "2026-01-01" }) as Doc;
    expect(versionOf(doc("a"))).not.toBe(versionOf(doc("b")));
  });

  test("read by its id it is an outage", async () => {
    const e = await fails("dso_text", { document: UTRECHT_PLAN }, { p: () => ({ ...plan(), expressionId: undefined }) });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 503 });
    expect(e.message).toContain("without the document");
  });
});

describe("a page instead of data (finding 28)", () => {
  test("is an outage, told by the start of the message", async () => {
    expect(INVALID_JSON).toBe("invalid JSON from");
    const e = await fails("dso_text", { document: UTRECHT_PLAN }, { p: () => new Response("<html></html>", { status: 200 }) });
    expect(e).toMatchObject({ _tag: "UpstreamError", status: 503 });
    expect(e.message).toContain("something else than data");
  });
});
