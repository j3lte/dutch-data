import { describe, expect, test } from "bun:test";
import { buildCql, geoClause, isPersonRecord, isPersonRubriek, PERSON_LABELS, PERSON_RUBRIEKEN, PERSON_TITLES, soortValue, streetOf, type Filters } from "../../../src/sources/bekendmakingen/cql.ts";

const ALL_BLADEN =
  '(w.publicatienaam=="Gemeenteblad" OR w.publicatienaam=="Provinciaal blad" OR w.publicatienaam=="Waterschapsblad" OR w.publicatienaam=="Blad gemeenschappelijke regeling" OR w.publicatienaam=="Staatscourant" OR w.publicatienaam=="Staatsblad" OR w.publicatienaam=="Tractatenblad")';
const PLAIN = { privacy: false, sort: "none" } as const;

describe("buildCql: one clause per filter", () => {
  const cases: [string, Filters, string][] = [
    ["no filter: all seven bladen", {}, ALL_BLADEN],
    ["blad", { blad: "gemeenteblad" }, 'w.publicatienaam=="Gemeenteblad"'],
    ["blad gemeenschappelijkeregeling is the published name", { blad: "gemeenschappelijkeregeling" }, 'w.publicatienaam=="Blad gemeenschappelijke regeling"'],
    ["creator", { blad: "gemeenteblad", creator: "'s-Gravenhage" }, `w.publicatienaam=="Gemeenteblad" AND dt.creator=="'s-Gravenhage"`],
    ["organisatietype", { blad: "gemeenteblad", organisatietype: "gemeente" }, 'w.publicatienaam=="Gemeenteblad" AND w.organisatietype=="gemeente"'],
    ["soort", { blad: "gemeenteblad", soort: "omgevingsvergunning" }, 'w.publicatienaam=="Gemeenteblad" AND dt.type=="omgevingsvergunning"'],
    ["activiteit", { blad: "gemeenteblad", activiteit: "kappen" }, 'w.publicatienaam=="Gemeenteblad" AND w.activiteit=="kappen"'],
    ["van and tot", { blad: "staatscourant", van: "2026-01-01", tot: "2026-02-28" }, 'w.publicatienaam=="Staatscourant" AND dt.date>=2026-01-01 AND dt.date<=2026-02-28'],
    ["zoek: one clause per word, a phrase stays whole", { blad: "staatsblad", zoek: 'parkeren "blauwe zone"' }, 'w.publicatienaam=="Staatsblad" AND cql.textAndIndexes="parkeren" AND cql.textAndIndexes="blauwe zone"'],
    ["alleenTitel: words together, a phrase adjacent", { blad: "staatsblad", zoek: 'subsidieregeling "energie besparing"', alleenTitel: true }, 'w.publicatienaam=="Staatsblad" AND dt.title all "subsidieregeling" AND dt.title adj "energie besparing"'],
    ["alleenTitel with two words", { blad: "staatsblad", zoek: "wet open overheid", alleenTitel: true }, 'w.publicatienaam=="Staatsblad" AND dt.title all "wet open overheid"'],
    ["values are escaped: quote; a backslash becomes a space (the server has no escape for it)", { blad: "staatsblad", creator: 'A"B\\' }, 'w.publicatienaam=="Staatsblad" AND dt.creator=="A\\"B "'],
    ["a trailing backslash in zoek cannot reopen the string", { blad: "staatsblad", zoek: "x\\" }, 'w.publicatienaam=="Staatsblad" AND cql.textAndIndexes="x "'],
    ["backslash then quote: the quote stays escaped, the backslash is gone", { blad: "staatsblad", creator: 'a\\"b' }, 'w.publicatienaam=="Staatsblad" AND dt.creator=="a \\"b"'],
  ];
  test.each(cases)("%s", (_name, f, expected) => {
    expect(buildCql(f, PLAIN)).toBe(expected);
  });

  test("every filter together, in a fixed order", () => {
    const f: Filters = { zoek: "x", blad: "gemeenteblad", creator: "Utrecht", organisatietype: "gemeente", soort: "omgevingsvergunning", activiteit: "bouwen", van: "2026-12-01", tot: "2026-12-31" };
    expect(buildCql(f, PLAIN)).toBe(
      'w.publicatienaam=="Gemeenteblad" AND cql.textAndIndexes="x" AND dt.creator=="Utrecht" AND w.organisatietype=="gemeente" AND dt.type=="omgevingsvergunning" AND w.activiteit=="bouwen" AND dt.date>=2026-12-01 AND dt.date<=2026-12-31',
    );
  });
});

describe("buildCql: sort and privacy", () => {
  test("newest first is inside the CQL (the URL parameter is ignored by the server); relevance and counts have none", () => {
    expect(buildCql({ blad: "gemeenteblad" }, { privacy: false, sort: "datum" })).toBe('w.publicatienaam=="Gemeenteblad" sortBy dt.date/sort.descending');
    expect(buildCql({ blad: "gemeenteblad" }, { privacy: false, sort: "relevantie" })).toBe('w.publicatienaam=="Gemeenteblad"');
  });

  const NOTS =
    ' NOT dt.type=="uitschrijving basisregistratie personen"' +
    ' NOT dt.type=="ondercuratelestelling of handlichting"' +
    ' NOT dt.type=="faillissement, surseance van betaling of schuldsanering"' +
    ' NOT dt.type=="deurwaardersexploot of betekening Belastingdienst"' +
    ' NOT dt.type=="echtscheiding of ontbinding"' +
    ' NOT dt.type=="schuldeisers of vereffening nalatenschap"' +
    ' NOT dt.type=="ongewenstverklaring vreemdeling"' +
    ' NOT dt.type=="gerechtelijke oproeping belanghebbenden"' +
    ' NOT dt.type=="tuchtrechtelijke uitspraak"' +
    ' NOT dt.type=="oproeping onbetaalde boetes"' +
    ' NOT dt.type=="register beroepsbeoefenaren individuele gezondheidszorg"' +
    ' NOT dt.type adj "Gerechtelijke aankondigingen"' +
    ' NOT dt.type adj "Oproepingen"' +
    ' NOT dt.type adj "Tuchtrecht"' +
    ' NOT dt.type adj "Ongewenstverklaring vreemdelingen"' +
    ' NOT dt.type adj "Registermutaties | Register beroepsbeoefenaren individuele gezondheidszorg"' +
    ' NOT dt.title adj "gerechtelijke aankondiging"';

  test("item lists and counts leave the person rubrieken, the old labels and judicial-notice titles out, before the sort", () => {
    expect(buildCql({ blad: "gemeenteblad" }, { privacy: true, sort: "datum" })).toBe(`w.publicatienaam=="Gemeenteblad"${NOTS} sortBy dt.date/sort.descending`);
    expect(buildCql({ blad: "gemeenteblad" }, { privacy: true, sort: "none" })).toBe(`w.publicatienaam=="Gemeenteblad"${NOTS}`);
    expect(PERSON_RUBRIEKEN).toHaveLength(11);
    expect(PERSON_LABELS).toHaveLength(5);
    expect(PERSON_TITLES).toHaveLength(1);
  });

  test("without privacy there is no NOT (tests only)", () => {
    expect(buildCql({ blad: "gemeenteblad" }, PLAIN)).not.toContain("NOT");
  });

  test.each([
    "Gerechtelijke aankondigingen | Ontkenning vaderschap",
    "Gerechtelijke aankondigingen | Huwelijkse voorwaarden",
    "Gerechtelijke aankondigingen | Overige aankondigingen",
    "Gerechtelijke aankondigingen | Handlichtingen",
    "Oproepingen | Verkeersboetes",
    "Oproepingen | Schuldeisers",
    "oproeping onbetaalde boetes",
    "Ongewenstverklaring vreemdelingen",
    "Tuchtrecht | Uitspraken Veterinair Tuchtrecht",
    "Tuchtrecht | Uitspraken Medisch Tuchtrecht",
    "Registermutaties | Register beroepsbeoefenaren individuele gezondheidszorg",
  ])("old label %s is a person rubriek", (label) => {
    expect(isPersonRubriek(label)).toBe(true);
  });

  test("other old labels and rubrieken are not", () => {
    for (const t of ["Verkeersbesluiten", "Registermutaties | Handelsregister Kamer van Koophandel", "overige overheidsinformatie", "Vergunningen", "Erfgoedwet | Vervreemdingen"]) expect(isPersonRubriek(t)).toBe(false);
  });

  test("isPersonRecord: any of the types, or a judicial-notice title", () => {
    expect(isPersonRecord(["Gerechtelijke aankondigingen | Faillissementen, surseances en schuldsaneringen", "overige overheidsinformatie"], "x")).toBe(true);
    expect(isPersonRecord(["Verkeersbesluiten", "verkeersbesluit of -mededeling"], "Verkeersbesluit")).toBe(false);
    expect(isPersonRecord(["overige overheidsinformatie"], "gerechtelijke aankondiging | ontkenning vaderschap")).toBe(true);
    expect(isPersonRecord([], null)).toBe(false);
  });

  test("isPersonRubriek folds like verifyTerm: case, accents, spaces and punctuation", () => {
    expect(isPersonRubriek(" Echtscheiding of ontbinding ")).toBe(true);
    expect(isPersonRubriek("echtscheiding  of-ontbinding")).toBe(true);
    expect(isPersonRubriek("omgevingsvergunning")).toBe(false);
  });
});

describe("soortValue", () => {
  test.each([
    ["omgevingsvergunning", "omgevingsvergunning"],
    ["Evenementenvergunning", "evenementenvergunning"],
    ["verkeersbesluit", "verkeersbesluit of -mededeling"],
    ["Verordening", "algemeen verbindend voorschrift (verordening)"],
    [" andere vergunning ", "andere vergunning"],
  ])("%s", (input, expected) => {
    expect(soortValue(input)).toBe(expected);
  });
});

describe("geo clause", () => {
  const point = { lat: 52.0905, lon: 5.1205 };
  test("address: the point OR the street, a single word is a plain match", () => {
    expect(geoClause({ point, km: 0.5, street: { straat: "Oudegracht", woonplaats: "Utrecht" } })).toBe(
      '(w.locatiepunt within/etrs89 "52.0905 5.1205 0.5" OR (w.geometrielabel="Oudegracht" AND w.geometrielabel="Utrecht"))',
    );
  });
  test("a street of several words must stand together (adj)", () => {
    expect(geoClause({ point, km: 0.25, street: { straat: "Prins Bernhardlaan", woonplaats: "Den Haag" } })).toBe(
      '(w.locatiepunt within/etrs89 "52.0905 5.1205 0.25" OR (w.geometrielabel adj "Prins Bernhardlaan" AND w.geometrielabel adj "Den Haag"))',
    );
  });
  test("weg: the street only", () => {
    expect(geoClause({ km: 0.5, street: { straat: "Oudegracht", woonplaats: "Utrecht" } })).toBe('(w.geometrielabel="Oudegracht" AND w.geometrielabel="Utrecht")');
  });
  test("postcode: the point only", () => {
    expect(geoClause({ point, km: 1 })).toBe('w.locatiepunt within/etrs89 "52.0905 5.1205 1"');
  });
  test("it is one AND-clause of the whole query", () => {
    expect(buildCql({ blad: "gemeenteblad", soort: "omgevingsvergunning", geo: { point, km: 0.5 } }, PLAIN)).toBe(
      'w.publicatienaam=="Gemeenteblad" AND dt.type=="omgevingsvergunning" AND w.locatiepunt within/etrs89 "52.0905 5.1205 0.5"',
    );
  });
});

describe("streetOf: street and woonplaats out of a PDOK name", () => {
  test.each([
    ["Oudegracht 119, 3511AH Utrecht", { straat: "Oudegracht", woonplaats: "Utrecht" }],
    ["Prins Bernhardlaan 242, 2273BP Voorburg", { straat: "Prins Bernhardlaan", woonplaats: "Voorburg" }],
    ["Dam 1A, 1012JS Amsterdam", { straat: "Dam", woonplaats: "Amsterdam" }],
    ["Oudegracht, Utrecht", { straat: "Oudegracht", woonplaats: "Utrecht" }],
    ["Stationsstraat 12-3, 5611AB Eindhoven", { straat: "Stationsstraat", woonplaats: "Eindhoven" }],
    ["Utrecht", undefined],
  ])("%s", (naam, expected) => {
    expect(streetOf(naam)).toEqual(expected);
  });
});
