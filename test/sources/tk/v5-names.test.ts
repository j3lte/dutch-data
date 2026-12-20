/** The v5 name checker (scripts/tk-v5-fields.ts) against the recorded v5 $metadata. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkUrl, parseMetadata } from "../../../scripts/tk-v5-fields.ts";

const BASE = "https://gegevensmagazijn.tweedekamer.nl/OData/v5";
const schema = parseMetadata(readFileSync(new URL("fixtures/v5-metadata.xml", import.meta.url), "utf8"));
const GUID = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
const q = (path: string): string => `${BASE}/${path}`;
/** The query string the source builds: values through encodeURIComponent, `+` is a plus. */
function url(set: string, params: Record<string, string>): string {
  const parts = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
  return q(`${set}?${parts.join("&")}`);
}

describe("parseMetadata", () => {
  test("types, navigations and case-insensitive sets", () => {
    expect(schema.sets.get("persooncontactinformatie")).toBe("PersoonContactInformatie");
    expect(schema.types.get("Zaak")?.props.has("Titel")).toBe(true);
    expect(schema.types.get("Zaak")?.navs.get("ZaakActor")).toBe("ZaakActor");
  });
});

const OK: [string, string][] = [
  ["select", url("Zaak", { $select: "Titel,Soort" })],
  ["document resource", q(`Document(${GUID})/Resource`)],
  ["key as segment", q(`Document/${GUID}/resource`)],
  ["count", q("Zaak/$count")],
  ["nav segment", q(`Zaak(${GUID})/ZaakActor`)],
  ["contact set, type spelling", url("PersoonContactInformatie", { $select: "Soort" })],
  ["contact set, set spelling", url("PersoonContactinformatie", { $select: "Soort" })],
  ["lambda", url("Zaak", { $filter: "ZaakActor/any(a: a/Rol eq 'Indiener')" })],
  ["apply", url("Stemming", { $apply: "groupby((FractieNaam),aggregate($count as n))" })],
  ["3-level expand", url("Zaak", { $expand: "Besluit($select=Soort;$expand=Stemming($select=FractieNaam,Fractie_Id;$expand=Fractie($select=Afkorting)))" })],
  ["plus and spaces in a literal", url("Zaak", { $filter: "Titel eq 'a+b c'" })],
  ["other base is not checked", "https://example.org/OData/v5/Nope?$select=X"],
];

const BAD: [string, string, string][] = [
  ["v4 select", url("Zaak", { $select: "GestartOp" }), "Zaak.GestartOp ($select)"],
  ["v4 filter", url("Besluit", { $filter: "StemmingsSoort eq 'Hoofdelijk'" }), "Besluit.StemmingsSoort ($filter)"],
  ["v4 expand select", url("Zaak", { $expand: "ZaakActor($select=ActorFractie)" }), "ZaakActor.ActorFractie ($select)"],
  ["v4 nav", url("Activiteit", { $expand: "Voortouwcommissie" }), "Activiteit.Voortouwcommissie ($expand)"],
  ["3-level expand, bad leaf", url("Zaak", { $expand: "Besluit($select=Soort;$expand=Stemming($select=ActorFractie;$expand=Fractie($select=Afkorting)))" }), "Stemming.ActorFractie ($select)"],
  ["lambda", url("Zaak", { $filter: "ZaakActor/any(a: a/Relatie eq 'Indiener')" }), "ZaakActor.Relatie ($filter)"],
  ["unknown set", q("Foo?$top=1"), "unknown entity set Foo"],
  ["unknown nav segment", q(`Zaak(${GUID})/Nope`), "Zaak.Nope (path)"],
];

describe("checkUrl", () => {
  test.each(OK)("passes: %s", (_n, u) => {
    expect(checkUrl(u, schema, BASE)).toEqual([]);
  });
  test.each(BAD)("flags: %s", (_n, u, problem) => {
    expect(checkUrl(u, schema, BASE)).toEqual([problem]);
  });
  test("dedupes within a URL", () => {
    expect(checkUrl(url("Zaak", { $select: "Nope", $orderby: "Nope" }), schema, BASE)).toEqual(["Zaak.Nope ($select)", "Zaak.Nope ($orderby)"]);
    expect(checkUrl(url("Zaak", { $filter: "Nope eq 1 or Nope eq 2" }), schema, BASE)).toEqual(["Zaak.Nope ($filter)"]);
  });
});
