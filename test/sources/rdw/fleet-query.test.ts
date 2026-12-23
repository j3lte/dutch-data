import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { buildFleetQuery, groupKeys, type FleetInput, MAX_TOP } from "../../../src/sources/rdw/fleet-query.ts";
import { soqlUrl } from "../../../src/sources/rdw/client.ts";
import { DATASETS } from "../../../src/sources/rdw/datasets.ts";

function q(i: Partial<FleetInput>) {
  return buildFleetQuery({ dataset: "voertuigen", top: 25, ...i });
}

describe("buildFleetQuery: where, select, group", () => {
  test.each<[string, Partial<FleetInput>, string | undefined, string]>([
    ["no filter", {}, undefined, "voertuigsoort"],
    ["make is uppercased", { merk: " tesla " }, "merk = 'TESLA'", "voertuigsoort"],
    ["kind is case-insensitive", { voertuigsoort: "personenauto" }, "voertuigsoort = 'Personenauto'", "voertuigsoort"],
    ["an unknown kind passes as given", { voertuigsoort: "Raar" }, "voertuigsoort = 'Raar'", "voertuigsoort"],
    ["model is a prefix: starts_with, never like", { handelsbenaming: "model" }, "starts_with(handelsbenaming, 'MODEL')", "voertuigsoort"],
    ["colour", { kleur: "zwart" }, "eerste_kleur = 'ZWART'", "voertuigsoort"],
    ["year bounds: from inclusive, to exclusive", { eersteToelatingVan: "2024", eersteToelatingTot: "2025-06-01" }, "datum_eerste_toelating >= '20240101' AND datum_eerste_toelating < '20250601'", "voertuigsoort"],
    ["apk", { apkVervaltVoor: "2027-01-01" }, "vervaldatum_apk < '20270101'", "voertuigsoort"],
    ["the electric proxy", { voertuigsoort: "Personenauto", zonderVerbrandingsmotor: true }, "voertuigsoort = 'Personenauto' AND cilinderinhoud IS NULL AND aantal_cilinders IS NULL", "voertuigsoort"],
    ["proxy false is no filter", { zonderVerbrandingsmotor: false }, undefined, "voertuigsoort"],
    ["fuel dataset", { dataset: "brandstof", brandstof: "Elektriciteit" }, "brandstof_omschrijving = 'Elektriciteit'", "brandstof_omschrijving"],
    ["pure electric is hybride geen", { dataset: "brandstof", brandstof: "Elektriciteit", hybride: "geen" }, "brandstof_omschrijving = 'Elektriciteit' AND klasse_hybride_elektrisch_voertuig IS NULL", "brandstof_omschrijving"],
    ["plug-in: Elektriciteit is added", { dataset: "brandstof", hybride: "OVC-HEV" }, "klasse_hybride_elektrisch_voertuig = 'OVC-HEV' AND brandstof_omschrijving = 'Elektriciteit'", "brandstof_omschrijving"],
    ["hybride geen alone is pure electric, not every petrol car", { dataset: "brandstof", hybride: "geen" }, "klasse_hybride_elektrisch_voertuig IS NULL AND brandstof_omschrijving = 'Elektriciteit'", "brandstof_omschrijving"],
    ["an explicit fuel with a hybrid class is kept", { dataset: "brandstof", brandstof: "Benzine", hybride: "NOVC-HEV" }, "brandstof_omschrijving = 'Benzine' AND klasse_hybride_elektrisch_voertuig = 'NOVC-HEV'", "brandstof_omschrijving"],
    ["body style is compared upper-cased (RDW mixes cases)", { inrichting: " Hatchback " }, "upper(inrichting) = 'HATCHBACK'", "voertuigsoort"],
  ])("%s", (_name, input, where, group) => {
    const r = q(input);
    expect(r.params.where).toBe(where);
    expect(r.params.group).toBe(group);
    expect(r.implicit).toBe(true);
  });

  test("grouping on the hybrid class without a fuel also scopes to Elektriciteit, and says so", () => {
    const r = q({ dataset: "brandstof", groupBy: ["hybride"] });
    expect(r.params.where).toBe("brandstof_omschrijving = 'Elektriciteit'");
    expect(r.impliedElektriciteit).toBe(true);
    expect(r.filters).toEqual({ brandstof: "Elektriciteit" });
  });

  test("no hybrid class, or a fuel of the caller's: nothing is added", () => {
    expect(q({ dataset: "brandstof", groupBy: ["brandstof"] }).impliedElektriciteit).toBe(false);
    expect(q({ dataset: "brandstof", brandstof: "Diesel", groupBy: ["hybride"] })).toMatchObject({ impliedElektriciteit: false, params: { where: "brandstof_omschrijving = 'Diesel'" } });
  });

  test.each<[string, Record<string, unknown>]>([
    ["groupBy brandstof + hybride", { groupBy: ["brandstof", "hybride"] }],
    ["hybride filter + groupBy brandstof", { hybride: "OVC-HEV", groupBy: ["brandstof"] }],
  ])("an explicit brandstof grouping keeps per-fuel groups: %s", (_n, input) => {
    const r = q({ dataset: "brandstof", ...input });
    expect(r.impliedElektriciteit).toBe(false);
    expect(String(r.params.where ?? "")).not.toContain("Elektriciteit");
  });

  test("quotes and wildcards in a value stay text", () => {
    expect(q({ merk: "O'NEIL" }).params.where).toBe("merk = 'O''NEIL'");
    expect(q({ handelsbenaming: "A%_" }).params.where).toBe("starts_with(handelsbenaming, 'A\\%\\_')");
  });

  test("year grouping uses date_extract_y on the _dt twin; the select is fixed and ordered by count", () => {
    const r = q({ groupBy: ["jaarEersteToelating", "merk"], top: 10 });
    expect(r.params).toEqual({ select: "date_extract_y(datum_eerste_toelating_dt) as jaar,merk,count(*) as aantal", group: "jaar,merk", order: "aantal DESC", limit: MAX_TOP + 1 });
    expect(r.implicit).toBe(false);
    expect(soqlUrl("voertuigen", r.params)).toContain("/m9d7-ebf2.json?%24select=");
  });

  test("duplicate groupBy keys collapse", () => {
    expect(q({ groupBy: ["merk", "merk"] }).dims.map((d) => d.key)).toEqual(["merk"]);
  });

  test("the pinned columns hold every column the query uses", () => {
    const cols = new Set<string>(DATASETS.voertuigen.kolommen);
    for (const c of ["voertuigsoort", "merk", "handelsbenaming", "eerste_kleur", "inrichting", "datum_eerste_toelating", "datum_eerste_toelating_dt", "vervaldatum_apk", "cilinderinhoud", "zuinigheidsclassificatie", "europese_voertuigcategorie", "aantal_zitplaatsen", "aantal_cilinders", "wam_verzekerd", "taxi_indicator"]) {
      expect([c, cols.has(c)]).toEqual([c, true]);
    }
    const fuel = new Set<string>(DATASETS.brandstof.kolommen);
    for (const c of ["brandstof_omschrijving", "emissiecode_omschrijving", "klasse_hybride_elektrisch_voertuig"]) expect([c, fuel.has(c)]).toEqual([c, true]);
  });
});

describe("buildFleetQuery: refusals", () => {
  function refused(i: Partial<FleetInput>): ToolInputError {
    try {
      q(i);
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      return e as ToolInputError;
    }
    throw new Error("expected a refusal");
  }

  test.each<[string, Partial<FleetInput>]>([
    ["fuel filter on vehicles", { merk: "TESLA", brandstof: "Elektriciteit" }],
    ["hybrid filter on vehicles", { hybride: "geen" }],
    ["make filter on fuel", { dataset: "brandstof", merk: "TESLA" }],
    ["kind filter on fuel", { dataset: "brandstof", voertuigsoort: "Personenauto" }],
    ["proxy on fuel", { dataset: "brandstof", zonderVerbrandingsmotor: true }],
    ["fuel group on vehicles", { groupBy: ["merk", "brandstof"] }],
    ["make group on fuel", { dataset: "brandstof", groupBy: ["merk"] }],
  ])("a fuel × make mix is refused with the two-calls hint and the proxy: %s", (_n, input) => {
    const e = refused(input);
    expect(e.message).toContain("cannot be combined");
    expect(e.hint).toContain("zonderVerbrandingsmotor");
    expect(e.hint).toContain("'brandstof'");
  });

  test.each<[string, Partial<FleetInput>]>([
    ["alone", { zonderVerbrandingsmotor: true }],
    ["with a make only", { zonderVerbrandingsmotor: true, merk: "TESLA" }],
  ])("the engine proxy without voertuigsoort is refused with a hint: %s", (_n, input) => {
    const e = refused(input);
    expect(e.message).toContain("needs a voertuigsoort");
    expect(e.hint).toContain("Personenauto");
  });

  test.each(["kenteken", "datum_eerste_toelating", "vin", "*", "Merk"])("groupBy %j is outside the allow-list, naming the allowed fields", (key) => {
    const e = refused({ groupBy: [key] });
    expect(e.message).toContain("cannot group by");
    expect(e.hint).toContain("merk");
    expect(e.hint).not.toContain("kenteken");
  });

  test("three groups are refused", () => {
    expect(refused({ groupBy: ["merk", "kleur", "taxi"] }).message).toContain("at most 2");
  });

  test.each([["eersteToelatingVan", "2024-02-30"], ["eersteToelatingTot", "x"], ["apkVervaltVoor", "20240101"]])("a bad date in %s", (field, v) => {
    expect(refused({ [field]: v } as Partial<FleetInput>).message).toContain("not a valid date");
  });

  test("no groupable field is a per-vehicle one", () => {
    for (const ds of ["voertuigen", "brandstof"] as const) expect(groupKeys(ds).filter((k) => /kenteken|vin|plate/i.test(k))).toEqual([]);
  });
});
