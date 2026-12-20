// The v4 → v5 rename map: its helper, and its agreement with the recorded v5 $metadata (so it cannot drift).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseMetadata } from "../../../scripts/tk-v5-fields.ts";
import { toV4Keys, V4_NAMES } from "../../../src/sources/tk/v4-names.ts";

const schema = parseMetadata(readFileSync(new URL("fixtures/v5-metadata.xml", import.meta.url), "utf8"));

describe("V4_NAMES against the v5 $metadata", () => {
  const cases: [string, string, string | null][] = [];
  for (const [entity, names] of Object.entries(V4_NAMES)) for (const [v4, v5] of Object.entries(names)) cases.push([entity, v4, v5]);

  test.each(cases)("%s.%s → %s", (entity, v4, v5) => {
    const type = schema.types.get(entity);
    expect(type).toBeDefined();
    const has = (name: string): boolean => type?.props.has(name) === true || type?.navs.has(name) === true;
    expect(has(v4)).toBe(false);
    if (v5 !== null) expect(has(v5)).toBe(true);
  });

  test("every entity type in the map exists in v5", () => {
    for (const entity of Object.keys(V4_NAMES)) expect(schema.types.has(entity)).toBe(true);
  });
});

describe("toV4Keys", () => {
  test("renames per entity: the same v5 key means different v4 names", () => {
    expect(toV4Keys({ Soort: "Stemmen - aangenomen", Tekst: "Hoofdelijk" }, { entity: "Besluit" })).toEqual({ BesluitSoort: "Stemmen - aangenomen", StemmingsSoort: "Hoofdelijk" });
    expect(toV4Keys({ Soort: "Motie", Datum: "d", Nummer: "2026D1" }, { entity: "Document" })).toEqual({ Soort: "Motie", Datum: "d", DocumentNummer: "2026D1" });
    expect(toV4Keys({ Datum: "d", Nummer: "2026Z1", Kamer: "TK" }, { entity: "Zaak" })).toEqual({ GestartOp: "d", Nummer: "2026Z1", Organisatie: "TK" });
  });

  test("follows navigations with their own entity, in arrays, and keeps key order", () => {
    const row = { Id: "x", Datum: "d", ZaakActor: [{ Rol: "Indiener", Naam: "A" }], GerelateerdNaar: [{ Datum: "e" }], Other: { Datum: "f" } };
    const out = toV4Keys(row, { entity: "Zaak", navs: { ZaakActor: { entity: "ZaakActor" }, GerelateerdNaar: { entity: "Zaak" } } });
    expect(out).toEqual({ Id: "x", GestartOp: "d", ZaakActor: [{ Relatie: "Indiener", ActorNaam: "A" }], GerelateerdNaar: [{ GestartOp: "e" }], Other: { Datum: "f" } });
    expect(Object.keys(out as object)).toEqual(["Id", "GestartOp", "ZaakActor", "GerelateerdNaar", "Other"]);
  });

  test("scalars, null and unknown entities pass through; the input is not changed", () => {
    expect(toV4Keys(null, { entity: "Zaak" })).toBeNull();
    expect(toV4Keys("x", { entity: "Zaak" })).toBe("x");
    expect(toV4Keys({ Datum: 1 }, { entity: "Nope" })).toEqual({ Datum: 1 });
    const input = { Datum: "d" };
    toV4Keys(input, { entity: "Zaak" });
    expect(input).toEqual({ Datum: "d" });
  });
});
