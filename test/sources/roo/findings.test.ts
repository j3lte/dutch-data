/** The findings of the review of feat/roo, each with its number. */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { Cache } from "../../../src/core/cache/cache.ts";
import { Upstream } from "../../../src/core/http/upstream.ts";
import * as api from "../../../src/sources/roo/client.ts";
import type { ChangeEvent } from "../../../src/sources/roo/events.ts";
import { endedByEvents } from "../../../src/sources/roo/events.ts";
import { codeOf, lifeOf, typeFromUri, uriOf } from "../../../src/sources/roo/model.ts";
import { nameOn } from "../../../src/sources/roo/rows.ts";
import { knownStatus, type Facts } from "../../../src/sources/roo/status.ts";
import type { Seed } from "../../../src/sources/roo/seed-format.ts";
import { addresses, classifications, contact, domains } from "../../../src/sources/roo/shape.ts";
import { changesTool, organisationTool, searchTool } from "../../../src/sources/roo/tools.ts";
import * as R from "../../fixtures/roo/register.ts";
import { TEST_SEED } from "../../fixtures/roo/seed.ts";
import { json, type Route } from "../../support/effect.ts";
import { NOW, rawEvent, route } from "./fake.ts";
import { call, fails, notes, open, paths, reset, row } from "./harness.ts";

afterEach(reset);

const ID = "https://identifier.overheid.nl/tooi/id/";
const DEF = "https://identifier.overheid.nl/tooi/def/ont/";
const DAY = 86_400_000;
const LATER = Date.parse("2027-01-02T12:00:00Z");

const at = (url: URL) => decodeURIComponent(url.pathname);
const codes = (rows: Record<string, unknown>[]) => rows.map((o) => o.code);

/** The fake register with some answers replaced: by the end of the path. */
function withAnswers(answers: Record<string, () => Response>, base: Route = route): Route {
  return (url, c) => Object.entries(answers).find(([end]) => at(url).endsWith(end))?.[1]() ?? base(url, c);
}

const notFound = () => json({ message: "Niet gevonden" }, 404);

/** An entry of the fixture's list as a detail record. */
function record(code: string, fields: Record<string, unknown> = {}): Response {
  const entry = R.LIST.find((o) => codeOf(o.uri) === code);
  return entry === undefined ? notFound() : json({ ...entry, ...R.DETAILS[code], ...fields });
}

/** Events registered after the seed, next to the seed's own. */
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
  const uris = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.map(uriOf)]));
  return { uri: `${ID}${id}`, type: DEF + soort, ...(datum === "" ? {} : { tijdstipWijziging: `${datum}T00:00:00+01:00` }), ...uris };
}

describe("1 and 3: the register's own abbreviations", () => {
  test("DUO is also Dienst Uitvoering Onderwijs, and that there are two is said", async () => {
    const out = await call(organisationTool, { organisatie: "DUO" });
    expect(codes(out.organisaties).toSorted()).toEqual(["oorg10148", "so0868"]);
    expect(notes(out)).toContain('"DUO" is de naam van de een en de afkorting van de ander');
    const searched = await call(searchTool, { zoek: "DUO" });
    expect(codes(searched.organisaties).toSorted()).toEqual(["oorg10148", "so0868"]);
  });

  test("an abbreviation only the register knows", async () => {
    expect((await call(organisationTool, { organisatie: "NVWA" })).codes.code).toBe("oorg10102");
  });

  test("a name that is not found is not said to be absent from the register", async () => {
    const message = await fails(organisationTool, { organisatie: "AIVD" });
    expect(message).toMatch(/ToolInputError: .*not found under the name "AIVD"/i);
    expect(message).toContain("full name");
    expect(message).not.toMatch(/No organisation called/);
    const out = await call(searchTool, { zoek: "AIVD" });
    expect(notes(out)).toContain('Niet gevonden onder "AIVD"');
    expect(notes(out)).not.toContain("Geen naam met");
  });
});

describe("2: a living body that had the name of a former one", () => {
  test.each([
    ["Ministerie van Economische Zaken", ["mnre1045", "mnre1040"]],
    ["ministerie van Landbouw, Natuur en Voedselkwaliteit", ["mnre1153", "mnre1150"]],
  ])("%s: both, the living one first", async (name, expected) => {
    const out = await call(organisationTool, { organisatie: name });
    expect(codes(out.organisaties)).toEqual(expected);
    expect(out.organisaties.map((o) => o.status)).toEqual(["bestaat", "opgeheven"]);
    expect(notes(out)).toContain("eerdere naam");
    expect(await fails(changesTool, { organisatie: name })).toMatch(new RegExp(`${expected[0]}.*${expected[1]}`));
  });
});

describe("4 and 16: an empty result names what caused it", () => {
  test("a name that exists, left out by a filter", async () => {
    const out = await call(searchTool, { zoek: "Enschede", soort: "waterschap" });
    expect(notes(out)).toContain('soort="waterschap"');
    expect(notes(out)).toContain("gemeente Enschede (gm0153)");
    expect(notes(out)).not.toContain("Niet gevonden");
  });

  test("an abbreviation is found", async () => {
    expect(codes((await call(searchTool, { zoek: "UWV" })).organisaties)).toEqual(["zb000117"]);
  });

  test.each([[{ onder: "Woo", status: "opgeheven" }, 'onder="Woo"'], [{ provincie: "Utrecht", status: "opgeheven" }, 'provincie="Utrecht"']])("%o", async (input, named) => {
    const out = await call(searchTool, input);
    expect(out.aantal).toBe(0);
    expect(notes(out)).toContain(named);
    expect(notes(out)).toContain("alleen");
  });
});

describe("5: a change row shows the names of that date", () => {
  const rows = async (code: string) => (await call(changesTool, { organisatie: code })).wijzigingen;
  const on = (all: Record<string, unknown>[], datum: string, soort: string) => all.find((w) => w.datum === datum && w.soort === soort);

  test("a rename that was undone later is not called unchanged", async () => {
    const all = await rows("mnre1045");
    expect(on(all, "2024-07-02", "Toestandswijziging")).toMatchObject({ voor: "ministerie van Economische Zaken en Klimaat (mnre1045)", na: "ministerie van Economische Zaken (mnre1045)", opmerking: null });
    expect(on(all, "2010-10-14", "Samenvoeging")?.na).toBe("ministerie van Economische Zaken, Landbouw en Innovatie (mnre1045)");
  });

  test("an earlier name counts up to and including its last day", () => {
    const names = { now: new Map([["gm1", "Nieuw"]]), was: { hv_1: { code: "gm1", naam: "Oud", tot: "2026-12-31" } } };
    expect([nameOn("gm1", "2026-12-31", names), nameOn("gm1", "2027-01-01", names), nameOn("gm1", "", names)]).toEqual(["Oud", "Nieuw", "Nieuw"]);
  });

  test("an older rename", async () => {
    expect(on(await rows("mnre1058"), "2010-12-01", "Toestandswijziging")).toMatchObject({ voor: "ministerie van Justitie (mnre1058)", na: "ministerie van Veiligheid en Justitie (mnre1058)" });
  });
});

/** Wijdemeren into Hilversum on 2027-01-01, in the seed as announced. */
const MERGER = "gemeente/wzg_35247683";
const withoutWijdemeren = () => json(R.ACTIVE.filter((o) => !o.uri.endsWith("gm1696")));

describe("6, 15 and 19: an announcement after its date, as the live register has it", () => {
  const ask = async (on: { route?: Route; now?: number }) => ({
    one: await call(organisationTool, { organisatie: "gm1696" }, on),
    list: await call(searchTool, { zoek: "Wijdemeren", status: "alle" }, on),
    changes: await call(changesTool, { organisatie: "gm1696" }, on),
  });

  test("carried out: former, everywhere", async () => {
    const carried = withAnswers({ "/classificaties": withoutWijdemeren });
    const { one, list, changes } = await ask({ route: carried, now: LATER });
    expect(one).toMatchObject({ status: "opgeheven", tot: "2026-12-31" });
    expect(row(list, "gm1696")).toMatchObject({ status: "opgeheven", tot: "2026-12-31" });
    expect(changes.organisatie).toMatchObject({ status: "opgeheven", tot: "2026-12-31" });
  });

  const moved = withAnswers({
    [MERGER]: () => json({ ...rawEvent(MERGER), tijdstipWijziging: "2028-01-01T00:00:00+01:00" }),
    "gemeente/gm1696": () => record("gm1696", { einddatum: "2027-12-31" }),
  });

  test("moved: exists, until the new date", async () => {
    const { one, list, changes } = await ask({ route: moved, now: LATER });
    expect(one).toMatchObject({ status: "bestaat", tot: "2027-12-31" });
    expect(row(list, "gm1696")).toMatchObject({ status: "bestaat", tot: "2027-12-31" });
    expect(changes.organisatie).toMatchObject({ status: "bestaat" });
    expect(changes.wijzigingen[0]).toMatchObject({ datum: "2028-01-01", toekomstig: true });
  });

  test("moved: no longer in the old period", async () => {
    const out = await call(changesTool, { type: "gemeente", van: "2027", tot: "2027" }, { route: moved });
    expect(out.wijzigingen.map((w) => w.datum)).toEqual(["2027-01-01"]);
    expect(out.wijzigingen[0]?.soort).toBe("Toestandswijziging");
  });

  test("cancelled: exists, the event is gone and that is said", async () => {
    const cancelled = withAnswers({ [MERGER]: notFound, "gemeente/gm1696": () => record("gm1696", { einddatum: undefined }) });
    const { one, list, changes } = await ask({ route: cancelled, now: LATER });
    expect(one).toMatchObject({ status: "bestaat" });
    expect(one.tot).toBeUndefined();
    expect(one.wijzigingen.map((w) => w.datum)).not.toContain("2027-01-01");
    expect(row(list, "gm1696")).toMatchObject({ status: "bestaat" });
    expect(changes.organisatie).toMatchObject({ status: "bestaat" });
    for (const out of [one, changes]) expect(notes(out)).toContain("2027-01-01");
    for (const out of [one, changes]) expect(notes(out)).toContain("niet meer in het register");
  });

  test("still announced after its date, no end date in the record, still classified: exists", async () => {
    const lagging = withAnswers({ "gemeente/gm1696": () => record("gm1696", { einddatum: undefined }) });
    const { one, list, changes } = await ask({ route: lagging, now: LATER });
    for (const status of [one.status, row(list, "gm1696")?.status, (changes.organisatie as Record<string, unknown>).status]) expect(status).toBe("bestaat");
  });

  test("beyond the records that are asked, the classification alone already wins over the announcement", () => {
    const f: Facts = { day: "2027-01-02", former: new Map([["gm1696", "2026-12-31"]]), ending: new Map(), open: new Set(["gm1696"]), active: new Map([["gm1696", []]]), current: new Set() };
    expect(knownStatus("gm1696", f)).toEqual({ status: "bestaat" });
  });

  test("15: a body that has not started is not counted as existing, and is named with its start", async () => {
    const later = withAnswers({ "so/so9999": () => record("so9999", { begindatum: "2027-07-01", einddatum: undefined }) });
    const out = await call(searchTool, { soort: "samenwerkingsorganisatie", zoek: "Utrechtse" }, { route: later });
    expect(out.aantal).toBe(0);
    expect(notes(out)).toContain("Regeling Nieuwe Utrechtse Werken (so9999), begint 2027-07-01");
  });
});

describe("7: a change registered after the seed", () => {
  test("roo_organisation shows it too", async () => {
    const later = registered([event("gemeente/wzg_99000003", "Samenvoeging", "2028-01-01", { invalidated: ["gm0153"], generated: ["gm0344"] })]);
    const out = await call(organisationTool, { organisatie: "gm0153" }, { route: later });
    expect(out.wijzigingen).toContainEqual(expect.objectContaining({ datum: "2028-01-01", toekomstig: true }));
    expect(out).toMatchObject({ status: "bestaat", tot: "2027-12-31" });
  });
});

describe("8: ended domains and classifications", () => {
  test("the end date is kept", () => {
    expect(domains([{ domein: "oud.nl", eindDatum: "2025-12-05" }])).toEqual([{ domein: "oud.nl", gebruik: null, tot: "2025-12-05" }]);
    expect(classifications([{ type: "Woo", startDatum: "2022-05-01", eindDatum: "2024-01-01" }])).toEqual([{ type: "Woo", sinds: "2022-05-01", tot: "2024-01-01" }]);
  });

  test("running ones come first and the ended ones are said", async () => {
    const ended = withAnswers({
      "gm0153/domeinen": () => json([{ domein: "oud.nl", eindDatum: "2025-12-05" }, { domein: "nu.nl" }, { domein: "straks.nl", eindDatum: "2027-08-31" }]),
      "gm0153/classificaties": () => json([{ type: "WNT-instelling", eindDatum: "2024-01-01" }, { type: "Woo" }]),
    });
    const out = await call(organisationTool, { organisatie: "gm0153", onderdelen: ["domeinen", "classificaties"] }, { route: ended });
    expect(out.domeinen.map((d) => d.domein)).toEqual(["nu.nl", "straks.nl", "oud.nl"]);
    expect(out.classificaties.map((d) => d.type)).toEqual(["Woo", "WNT-instelling"]);
    expect(notes(out)).toContain("beëindigd");
  });

  const hit = (domein: string, path: string, eindDatum?: string) => ({ ...R.byDomain("x", path, domein), ...(eindDatum === undefined ? {} : { eindDatum }) });

  test("a lookup prefers the running registration", async () => {
    const both = withAnswers({ "/domein": () => json([hit("x.nl", "gemeente/gm0344", "2025-01-01"), hit("x.nl", "gemeente/gm0153")]) });
    expect((await call(organisationTool, { organisatie: "x.nl" }, { route: both })).codes.code).toBe("gm0153");
  });

  test("only an ended one: found, and said", async () => {
    const old = withAnswers({ "/domein": () => json([hit("x.nl", "gemeente/gm0153", "2025-01-01")]) });
    const out = await call(organisationTool, { organisatie: "x.nl" }, { route: old });
    expect(out.codes.code).toBe("gm0153");
    expect(notes(out)).toContain("2025-01-01");
  });
});

const general = (email: string) => ({ emailadressen: [{ email, label: "algemeen" }] });

describe("9 and 10: numbers and mailboxes that may be a person's", () => {
  const org = { naam: "gemeente Enschede" };

  test.each(["(06) 12 34 56 78", "+31 (0)6 12345678", "06 - 12345678", "06-12345678"])("9: %s labelled algemeen is not given", (nummer) => {
    expect(contact({ telefoonnummers: [{ nummer, label: "algemeen" }] }, org).telefoon).toBeUndefined();
  });

  test.each(["j.postma", "a.woodstra", "jan-jansen", "pjansen", "j.info", "postma", "de.vries"])("10: %s@ is withheld, and that it was", (local) => {
    const got = contact(general(`${local}@enschede.nl`), org);
    expect(got.email).toBeUndefined();
    expect(got.achtergehouden).toBe(true);
  });

  test.each(["info", "postbus20", "concern.staf", "burger.zaken", "gemeente", "griffie", "enschede", "gemeente.enschede", "info-woo"])("10: %s@ is a desk", (local) => {
    expect(contact(general(`${local}@enschede.nl`), org).email).toBe(`${local}@enschede.nl`);
  });

  test("10: the body's own abbreviation and website name", () => {
    expect(contact(general("uwv@uwv.nl"), { naam: "Uitvoeringsinstituut Werknemersverzekeringen", afkorting: "UWV" }).email).toBe("uwv@uwv.nl");
    expect(contact({ ...general("enschedepas@x.nl"), internetadressen: [{ url: "https://www.enschedepas.nl/" }] }, org).email).toBe("enschedepas@x.nl");
  });

  test("10: the answer says an address was withheld", async () => {
    const out = await call(organisationTool, { organisatie: "gm0153" });
    expect(notes(out)).toContain("van een persoon");
  });
});

describe("11: a zbo's ministry and the Kaderwet", () => {
  test("both are given", async () => {
    const zbo = withAnswers({ "zbo/zb000117": () => record("zb000117", { verantwoordelijkMinisterie: `${ID}ministerie/mnre1034`, kaderwetVanToepassing: "ja" }) });
    const out = await call(organisationTool, { organisatie: "UWV" }, { route: zbo });
    expect(out).toMatchObject({ ministerie: "ministerie van Binnenlandse Zaken en Koninkrijksrelaties (mnre1034)", kaderwetZbo: "ja" });
  });
});

describe("13: a former body is former from the day after its last", () => {
  test("a seed made later does not change today's answer", async () => {
    const refreshed: Seed = { ...TEST_SEED, former: { ...TEST_SEED.former, gm1696: "2026-12-31" }, current: TEST_SEED.current.filter((c) => c !== "so0697") };
    const out = await call(searchTool, { soort: "gemeente", zoek: "Wijdemeren" }, { seed: refreshed });
    expect(row(out, "gm1696")).toMatchObject({ status: "bestaat" });
  });
});

describe("an end date the seed knows ahead, without an event", () => {
  const seed: Seed = { ...TEST_SEED, former: { ...TEST_SEED.former, oorg10102: "2027-06-30" } };

  test("until that day it exists, with the date; after it, it does not", async () => {
    const before = await call(searchTool, { zoek: "NVWA" }, { seed });
    expect(row(before, "oorg10102")).toMatchObject({ status: "bestaat", tot: "2027-06-30" });
    await reset();
    const after = await call(searchTool, { zoek: "NVWA", status: "alle" }, { seed, now: Date.parse("2027-07-01T12:00:00Z") });
    expect(row(after, "oorg10102")).toMatchObject({ status: "opgeheven", tot: "2027-06-30" });
  });
});

describe("14: what nothing held in place", () => {
  test("requests are spaced, and answers are kept a day and may stand in for seven", async () => {
    const seen: Record<string, unknown>[] = [];
    const upstream = { text: (o: Record<string, unknown>) => Effect.sync(() => (seen.push(o), '[{"uri":"a/b/c","type":"x/Gemeente","label":"c"}]')) };
    const cache = { cached: (o: Record<string, unknown>, e: Effect.Effect<unknown>) => (seen.push(o), e) };
    await open().run(api.listOrgs().pipe(Effect.provideService(Upstream, upstream as never), Effect.provideService(Cache, cache as never)));
    expect(seen).toContainEqual(expect.objectContaining({ ttlSeconds: 86_400, staleSeconds: 7 * 86_400 }));
    expect(seen).toContainEqual(expect.objectContaining({ throttle: { key: "roo", perSecond: 4 }, breakerKey: "roo" }));
  });

  test("a stored answer stands in when the register is down, for seven days and no longer", async () => {
    let down = false;
    const flaky: Route = (url, c) => (down ? json({ message: "x" }, 503) : route(url, c));
    await call(organisationTool, { organisatie: "gm0153" }, { route: flaky });
    down = true;
    await open().run(TestClock.setTime(NOW + 2 * DAY));
    expect((await call(organisationTool, { organisatie: "gm0153" }, { now: NOW + 2 * DAY })).naam).toBe("gemeente Enschede");
    await open().run(TestClock.setTime(NOW + 9 * DAY));
    expect(await fails(organisationTool, { organisatie: "gm0153" }, { now: NOW + 9 * DAY })).toMatch(/503/);
  });

  test("an address addition that is free text is left out", () => {
    expect(addresses([{ adresType: "Bezoekadres", openbareRuimte: "Straat", huisnummer: "1", toevoeging: "t.a.v. Piet Verzonnen" }])).toEqual({ bezoekadres: "Straat 1" });
  });

  test("the first day: exists, and ended by the event of that day", () => {
    expect(lifeOf({ begindatum: "2026-12-22" }, "2026-12-22").status).toBe("bestaat");
    const e: ChangeEvent = { id: "x/1", soort: "Opheffing", datum: "2026-12-22", opgeheven: ["so1"], nieuw: [], blijft: [] };
    expect(endedByEvents([e], "2026-12-22").get("so1")).toBe("2026-12-21");
  });

  const many = (n: number) => Array.from({ length: n }, (_, i) => event(`so/wzg_98${100 + i}`, "Oprichting", "2026-12-01", { generated: [`so${8000 + i}`] }));

  test("more new events than are fetched: said", async () => {
    const out = await call(changesTool, { type: "samenwerkingsorganisatie" }, { route: registered(many(25)) });
    expect(notes(out)).toContain("5 nieuwe gebeurtenissen");
  });

  test("more announced events than are asked again: said", async () => {
    const announced = Array.from({ length: 30 }, (_, i): ChangeEvent => ({ id: `so/wzg_97${100 + i}`, soort: "Opheffing", datum: "2028-01-01", opgeheven: [`so${7000 + i}`], nieuw: [], blijft: [] }));
    const seed: Seed = { ...TEST_SEED, events: announced };
    const listed: Route = (url, c) => (at(url) === "/v1/wijzigingsgebeurtenissen" ? json(announced.map((e) => ({ uri: ID + e.id }))) : at(url).includes("/wzg_97") ? json(event(at(url).split("tooi/id/")[1] as string, "Opheffing", "2028-01-01", { invalidated: ["so7000"] })) : route(url, c));
    const out = await call(changesTool, {}, { route: listed, seed });
    expect(notes(out)).toContain("5 aangekondigde wijzigingen zijn niet opnieuw opgevraagd");
  });

  test("events without a date are said to fall outside a period", async () => {
    const out = await call(changesTool, { van: "2026" }, { route: registered([event("so/wzg_96", "Oprichting", "", { generated: ["so8000"] })]) });
    expect(notes(out)).toContain("zonder datum");
  });

  const unclassified = Array.from({ length: 25 }, (_, i) => ({ label: `Stichting Proef ${i + 10}`, type: `${DEF}Overheidsorganisatie`, uri: `${ID}oorg/oorg90${i + 10}` }));
  const proef: Seed = { ...TEST_SEED, namen: unclassified.map((o) => [codeOf(o.uri), typeFromUri(o.type), o.label]), current: unclassified.map((o) => codeOf(o.uri)) };
  const proefRoute: Route = (url, c) => {
    if (at(url) === "/v1/overheidsorganisaties") return json(unclassified);
    const one = unclassified.find((o) => at(url).endsWith(o.uri));
    return one === undefined ? route(url, c) : json(one);
  };

  test("seed statuses beyond those checked: roo_search says so", async () => {
    const out = await call(searchTool, { zoek: "Stichting Proef" }, { route: proefRoute, seed: proef });
    expect(notes(out)).toContain("15 organisaties (geen gemeente");
  });

  test("20: the candidate list says so too, and that it is cut", async () => {
    const same = unclassified.map((o) => ({ ...o, label: "Stichting Proef" }));
    const seed: Seed = { ...proef, namen: same.map((o) => [codeOf(o.uri), "overig", o.label]) };
    const out = await call(organisationTool, { organisatie: "Stichting Proef" }, { route: proefRoute, seed });
    expect(out.organisaties).toHaveLength(20);
    expect(notes(out)).toContain("20 van 25");
    expect(notes(out)).toContain("10 organisaties (geen gemeente");
  });
});

describe("17: words are matched from their start", () => {
  test("a part inside a word is not a match, a start of one is", async () => {
    expect((await call(searchTool, { zoek: "schede" })).aantal).toBe(0);
    expect((await call(searchTool, { zoek: "Ensch" })).aantal).toBe(1);
  });
});

describe("21: missing contact data", () => {
  test("no empty lines", () => {
    expect(addresses([{ adresType: "Bezoekadres" }, { adresType: "Postadres", postbus: "1" }])).toEqual({ postadres: "Postbus 1" });
  });

  test("a body without any is said to have none", async () => {
    const out = await call(organisationTool, { organisatie: "gm0344" });
    expect(notes(out)).toContain("Het register heeft geen contactgegevens");
  });
});

describe("23: a match on subdomains only", () => {
  test("is said", async () => {
    const out = await call(organisationTool, { organisatie: "rivm.nl" });
    expect(notes(out)).toContain("subdomein");
  });
});

describe("18 and 24: renames registered after the seed", () => {
  const renames = Array.from({ length: 7 }, (_, i) => event(`gemeente/wzg_95${i}`, "Toestandswijziging", "2026-12-01", { invalidated: [`hv_95${i}`], used: ["gm0153"] }));
  const old: Route = (url, c) => {
    const hv = /historische-versies\/.*(hv_95\d)$/.exec(at(url))?.[1];
    return hv === undefined ? route(url, c) : json({ uri: hv, label: `gemeente Oud ${hv}`, einddatumHV: "2026-11-30", specializationOf: `${ID}gemeente/gm0153` });
  };

  test("each gets its earlier name", async () => {
    const out = await call(changesTool, { van: "2026-12-01", tot: "2026-12-01", type: "gemeente" }, { route: registered(renames, old) });
    expect(out.wijzigingen.filter((w) => String(w.voor).startsWith("gemeente Oud"))).toHaveLength(7);
  });

  test("an earlier name the register does not have is said", async () => {
    const lost: Route = (url, c) => (at(url).includes("historische-versies") ? notFound() : registered(renames.slice(0, 1))(url, c));
    const out = await call(changesTool, { van: "2026-12-01", tot: "2026-12-01", type: "gemeente" }, { route: lost });
    expect(out.wijzigingen[0]?.opmerking).toBe("Het register geeft de eerdere naam niet.");
  });
});

describe("25: many new events", () => {
  const others = Array.from({ length: 25 }, (_, i) => event(`so/wzg_98${100 + i}`, "Oprichting", "2026-12-01", { generated: [`so${8000 + i}`] }));
  const ours = event("gemeente/wzg_94", "Uitbreiding", "2026-12-01", { used: ["gm0153"] });

  test("the asked type is fetched first", async () => {
    const out = await call(changesTool, { type: "gemeente", van: "2026-12-01", tot: "2026-12-01" }, { route: registered([...others, ours]) });
    expect(out.wijzigingen).toHaveLength(1);
  });

  test("no event is not claimed while some were not fetched", async () => {
    const out = await call(changesTool, { soort: "splitsing", van: "2026-12-01" }, { route: registered(others) });
    expect(out.aantal).toBe(0);
    expect(notes(out)).toContain("niet alle");
  });
});

describe("19: an announced event the register no longer has", () => {
  test("is dropped with a note", async () => {
    const out = await call(changesTool, { van: "2027", tot: "2027" }, { route: withAnswers({ [MERGER]: notFound }) });
    expect(out.wijzigingen.map((w) => w.soort)).not.toContain("Uitbreiding");
    expect(notes(out)).toContain("niet meer in het register");
    expect(paths().some((p) => p.endsWith("wzg_35247683"))).toBe(true);
  });
});
