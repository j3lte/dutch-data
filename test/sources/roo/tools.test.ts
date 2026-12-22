import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { ToolDef } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/roo/index.ts";
import { row as searchRow } from "../../../src/sources/roo/search.ts";
import { changesTool, organisationTool, searchTool } from "../../../src/sources/roo/tools.ts";
import { PEOPLE } from "../../fixtures/roo/register.ts";
import { json, testSession, text, type Route, type TestSession } from "../../support/effect.ts";
import { NEW_EVENT, onDay, route } from "./fake.ts";

let session: TestSession | undefined;

async function reset(): Promise<void> {
  await session?.dispose();
  session = undefined;
}

afterEach(reset);

type Row = Record<string, unknown>;
type Out = Record<string, unknown> & {
  codes: Row;
  organisaties: Row[];
  wijzigingen: Row[];
  opmerkingen?: string[];
  domeinen: Row[];
  regelingen: Row[];
};

function open(r: Route = route): TestSession {
  session ??= testSession({ route: r, clock: "test" });
  return session;
}

function decode(tool: ToolDef, input: unknown): never {
  return Schema.decodeUnknownSync(tool.parameters as unknown as Schema.Codec<unknown>)(input) as never;
}

function call(tool: ToolDef, input: unknown, r?: Route): Promise<Out> {
  return open(r).run(onDay(tool.handler(decode(tool, input)) as Effect.Effect<Out, never, never>));
}

async function fails(tool: ToolDef, input: unknown, r?: Route): Promise<string> {
  const flipped = Effect.flip(tool.handler(decode(tool, input))) as unknown as Effect.Effect<{ _tag: string; message: string; hint?: string }, never, never>;
  const error = await open(r).run(onDay(flipped));
  return `${error._tag}: ${error.message} ${error.hint ?? ""}`;
}

function paths(): string[] {
  return open().world.calls.map((c) => decodeURIComponent(new URL(c.url).pathname + new URL(c.url).search).replace("/v1/", "").replaceAll("https://identifier.overheid.nl/tooi/id/", ""));
}

function notes(out: Out): string {
  return (out.opmerkingen ?? []).join(" ");
}

function row(out: Out, code: string): Row | undefined {
  return out.organisaties.find((o) => o.code === code);
}

describe("roo source", () => {
  test("id, licence, three read-only tools with a compact description", () => {
    expect(source.id).toBe("roo");
    expect(source.tools.map((t) => t.name)).toEqual(["roo_organisation", "roo_search", "roo_changes"]);
    for (const t of source.tools) expect(t.readOnly).toBe(true);
  });

  test("only GET: the register's API also takes a POST with changes, and nothing here can reach it", () => {
    const dir = join(import.meta.dir, "../../../src/sources/roo");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      // no method and no request body anywhere (up.text sends a GET unless told otherwise)
      const code = readFileSync(join(dir, file), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      expect(code).not.toMatch(/\bPOST\b|\bmethod\b|[{,]\s*(body|json|form)\s*:/);
    }
  });
});

describe("roo_organisation", () => {
  test("a gemeente by name: codes, province, contact, page and source", async () => {
    const out = await call(organisationTool, { organisatie: "Enschede" });
    expect(out).toMatchObject({
      naam: "gemeente Enschede",
      soort: "gemeente",
      status: "bestaat",
      provincie: "Overijssel",
      telefoon: "14 053",
      email: "postbus20@enschede.nl",
      website: "https://www.enschede.nl",
      bezoekadres: "Hengelosestraat 51, 7514 AD ENSCHEDE",
      postadres: "Postbus 20, 7500 AA ENSCHEDE",
      bron: "https://organisaties.overheid.nl/25100/Gemeente_Enschede/",
      register: "Register van Overheidsorganisaties (Logius), publiek domein",
    });
    expect(out.codes).toEqual({ code: "gm0153", kvk: "08215195", oin: "00000001001589623000", rsin: "001589623", systeemId: "25100" });
    // name from the seed's list: record, codes, contact, address
    expect(paths().toSorted()).toEqual(["overheidsorganisaties/gemeente/gm0153", "overheidsorganisaties/gemeente/gm0153/adressen", "overheidsorganisaties/gemeente/gm0153/contact", "overheidsorganisaties/gemeente/gm0153/identificatie"]);
    expect(out.beschrijving).toBeUndefined();
    expect(open().world.calls.every((c) => c.method === "GET")).toBe(true);
  });

  test("no people: none of the invented names, addresses or numbers in the answer", async () => {
    const out = await call(organisationTool, { organisatie: "gm0153", onderdelen: ["regelingen", "woo", "classificaties", "domeinen", "beschrijving"] });
    const answer = JSON.stringify(out);
    for (const person of PEOPLE) expect(answer).not.toContain(person);
    expect(answer).not.toContain("verzonnen");
    expect(paths().some((p) => p.includes("domeinnaamregistratie"))).toBe(false);
  });

  test("no people in the cache file either", async () => {
    await call(organisationTool, { organisatie: "gm0153", onderdelen: ["regelingen", "woo", "classificaties", "domeinen", "beschrijving"] });
    const dir = open().world.cacheDir;
    const stored = readdirSync(dir).map((f) => readFileSync(join(dir, f), "latin1")).join("");
    expect(stored).toContain("postbus20@enschede.nl");
    for (const person of PEOPLE) expect(stored).not.toContain(person);
  });

  test("the body's own description only when asked, without addresses or numbers", async () => {
    const out = await call(organisationTool, { organisatie: "gm0153", onderdelen: ["beschrijving"] });
    expect(out.beschrijving).toBe("De gemeenteraad is het hoogste bestuursorgaan. Vragen? Mail [e-mail] of bel [telefoon].");
    expect(JSON.stringify(Schema.toJsonSchemaDocument(organisationTool.parameters).schema)).toContain("body's own text");
  });

  test("by KvK number: the codes come with the search, not asked twice", async () => {
    await call(organisationTool, { organisatie: "KvK 08215195" });
    expect(paths()).toHaveLength(4);
    expect(paths().filter((p) => p.includes("identificatie"))).toEqual(["overheidsorganisaties/identificatie?kvkNummer=08215195"]);
  });

  test("a name the seed's list lacks is looked for in the live list", async () => {
    const out = await call(organisationTool, { organisatie: "Regeling Nieuwe Utrechtse Werken" });
    expect(out.status).toBe("opgeheven");
    expect(paths()).toContain("overheidsorganisaties");
  });

  test("part of a name: says that the register has no body of that name, and what this is", async () => {
    const out = await call(organisationTool, { organisatie: "Belastingdienst" });
    expect(notes(out)).toContain('Het register kent geen organisatie met de naam "Belastingdienst"');
    expect(notes(out)).toContain("Directoraat-generaal Belastingdienst (oorg10104)");
  });

  test("onderdelen: joint arrangements, Woo index, classifications and domains", async () => {
    const out = await call(organisationTool, { organisatie: "gm0153", onderdelen: ["regelingen", "woo", "classificaties", "domeinen"] });
    expect(out.regelingen).toEqual([
      { naam: "Centrumregeling Enschede – Losser", orgaan: null },
      { naam: "Gemeenschappelijke regeling Omgevingsdienst Twente", orgaan: "Omgevingsdienst Twente (so0892)" },
    ]);
    expect(out.woo).toMatchObject({ verzoek: "https://www.enschede.nl/woo-verzoek", index: [{ categorie: "Agenda’s en besluitenlijsten bestuurscolleges" }, { categorie: "Raadsstukken" }] });
    expect(out.classificaties).toEqual([{ type: "WNT-instelling", sinds: "2018-01-01" }, { type: "Woo", sinds: "2022-05-01" }]);
    expect(out.domeinen).toHaveLength(3);
  });

  test("a cut list says so", async () => {
    const out = await call(organisationTool, { organisatie: "gm0153", onderdelen: ["domeinen"], max: 1 });
    expect(out.domeinen).toHaveLength(1);
    expect(notes(out)).toContain("1 van 3 domeinen");
  });

  test("a former gemeente is opgeheven, with the date and what became of it, and no contact details", async () => {
    const out = await call(organisationTool, { organisatie: "'s-Graveland" });
    expect(out).toMatchObject({ naam: "gemeente 's-Graveland", status: "opgeheven", tot: "2001-12-31" });
    expect(String(out.melding)).toContain("bestaat niet meer");
    expect(out.telefoon).toBeUndefined();
    // no identification record, so no page of its own to link
    expect(out.bron).toBe("https://organisaties.overheid.nl");
    expect(notes(out)).toContain("geen directe paginalink");
    expect(out.wijzigingen).toEqual([expect.objectContaining({ datum: "2002-01-01", soort: "Samenvoeging", na: "gemeente Wijdemeren (gm1696)" })]);
    expect(paths().some((p) => p.endsWith("/contact"))).toBe(false);
  });

  test("the record has no end date but the change events do: still opgeheven", async () => {
    // the fixture's record of Brielle carries no einddatum
    const out = await call(organisationTool, { organisatie: "Brielle" });
    expect(out).toMatchObject({ status: "opgeheven", tot: "2022-12-31" });
    expect(out.telefoon).toBeUndefined();
  });

  test("a gemeente that ends next year still exists, until that date", async () => {
    const out = await call(organisationTool, { organisatie: "Wijdemeren" });
    expect(out).toMatchObject({ status: "bestaat", tot: "2026-12-31" });
    expect(String(out.melding)).toContain("2026-12-31");
    expect(out.wijzigingen[0]).toMatchObject({ datum: "2027-01-01", na: "gemeente Hilversum (gm0402)" });
  });

  test("two of the name: both listed with their codes and whether they exist", async () => {
    const out = await call(organisationTool, { organisatie: "Bergen" });
    expect(out.organisaties.map((o) => [o.code, o.naam, o.status])).toEqual([
      ["gm0373", "gemeente Bergen (NH)", "bestaat"],
      ["gm0893", "gemeente Bergen (LI)", "bestaat"],
    ]);
    expect(paths()).toEqual(["overheidsorganisaties/classificaties?actief=true"]);
  });

  test("a former one among two of a name is shown as opgeheven", async () => {
    const out = await call(organisationTool, { organisatie: "KGG" });
    expect(out).toMatchObject({ status: "opgeheven", tot: "2026-02-22" });
  });

  test.each([
    ["00000001001589623000", "identificatie?oin=00000001001589623000"],
    ["KvK 08215195", "identificatie?kvkNummer=08215195"],
    ["001589623", "identificatie?rsin=001589623"],
    ["enschede.nl", "domein?domein=enschede.nl"],
    ["https://www.enschede.nl/", "domein?domein=enschede.nl"],
  ])("%s", async (organisatie, path) => {
    const out = await call(organisationTool, { organisatie });
    expect(out.naam).toBe("gemeente Enschede");
    expect(paths()).toContain(`overheidsorganisaties/${path}`);
  });

  test("a domain of one organisation with only subdomains still finds it; of two, both are listed", async () => {
    expect((await call(organisationTool, { organisatie: "rivm.nl" })).naam).toBe("Rijksinstituut voor Volksgezondheid en Milieu");
    const two = await call(organisationTool, { organisatie: "overheid.nl" });
    expect(two.organisaties.map((o) => o.code)).toEqual(["mnre1034", "gm0153"]);
  });

  test.each([
    ["Enschde", /ToolInputError: .*Enschde.*gemeente Enschede \(gm0153\)/],
    ["ODRUU", /ToolInputError: .*full name/],
    ["zzzzqqq", /ToolInputError: .*zzzzqqq.*roo_search/],
    ["gm9999", /ToolInputError: .*gm9999/],
    ["12345678", /ToolInputError: .*KvK.*12345678/],
    ["nietbestaand.nl", /ToolInputError: .*nietbestaand\.nl/],
  ])("unknown: %s", async (organisatie, message) => {
    expect(await fails(organisationTool, { organisatie })).toMatch(message);
  });

  test("an unknown onderdeel is refused by the schema", () => {
    expect(() => decode(organisationTool, { organisatie: "x", onderdelen: ["mensen"] })).toThrow();
  });
});

describe("roo_search", () => {
  test("current gemeenten by default: no former ones, and the count says how many", async () => {
    const out = await call(searchTool, { soort: "gemeente", max: 100 });
    expect(out.aantal).toBe(12);
    expect(row(out, "gm0390")).toBeUndefined();
    expect(row(out, "gm0457")).toBeUndefined();
    expect(row(out, "gm0501")).toBeUndefined();
    expect(row(out, "gm1696")).toMatchObject({ status: "bestaat", tot: "2026-12-31" });
    expect(notes(out)).toContain("opgeheven");
    expect(paths()).toEqual(["overheidsorganisaties", "overheidsorganisaties/classificaties?actief=true"]);
  });

  test("former ones when asked, each with its last day", async () => {
    const out = await call(searchTool, { soort: "gemeente", status: "opgeheven" });
    expect(out.organisaties.map((o) => o.status)).toEqual(Array(5).fill("opgeheven"));
    expect(row(out, "gm0390")).toMatchObject({ tot: "2001-12-31" });
  });

  test("a body without a classification is checked before it is shown", async () => {
    const out = await call(searchTool, { zoek: "Commissie Zonder" });
    // in the seed as existing, but the detail route has the last word
    expect(row(out, "oorg10003")).toMatchObject({ status: "bestaat" });
    expect(paths()).toContain("overheidsorganisaties/oorg/oorg10003");
  });

  test("a body unknown to the seed that has ended is not shown as existing", async () => {
    const out = await call(searchTool, { zoek: "Utrecht", soort: "samenwerkingsorganisatie" });
    expect(row(out, "so9999")).toBeUndefined();
    expect(row(out, "so0697")).toMatchObject({ status: "bestaat" });
    expect(out.aantal).toBe(1);
  });

  test("a cut list says so", async () => {
    const out = await call(searchTool, { soort: "gemeente", max: 3 });
    expect(out.organisaties).toHaveLength(3);
    expect(out.aantal).toBe(12);
    expect(notes(out)).toContain("3 van 12");
  });

  test("more new bodies than are checked: the rest is said to be unchecked", async () => {
    const added = Array.from({ length: 25 }, (_, i) => ({ label: `Nieuw Orgaan ${i + 10}`, type: "x", uri: `https://identifier.overheid.nl/tooi/id/oorg/oorg80${i + 10}` }));
    const more: Route = (url, c) => {
      if (url.pathname === "/v1/overheidsorganisaties") return json(added);
      const added1 = added.find((o) => decodeURIComponent(url.pathname).endsWith(o.uri));
      return added1 === undefined ? route(url, c) : json(added1);
    };
    const out = await call(searchTool, { zoek: "Nieuw Orgaan" }, more);
    expect(out.organisaties.filter((o) => o.status === "onbekend")).toHaveLength(5);
    expect(notes(out)).toContain("5 organisaties is niet gecontroleerd");
    const former = await call(searchTool, { zoek: "Nieuw Orgaan", status: "opgeheven" }, more);
    expect(notes(former)).toContain("niet gecontroleerd");
  });

  test("gemeenten in a province, from CBS's gebiedsindeling", async () => {
    const out = await call(searchTool, { provincie: "Utrecht" });
    expect(out.organisaties.map((o) => o.code)).toEqual(["gm0307", "gm0344"]);
  });

  test("a province only goes with gemeenten and provincies", async () => {
    expect(await fails(searchTool, { soort: "zbo", provincie: "Utrecht" })).toMatch(/ToolInputError: .*gemeente/);
  });

  test("by classification", async () => {
    const out = await call(searchTool, { onder: "WNT" });
    expect(out.organisaties.map((o) => o.code).toSorted()).toEqual(["gm0153", "zb000068"]);
  });

  test("no match is said as such, with the nearest names", async () => {
    const out = await call(searchTool, { zoek: "Enschde" });
    expect(out.aantal).toBe(0);
    expect(notes(out)).toContain("gemeente Enschede (gm0153)");
  });
});

describe("a former body without a known last day", () => {
  test("says so instead of null", () => {
    const org = { code: "ws0001", type: "waterschap", naam: "waterschap X" } as const;
    expect(searchRow(org, { status: "opgeheven" }).tot).toBe("datum niet in het register");
    expect(searchRow(org, { status: "bestaat" }).tot).toBeNull();
  });
});

describe("roo_changes", () => {
  test("gemeenten that change on 1 January 2027", async () => {
    const out = await call(changesTool, { type: "gemeente", van: "2027-01-01", tot: "2027-01-01" });
    expect(out.aantal).toBe(2);
    expect(out.wijzigingen).toContainEqual(expect.objectContaining({
      datum: "2027-01-01",
      soort: "Uitbreiding",
      voor: "gemeente Wijdemeren (gm1696); gemeente Hilversum (gm0402)",
      na: "gemeente Hilversum (gm0402)",
      toekomstig: true,
    }));
    // future events are asked again
    expect(paths()).toContain("wijzigingsgebeurtenissen/gemeente/wzg_35247683");
  });

  test("what became of Weesp: date, successor and legal basis", async () => {
    const out = await call(changesTool, { organisatie: "Weesp" });
    expect(out.wijzigingen).toEqual([
      expect.objectContaining({ datum: "2022-03-24", voor: "gemeente Weesp (gm0457); gemeente Amsterdam (gm0363)", na: "gemeente Amsterdam (gm0363)", grondslag: "https://zoek.officielebekendmakingen.nl/stb-2021-296.html" }),
    ]);
    expect(out.organisatie).toMatchObject({ code: "gm0457", status: "opgeheven" });
  });

  test("a merger into a new gemeente", async () => {
    const out = await call(changesTool, { organisatie: "Voorne aan Zee" });
    expect(out.wijzigingen).toEqual([
      expect.objectContaining({ datum: "2023-01-01", soort: "Samenvoeging", voor: "gemeente Brielle (gm0501); gemeente Hellevoetsluis (gm0530); gemeente Westvoorne (gm0614)", na: "gemeente Voorne aan Zee (gm1992)", toekomstig: false }),
    ]);
  });

  test("an abolition has no successor and a founding no predecessor, and that is said", async () => {
    const out = await call(changesTool, { van: "2027-01-01", tot: "2027-01-01", soort: "opheffing" });
    expect(out.wijzigingen[0]?.na).toBe("geen opvolger geregistreerd");
    const born = await call(changesTool, { van: "2026-12-01", tot: "2026-12-01", soort: "oprichting" });
    expect(born.wijzigingen[0]?.voor).toBe("nieuw");
  });

  test("an event registered after the seed is fetched", async () => {
    const out = await call(changesTool, { van: "2026-12-01", tot: "2026-12-01" });
    expect(out.wijzigingen).toContainEqual(expect.objectContaining({ soort: "Oprichting", na: "Regeling Nieuwe Utrechtse Werken (so9999)" }));
    expect(paths()).toContain(NEW_EVENT.uri.replace("https://identifier.overheid.nl/tooi/id/", "wijzigingsgebeurtenissen/"));
  });

  test("an event the register withdrew is not told", async () => {
    const without: Route = (url, c) => (url.pathname === "/v1/wijzigingsgebeurtenissen" ? json([{ uri: NEW_EVENT.uri }]) : route(url, c));
    const out = await call(changesTool, { organisatie: "Voorne aan Zee" }, without);
    expect(out.wijzigingen).toEqual([]);
    expect(notes(out)).toContain("geen wijzigingsgebeurtenis");
  });

  test("a state change registered after the seed: the old name is asked", async () => {
    const id = "https://identifier.overheid.nl/tooi/id/gemeente/";
    const event = { uri: `${id}wzg_99000002`, type: "https://identifier.overheid.nl/tooi/def/ont/Toestandswijziging", tijdstipWijziging: "2026-12-01T00:00:00+01:00", invalidated: [`${id}hv_99000002`], used: [`${id}gm0153`] };
    const renamed: Route = (url, c) => {
      const path = decodeURIComponent(url.pathname);
      if (path === "/v1/wijzigingsgebeurtenissen") return json([{ uri: event.uri }]);
      if (path.endsWith("/wzg_99000002")) return json(event);
      if (path.includes("/historische-versies/") && path.endsWith("hv_99000002")) return json({ uri: `${id}hv_99000002`, label: "gemeente Eschede", einddatumHV: "2026-11-30", specializationOf: `${id}gm0153` });
      return route(url, c);
    };
    const out = await call(changesTool, { van: "2026-12-01" }, renamed);
    expect(out.wijzigingen).toEqual([expect.objectContaining({ soort: "Toestandswijziging", voor: "gemeente Eschede (gm0153)", na: "gemeente Enschede (gm0153)", opmerking: null })]);
  });

  test("a cut list says so", async () => {
    const out = await call(changesTool, { type: "gemeente", max: 2 });
    expect(out.wijzigingen).toHaveLength(2);
    expect(notes(out)).toMatch(/2 van \d{3}/);
  });

  test("two of a name: asked which", async () => {
    expect(await fails(changesTool, { organisatie: "Bergen" })).toMatch(/ToolInputError: .*gm0373.*gm0893/);
  });

  test.each([
    [{ van: "2027-13-01" }],
    [{ tot: "volgend jaar" }],
  ])("a date that is none: %o", (input) => {
    expect(() => decode(changesTool, input)).toThrow();
  });

  test("van after tot", async () => {
    expect(await fails(changesTool, { van: "2027", tot: "2026" })).toMatch(/ToolInputError/);
  });
});

describe("outages", () => {
  const down: Route = () => json({ message: "x" }, 503);
  const html: Route = () => text("<!DOCTYPE html><html>Onderhoud</html>", 200, "text/html");
  const empty: Route = () => json([]);
  const calls = [
    [organisationTool, { organisatie: "Enschede" }],
    [searchTool, { soort: "gemeente" }],
    [changesTool, { organisatie: "Weesp" }],
  ] as const;

  test.each([[0], [1], [2]])("503, HTML and an empty list each fail with their own message: tool %d", async (i) => {
    const [tool, input] = calls[i]!;
    expect(await fails(tool, input, down)).toMatch(/UpstreamError: .*503/);
    await reset();
    expect(await fails(tool, input, html)).toMatch(/UpstreamError: .*HTML/);
    await reset();
    expect(await fails(tool, input, empty)).toMatch(/UpstreamError: .*empty/);
  });
});
