/** The findings of the second review of feat/roo, each with its number. */
import { afterEach, describe, expect, test } from "bun:test";
import { isChangeable } from "../../../scripts/roo-changes.ts";
import { findOrgs, type Org } from "../../../src/sources/roo/match.ts";
import { codeOf, uriOf } from "../../../src/sources/roo/model.ts";
import { clean, isDeskMailbox } from "../../../src/sources/roo/personal.ts";
import { changeRow } from "../../../src/sources/roo/rows.ts";
import type { ChangeEvent } from "../../../src/sources/roo/events.ts";
import type { Seed } from "../../../src/sources/roo/seed-format.ts";
import { contact } from "../../../src/sources/roo/shape.ts";
import { formerOn } from "../../../src/sources/roo/status.ts";
import { changesTool, organisationTool, searchTool } from "../../../src/sources/roo/tools.ts";
import * as R from "../../fixtures/roo/register.ts";
import { TEST_SEED } from "../../fixtures/roo/seed.ts";
import { json, type Route } from "../../support/effect.ts";
import { route } from "./fake.ts";
import { call, notes, paths, reset, row } from "./harness.ts";

afterEach(reset);

const ID = "https://identifier.overheid.nl/tooi/id/";
const DEF = "https://identifier.overheid.nl/tooi/def/ont/";
const LATER = Date.parse("2027-01-02T12:00:00Z");
const MERGER = "gemeente/wzg_35247683";
const STAND = "stand van 2026-12-22";

const at = (url: URL) => decodeURIComponent(url.pathname);
const notFound = () => json({ message: "Niet gevonden" }, 404);
const down = () => json({ message: "stuk" }, 503);
const hang = () => new Promise<Response>(() => {});

type Answer = () => Response | Promise<Response>;

/** The fake register with some answers replaced: by the end of the path. */
function withAnswers(answers: Record<string, Answer>, base: Route = route): Route {
  return (url, c) => Object.entries(answers).find(([end]) => at(url).endsWith(end))?.[1]() ?? base(url, c);
}

function record(code: string, fields: Record<string, unknown> = {}): Response {
  const entry = R.LIST.find((o) => codeOf(o.uri) === code);
  return entry === undefined ? notFound() : json({ ...entry, ...R.DETAILS[code], ...fields });
}

function registered(events: Record<string, unknown>[], base: Route = route): Route {
  const byUri = new Map(events.map((e) => [e.uri as string, e]));
  return (url, c) => {
    const path = at(url);
    if (path === "/v1/wijzigingsgebeurtenissen") return json([...TEST_SEED.events.map((e) => ({ uri: ID + e.id })), ...events.map((e) => ({ uri: e.uri }))]);
    const found = byUri.get(path.slice("/v1/wijzigingsgebeurtenissen/".length));
    return found === undefined ? base(url, c) : json(found);
  };
}

function event(id: string, soort: string, datum: string, fields: Record<string, string[]>): Record<string, unknown> {
  const uris = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.map((x) => (x.startsWith("hv_") ? `${ID}gemeente/${x}` : uriOf(x)))]));
  return { uri: `${ID}${id}`, type: DEF + soort, tijdstipWijziging: `${datum}T00:00:00+01:00`, ...uris };
}

describe("N1: what is asked extra never breaks the answer", () => {
  test.each([
    ["503", down],
    ["no answer", hang],
  ])("the event list (%s): the seed's events, said", async (_, answer) => {
    const broken = withAnswers({ "/wijzigingsgebeurtenissen": answer });
    const one = await call(organisationTool, { organisatie: "gm0153" }, { route: broken });
    expect(one).toMatchObject({ naam: "gemeente Enschede", status: "bestaat" });
    expect(one.bezoekadres).toBeDefined();
    expect(notes(one)).toContain(STAND);
    const changed = await call(changesTool, { organisatie: "gm1696" }, { route: broken });
    expect(changed.wijzigingen.map((w) => w.datum)).toContain("2027-01-01");
    expect(notes(changed)).toContain(STAND);
    const list = await call(searchTool, { zoek: "Wijdemeren" }, { route: broken });
    expect(row(list, "gm1696")).toMatchObject({ status: "bestaat" });
    expect(notes(list)).toContain(STAND);
  });

  test.each([
    ["503", down],
    ["no answer", hang],
  ])("one announced event (%s): the seed's version of it, said", async (_, answer) => {
    const broken = withAnswers({ [MERGER]: answer });
    const one = await call(organisationTool, { organisatie: "gm1696" }, { route: broken });
    expect(one).toMatchObject({ status: "bestaat", tot: "2026-12-31" });
    expect(one.wijzigingen.map((w) => w.datum)).toContain("2027-01-01");
    expect(notes(one)).toContain(STAND);
  });

  test("a silent register is given up on after one attempt, not after all its retries", async () => {
    await call(organisationTool, { organisatie: "gm0153" }, { route: withAnswers({ "/wijzigingsgebeurtenissen": hang }) });
    expect(paths().filter((p) => p === "wijzigingsgebeurtenissen")).toHaveLength(1);
  });

  test("an outage of the events does not close the register's other parts", async () => {
    const broken = withAnswers({ "/wijzigingsgebeurtenissen": down });
    // the same body: its parts are stored, so nothing succeeds between the failures
    for (let i = 0; i < 6; i++) await call(organisationTool, { organisatie: "gm0153" }, { route: broken });
    expect((await call(organisationTool, { organisatie: "gm0373" }, { route: broken })).status).toBe("bestaat");
  });

  test("a new event that fails is left out and said", async () => {
    const later = registered([event("gemeente/wzg_99000003", "Samenvoeging", "2028-01-01", { invalidated: ["gm0153"], generated: ["gm0344"] })]);
    const out = await call(organisationTool, { organisatie: "gm0153" }, { route: withAnswers({ "gemeente/wzg_99000003": down }, later) });
    expect(out.status).toBe("bestaat");
    expect(notes(out)).toContain(STAND);
  });

  test("no classifications after an announced date: the record decides, said", async () => {
    const broken = withAnswers({ "/classificaties": down, "gemeente/gm1696": () => record("gm1696", { einddatum: undefined }) });
    const out = await call(organisationTool, { organisatie: "gm1696" }, { route: broken, now: LATER });
    expect(out.status).toBe("bestaat");
    expect(notes(out)).toContain("classificaties");
  });

  test.each([
    ["gm0153/contact", "telefoon", "contactgegevens"],
    ["gm0153/adressen", "bezoekadres", "adres"],
    ["gm0153/identificatie", "kvk", "nummers"],
  ])("%s down: the rest of the answer, said", async (end, missing, said) => {
    const out = await call(organisationTool, { organisatie: "gm0153" }, { route: withAnswers({ [end]: down }) });
    expect(out.naam).toBe("gemeente Enschede");
    expect(out[missing] ?? (out.codes as Record<string, unknown>)[missing]).toBeUndefined();
    expect(notes(out)).toContain("niet opgehaald");
    expect(notes(out)).toContain(said);
    expect(notes(out)).not.toContain("Het register heeft geen contactgegevens");
    expect(notes(out)).not.toContain("geen systeemId");
  });

  test("an onderdeel down: the rest, said", async () => {
    const out = await call(organisationTool, { organisatie: "gm0153", onderdelen: ["domeinen", "woo"] }, { route: withAnswers({ "gm0153/domeinen": down }) });
    expect(out.woo).toBeDefined();
    expect(out.domeinen).toBeUndefined();
    expect(notes(out)).toContain("domeinen");
  });

  test("the name of the ministry cannot be fetched: its code", async () => {
    const zbo = withAnswers({ "zbo/zb000117": () => record("zb000117", { verantwoordelijkMinisterie: `${ID}ministerie/mnre9999` }), "/v1/overheidsorganisaties": down });
    const out = await call(organisationTool, { organisatie: "zb000117" }, { route: zbo });
    expect(out.ministerie).toContain("mnre9999");
  });

  test("an earlier name that cannot be fetched is not said to be missing from the register", async () => {
    const rename = event("gemeente/wzg_950", "Toestandswijziging", "2026-12-01", { invalidated: ["hv_950"], used: ["gm0153"] });
    const broken: Route = (url, c) => (at(url).includes("historische-versies") ? down() : registered([rename])(url, c));
    const out = await call(changesTool, { van: "2026-12-01", tot: "2026-12-01", type: "gemeente" }, { route: broken });
    expect(out.wijzigingen[0]?.opmerking).toBe("De eerdere naam is niet opgehaald.");
  });
});

describe("requests of roo_organisation on an empty cache", () => {
  // the fake register's own list holds one event the seed lacks, which is always asked
  const seededOnly = registered([]);

  test("a body without announced events: record, codes, contact, addresses, event list", async () => {
    await call(organisationTool, { organisatie: "gm0153" }, { route: seededOnly });
    expect(paths()).toHaveLength(5);
    expect(paths().filter((p) => p.startsWith("wijzigingsgebeurtenissen/"))).toEqual([]);
  });

  test("a body with one: only its own event is asked again, and the classifications", async () => {
    await call(organisationTool, { organisatie: "gm1696" }, { route: seededOnly });
    expect(paths().filter((p) => p.startsWith("wijzigingsgebeurtenissen/"))).toEqual([`wijzigingsgebeurtenissen/${MERGER}`]);
    expect(paths()).toHaveLength(7);
  });

  test("roo_changes of one body asks only its events again", async () => {
    await call(changesTool, { organisatie: "gm0153" }, { route: seededOnly });
    expect(paths().filter((p) => p.startsWith("wijzigingsgebeurtenissen/"))).toEqual([]);
  });
});

describe("N2: a mobile number anywhere in free text", () => {
  test.each([
    "Telefoon (030) 291 60 25 - 06 12345678",
    "030-2916025\n06-12345678",
    "Postbus 12 06-12345678",
    "(sinds 2024) 06 12345678",
    "06/12345678",
    "06–12345678",
    "tel06-12345678",
    "31 6 12345678",
    "bel (06) 12 34 56 78",
    "+31 (0)6 12345678",
    "0031612345678",
    "06.1234.5678",
    "06 — 1234 5678",
  ])("%j", (text) => {
    const out = clean(text);
    expect(out).toContain("[telefoon]");
    expect(out.replace(/\D/g, "")).not.toContain("12345678");
  });

  test.each(["Telefoon (030) 291 60 25", "030-2916025", "14 053", "+31 30 291 6025", "010 - 267 60 16", "Postbus 16200, 3500 CE", "KvK 30280353, OIN 00000001001589623000", "Sinds 2006 1234 aanvragen"])("a fixed number or another stays: %s", (text) => {
    expect(clean(text)).toBe(text);
  });
});

test("N3: RvS is Raad van State as well as the body that writes RVS", () => {
  const orgs: Org[] = [
    { code: "oorg10262", type: "overig", naam: "Raad voor Volksgezondheid en Samenleving", afk: "RVS" },
    { code: "oorg10008", type: "overig", naam: "Raad van State" },
  ];
  expect(findOrgs("RvS", orgs, {}, new Set()).hits.map((o) => o.code).toSorted()).toEqual(["oorg10008", "oorg10262"]);
});

describe("N4: an abolished ministry is said to be one", () => {
  test.each([
    ["mnre1182", "2026-02-22", "mnre1045"],
    ["mnre1162", "2026-02-22", "mnre1058"],
  ])("%s", async (ministry, lastDay, successor) => {
    const zbo = withAnswers({ "zbo/zb000117": () => record("zb000117", { verantwoordelijkMinisterie: `${ID}ministerie/${ministry}` }) });
    const out = await call(organisationTool, { organisatie: "zb000117" }, { route: zbo });
    expect(notes(out)).toMatch(new RegExp(`${ministry}.*opgeheven \\(laatste dag ${lastDay}\\).*${successor}`));
  });
});

describe("N5: desks pass, what looks like a person is withheld", () => {
  const owner = { naam: "gemeente Enschede" };
  const desk = (local: string) => isDeskMailbox(`${local}@enschede.nl`, owner, []);
  const words =
    "vergunning vergunningen belasting belastingen stadhuis stadskantoor provinciale staten bestuursondersteuning ondersteuning juridisch juridische financien personeel facilitair bezwaar klachten melding meldingen vraag publiekscentrum infopunt informatiepunt informatiecentrum redactie webredactie webmaster website pers woordvoering wooverzoek verzoek privacy archief bibliotheek inspectie handhaving toezicht registratie office".split(" ");

  test.each([...words, "wethouderssecretariaat", "bestuurssecretariaat", "overijsselloket", "vergunningenloket", "omgevingszaken", "statengriffie", "stembureau", "klantcontactcentrum", "omgevingsbalie", "info.vergunningen", "concern.staf", "provinciale.staten"])("%s is a desk", (local) => {
    expect(desk(local)).toBe(true);
  });

  test.each(["j.postma", "a.woodstra", "jan-jansen", "pjansen", "j.verzaken", "k.vanloket", "p.ballebalie", "h.debureau", "secretaris", "griffier", "voorzitter", "burgemeester", "wethouder", "meldpunt", "j.vandepunt", "verpunt"])("%s is withheld", (local) => {
    expect(desk(local)).toBe(false);
  });
});

const general = (label: string, email = "info@enschede.nl") => ({ emailadressen: [{ email, label }], telefoonnummers: [{ nummer: "053 123 45 67", label }] });

describe("N6: nothing is said to be missing that was left out", () => {
  const owner = { naam: "gemeente Enschede" };

  test.each(["algemeen", "Algemene vraag", "algemeen (helpdesk)"])("the label %s", (label) => {
    expect(contact(general(label), owner)).toMatchObject({ email: "info@enschede.nl", telefoon: "053 123 45 67" });
  });

  const only = (contactBody: unknown) => withAnswers({ "gm0153/contact": () => json(contactBody), "gm0153/adressen": () => json([]) });

  test.each([
    [{ telefoonnummers: [{ nummer: "06-12345678", label: "algemeen" }] }, "mobiel"],
    [{ emailadressen: [{ email: "j.postma@enschede.nl", label: "algemeen" }] }, "e-mailadres"],
  ])("only something withheld: %o", async (body, said) => {
    const out = await call(organisationTool, { organisatie: "gm0153" }, { route: only(body) });
    expect(notes(out)).toContain(said);
    expect(notes(out)).not.toContain("geen contactgegevens");
  });

  test("a mobile number next to a fixed one is not said to be left out", async () => {
    const body = { telefoonnummers: [{ nummer: "06-12345678", label: "algemeen" }, { nummer: "14 053", label: "algemeen" }] };
    const out = await call(organisationTool, { organisatie: "gm0153" }, { route: only(body) });
    expect(out.telefoon).toBe("14 053");
    expect(notes(out)).not.toContain("mobiel");
  });
});

describe("N7: onder and provincie with former bodies are explained, also with rows", () => {
  test.each([
    [{ onder: "Woo", status: "alle" }, "onder kent alleen"],
    [{ provincie: "Utrecht", status: "alle" }, "provincie kent alleen"],
  ])("%o", async (input, said) => {
    const out = await call(searchTool, input);
    expect(Number(out.aantal)).toBeGreaterThan(0);
    expect(notes(out)).toContain(said);
  });

  test("not for existing ones", async () => {
    expect(notes(await call(searchTool, { onder: "Woo" }))).not.toContain("onder kent alleen");
  });
});

test("N8: words are matched on name and abbreviation together", async () => {
  const seed: Seed = { ...TEST_SEED, namen: TEST_SEED.namen.map((n) => (n[0] === "so0868" ? [n[0], n[1], n[2], "GGD-XY"] : n)) };
  const out = await call(searchTool, { zoek: "GGD" }, { seed });
  expect(row(out, "so0868")).toBeDefined();
});

describe("N9: a classification is not trusted for a body of another type", () => {
  const ended = withAnswers({ "oorg/oorg10102": () => record("oorg10102", { einddatum: "2026-12-01" }) });

  test("a shown one is checked against its record", async () => {
    const list = await call(searchTool, { zoek: "NVWA", status: "alle" }, { route: ended });
    expect(row(list, "oorg10102")).toMatchObject({ status: "opgeheven", tot: "2026-12-01" });
    const one = await call(organisationTool, { organisatie: "oorg10102" }, { route: ended });
    expect(one.status).toBe("opgeheven");
  });

  test("a gemeente is not asked", async () => {
    await call(searchTool, { zoek: "Enschede" });
    expect(paths().filter((p) => p.includes("gm0153"))).toEqual([]);
  });
});

test("N10: a rename after the seed names the older row, also when its own row is not shown", async () => {
  const events = [
    event("gemeente/wzg_960", "Uitbreiding", "2026-12-20", { invalidated: ["gm0344"], used: ["gm0153"] }),
    event("gemeente/wzg_961", "Toestandswijziging", "2026-12-21", { invalidated: ["hv_961"], used: ["gm0153"] }),
  ];
  const renamed: Route = (url, c) => (at(url).includes("hv_961") ? json({ uri: "hv_961", label: "gemeente Oudschede", einddatumHV: "2026-12-20", specializationOf: `${ID}gemeente/gm0153` }) : registered(events)(url, c));
  const out = await call(changesTool, { organisatie: "gm0153", soort: "uitbreiding", van: "2026-12-20" }, { route: renamed });
  expect(out.wijzigingen[0]?.voor).toContain("gemeente Oudschede");
});

test("N11: the earlier state of an announced rename is asked again", () => {
  const before = { gecontroleerd: "2026-12-22", former: {}, events: [{ id: "gemeente/wzg_1", datum: "2027-01-01", versie: "hv_1" }, { id: "gemeente/wzg_2", datum: "2019-01-01", versie: "hv_2" }] };
  expect(isChangeable("hv_1", before)).toBe(true);
  expect(isChangeable("hv_2", before)).toBe(false);
});

describe("N13: what nothing held in place", () => {
  const names = { now: new Map([["gm1", "gemeente Nieuw"], ["gm2", "gemeente Weg"]]), was: { hv_1: { code: "gm1", naam: "gemeente Oud", tot: "2026-12-31" } } };
  const merged: ChangeEvent = { id: "x/1", soort: "Uitbreiding", datum: "2027-01-01", opgeheven: ["gm2"], nieuw: [], blijft: ["gm1"] };

  test("1 and 2: a merger names the bodies as of the day before", () => {
    expect(changeRow(merged, names, "2027-02-01")).toMatchObject({ voor: "gemeente Weg (gm2); gemeente Oud (gm1)", na: "gemeente Nieuw (gm1)" });
  });

  test("3: carried out, classification still active, the record has the end date", async () => {
    const out = await call(searchTool, { zoek: "Wijdemeren", status: "alle" }, { now: LATER });
    expect(row(out, "gm1696")).toMatchObject({ status: "opgeheven", tot: "2026-12-31" });
  });

  test("4: an announced event does not make a body former by itself", () => {
    expect(formerOn(TEST_SEED, "2027-01-02").has("so0175")).toBe(false);
  });

  test("5: a domain registration that ends today is still running", async () => {
    const hit = (path: string, eindDatum: string) => ({ ...R.byDomain("x", path, "x.nl"), eindDatum });
    const both = withAnswers({ "/domein": () => json([hit("gemeente/gm0344", "2025-01-01"), hit("gemeente/gm0153", "2026-12-22")]) });
    const out = await call(organisationTool, { organisatie: "x.nl" }, { route: both });
    expect(out.codes.code).toBe("gm0153");
    expect(notes(out)).not.toContain("beëindigd");
  });

  // more new events of another kind than are fetched: the asked one comes through `prefer` only
  const crowded = registered([
    ...Array.from({ length: 25 }, (_, i) => event(`so/wzg_98${100 + i}`, "Oprichting", "2026-12-01", { generated: [`so${8000 + i}`] })),
    event("gemeente/wzg_970", "Uitbreiding", "2026-12-20", { invalidated: ["gm0344"], used: ["gm0153"] }),
  ]);

  test("6: roo_organisation fetches the new events of its own kind first", async () => {
    const out = await call(organisationTool, { organisatie: "gm0153" }, { route: crowded });
    expect(out.wijzigingen.map((w) => w.datum)).toContain("2026-12-20");
  });

  test("7: roo_changes of one organisation too", async () => {
    const out = await call(changesTool, { organisatie: "gm0153" }, { route: crowded });
    expect(out.wijzigingen.map((w) => w.datum)).toContain("2026-12-20");
  });

  test("8: a part of a name in the seed is not the answer: the live list is asked", async () => {
    const seed: Seed = { ...TEST_SEED, namen: [["gm9999", "gemeente", "gemeente Oud Enschede Zuid"]] };
    const out = await call(organisationTool, { organisatie: "Enschede" }, { seed });
    expect(out.codes.code).toBe("gm0153");
  });
});

test("a former body hidden by the status filter is named, with its last day", async () => {
  const out = await call(searchTool, { zoek: "Weesp" });
  expect(out.aantal).toBe(0);
  expect(notes(out)).toContain("gemeente Weesp (gm0457), laatste dag 2022-03-23");
  expect(notes(out)).toContain("roo_changes");
});
