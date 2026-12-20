/** Name references in OData query options (src/lib/odata-names.ts), against a tiny hand-made schema. */
import { describe, expect, test } from "bun:test";
import { odataNameRefs, type NavResolver } from "../../src/lib/odata-names.ts";

const NAVS: Record<string, Record<string, string>> = {
  Zaak: { ZaakActor: "ZaakActor", Besluit: "Besluit" },
  ZaakActor: { Persoon: "Persoon" },
  Besluit: { Stemming: "Stemming" },
  Stemming: { Fractie: "Fractie" },
};
const nav: NavResolver = (entity, name) => NAVS[entity]?.[name];

/** `Entity.name (option)` per reference, in order. */
function refs(entity: string, options: Record<string, string | undefined>): string[] {
  return odataNameRefs(entity, options, nav).map((r) => `${r.entity}.${r.name} (${r.option})`);
}

const CASES: { name: string; entity: string; options: Record<string, string>; expected: string[] }[] = [
  { name: "select list", entity: "Zaak", options: { $select: "Titel,Soort, Datum" }, expected: ["Zaak.Titel ($select)", "Zaak.Soort ($select)", "Zaak.Datum ($select)"] },
  { name: "select nav path", entity: "Zaak", options: { $select: "ZaakActor/Naam" }, expected: ["Zaak.ZaakActor ($select)", "ZaakActor.Naam ($select)"] },
  { name: "select star and $top are ignored", entity: "Zaak", options: { $select: "*", $top: "5" }, expected: [] },
  { name: "orderby with directions", entity: "Zaak", options: { $orderby: "Datum desc,Titel asc,Nummer" }, expected: ["Zaak.Datum ($orderby)", "Zaak.Titel ($orderby)", "Zaak.Nummer ($orderby)"] },
  {
    name: "filter skips keywords, numbers, guids, dates, functions",
    entity: "Zaak",
    options: {
      $filter:
        "Soort eq 'Motie' and not (Afgedaan eq true) and Datum ge 2026-12-01T00:00:00+01:00 and Termijn lt 2026-12-01T00:00:00Z and Id eq 3fa85f64-5717-4562-b3fc-2c963f66afa6 and Ondernummer in (1,2) and year(Datum) eq 2026 and Verwijderd eq null",
    },
    expected: ["Zaak.Soort ($filter)", "Zaak.Afgedaan ($filter)", "Zaak.Datum ($filter)", "Zaak.Termijn ($filter)", "Zaak.Id ($filter)", "Zaak.Ondernummer ($filter)", "Zaak.Datum ($filter)", "Zaak.Verwijderd ($filter)"],
  },
  {
    name: "functions with property arguments",
    entity: "Zaak",
    options: { $filter: "contains(tolower(Titel),'x') and startswith(Nummer,'2') and length(Alias) gt 3" },
    expected: ["Zaak.Titel ($filter)", "Zaak.Nummer ($filter)", "Zaak.Alias ($filter)"],
  },
  {
    name: "string literal with eq, comma, parens and apostrophe",
    entity: "Zaak",
    options: { $filter: "Titel eq 'O''Brien, (x) eq y' and Soort eq 'a'" },
    expected: ["Zaak.Titel ($filter)", "Zaak.Soort ($filter)"],
  },
  { name: "filter path through a nav", entity: "Zaak", options: { $filter: "ZaakActor/Naam eq 'x'" }, expected: ["Zaak.ZaakActor ($filter)", "ZaakActor.Naam ($filter)"] },
  { name: "nav/$count", entity: "Zaak", options: { $filter: "ZaakActor/$count gt 1" }, expected: ["Zaak.ZaakActor ($filter)"] },
  { name: "lambda binds its variable", entity: "Zaak", options: { $filter: "ZaakActor/any(a: a/Rol eq 'Indiener')" }, expected: ["Zaak.ZaakActor ($filter)", "ZaakActor.Rol ($filter)"] },
  {
    name: "nested lambdas, outer name inside",
    entity: "Zaak",
    options: { $filter: "ZaakActor/any(a: a/Persoon/any(p: p/Achternaam eq 'x') and Soort eq 'y') and Titel ne null" },
    expected: ["Zaak.ZaakActor ($filter)", "ZaakActor.Persoon ($filter)", "Persoon.Achternaam ($filter)", "Zaak.Soort ($filter)", "Zaak.Titel ($filter)"],
  },
  { name: "any() without arguments", entity: "Zaak", options: { $filter: "ZaakActor/any() and Besluit/all(b: b/Soort eq 'x')" }, expected: ["Zaak.ZaakActor ($filter)", "Zaak.Besluit ($filter)", "Besluit.Soort ($filter)"] },
  { name: "unknown nav stops the path", entity: "Zaak", options: { $filter: "Nope/Deeper eq 1" }, expected: ["Zaak.Nope ($filter)"] },
  { name: "lambda over an unknown nav reports only the nav", entity: "Zaak", options: { $filter: "Nope/any(n: n/Rol eq 1)" }, expected: ["Zaak.Nope ($filter)"] },
  {
    name: "expand with nested options, levels deep",
    entity: "Zaak",
    options: { $expand: "Besluit($select=Soort;$filter=Titel eq 'a;b,c';$top=10;$expand=Stemming($select=Naam;$expand=Fractie($select=Afkorting))),ZaakActor" },
    expected: [
      "Zaak.Besluit ($expand)",
      "Besluit.Soort ($select)",
      "Besluit.Titel ($filter)",
      "Besluit.Stemming ($expand)",
      "Stemming.Naam ($select)",
      "Stemming.Fractie ($expand)",
      "Fractie.Afkorting ($select)",
      "Zaak.ZaakActor ($expand)",
    ],
  },
  { name: "expand of an unknown nav skips its options", entity: "Zaak", options: { $expand: "Nope($select=Whatever)" }, expected: ["Zaak.Nope ($expand)"] },
  { name: "expand path and orderby inside", entity: "Zaak", options: { $expand: "ZaakActor/Persoon($orderby=Achternaam desc)" }, expected: ["Zaak.ZaakActor ($expand)", "ZaakActor.Persoon ($expand)", "Persoon.Achternaam ($orderby)"] },
  {
    name: "apply: filter, groupby, aggregate",
    entity: "Stemming",
    options: { $apply: "filter(Soort eq 'Voor')/groupby((FractieNaam,Fractie/Afkorting),aggregate($count as n))" },
    expected: ["Stemming.Soort ($apply)", "Stemming.FractieNaam ($apply)", "Stemming.Fractie ($apply)", "Fractie.Afkorting ($apply)"],
  },
  { name: "apply: aggregated property, alias ignored", entity: "Stemming", options: { $apply: "groupby((Soort),aggregate(Aantal with sum as total))" }, expected: ["Stemming.Soort ($apply)", "Stemming.Aantal ($apply)"] },
];

describe("odataNameRefs", () => {
  test("after a groupby, $orderby and $filter name aliases and are not checked", () => {
    expect(refs("Stemming", { $apply: "groupby((Soort),aggregate($count as n))", $orderby: "n desc" })).toEqual(["Stemming.Soort ($apply)"]);
  });
  test.each(CASES)("$name", ({ entity, options, expected }) => {
    expect(refs(entity, options)).toEqual(expected);
  });
  test("undefined option values are skipped", () => {
    expect(refs("Zaak", { $select: undefined })).toEqual([]);
  });
});
