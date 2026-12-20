// Raw tools fail on a v4 name before any request; v5 names, same-named v5 properties and aliases go through.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseMetadata } from "../../../scripts/tk-v5-fields.ts";
import { json } from "../../support/effect.ts";
import { NAV_TARGETS, navTarget } from "../../../src/sources/tk/v5-check.ts";
import { V4_NAMES } from "../../../src/sources/tk/v4-names.ts";
import { allowNonV5Names, call, inputError, mock, useSession } from "./harness.ts";

const schema = parseMetadata(readFileSync(new URL("fixtures/v5-metadata.xml", import.meta.url), "utf8"));
const GUID = "3fa85f64-5717-4562-b3fc-2c963f66afa6";

describe("the navigation table against the v5 $metadata", () => {
  const entries: [string, string, string][] = [];
  for (const [entity, navs] of Object.entries(NAV_TARGETS)) for (const [nav, target] of Object.entries(navs)) entries.push([entity, nav, target]);

  test.each(entries)("%s.%s → %s", (entity, nav, target) => {
    expect(schema.types.get(entity)?.navs.get(nav)).toBe(target);
    expect(V4_NAMES[target]).toBeDefined(); // only targets that have renames belong in the table
  });

  test("every navigation to an entity with renames resolves to it", () => {
    for (const [entity, info] of schema.types) {
      for (const [nav, target] of info.navs) if (target in V4_NAMES) expect([entity, nav, navTarget(entity, nav)]).toEqual([entity, nav, target]);
    }
  });

  test("a navigation named like a renamed entity type leads to that type", () => {
    for (const [entity, info] of schema.types) for (const [nav, target] of info.navs) if (nav in V4_NAMES) expect([entity, nav, target]).toEqual([entity, nav, nav]);
  });
});

describe("V4_NAMES keys are not v5 names of the same entity", () => {
  const cases: [string, string][] = [];
  for (const [entity, names] of Object.entries(V4_NAMES)) for (const v4 of Object.keys(names)) cases.push([entity, v4]);
  test.each(cases)("%s.%s", (entity, v4) => {
    const type = schema.types.get(entity);
    expect(type?.props.has(v4) === true || type?.navs.has(v4) === true).toBe(false);
  });
});

describe("v4 names in the raw tools", () => {
  useSession();

  const NOW = (e: string, o: string, n: string): string => `${e}.${o} is now ${n} (OData v5)`;
  const GONE = (e: string, o: string): string => `${e}.${o} no longer exists (OData v5)`;
  const cases: [string, string, Record<string, unknown>, string[]][] = [
    ["raw select", "tk_raw", { path: "Zaak", select: "Nummer,GestartOp" }, [NOW("Zaak", "GestartOp", "Datum")]],
    ["raw filter", "tk_raw", { path: "Zaak", filter: "GestartOp gt 2026-01-01T00:00:00+01:00" }, [NOW("Zaak", "GestartOp", "Datum")]],
    ["raw filter lambda", "tk_raw", { path: "Zaak", filter: "ZaakActor/any(a: a/Relatie eq 'Indiener')" }, [NOW("ZaakActor", "Relatie", "Rol")]],
    [
      "raw nested expand, two levels",
      "tk_raw",
      { path: "Zaak", expand: "Agendapunt($select=Id;$expand=Activiteit($select=Id;$expand=ActiviteitActor($select=ActorNaam)))" },
      [NOW("ActiviteitActor", "ActorNaam", "Naam")],
    ],
    ["raw expand option", "tk_raw", { path: "Zaak", expand: "ZaakActor($filter=Relatie eq 'Indiener')" }, [NOW("ZaakActor", "Relatie", "Rol")]],
    ["raw orderby", "tk_raw", { path: "Zaak", orderby: "GestartOp desc" }, [NOW("Zaak", "GestartOp", "Datum")]],
    ["raw apply groupby", "tk_raw", { path: "ZaakActor", apply: "groupby((ActorFractie),aggregate($count as n))" }, [NOW("ZaakActor", "ActorFractie", "FractieNaam")]],
    ["raw path navigation", "tk_raw", { path: `Persoon(${GUID})/PersoonReis`, select: "Gewicht" }, [NOW("PersoonReis", "Gewicht", "Volgorde")]],
    ["raw nav segment name", "tk_raw", { path: `Activiteit/${GUID}/Voortouwcommissie` }, [NOW("Activiteit", "Voortouwcommissie", "VoortouwCommissie")]],
    ["raw set spelling", "tk_raw", { path: "PersoonContactinformatie", select: "Gewicht" }, [GONE("PersoonContactInformatie", "Gewicht")]],
    ["raw nav by table", "tk_raw", { path: "Document", expand: "BijlageDocument($select=DocumentNummer)" }, [NOW("Document", "DocumentNummer", "Nummer")]],
    ["raw nav by table, filter", "tk_raw", { path: "Zaak", filter: "GerelateerdNaar/any(g: g/GestartOp gt 2026-01-01T00:00:00+01:00)" }, [NOW("Zaak", "GestartOp", "Datum")]],
    ["raw expand nav name", "tk_raw", { path: "Activiteit", expand: "Voortouwcommissie" }, [NOW("Activiteit", "Voortouwcommissie", "VoortouwCommissie")]],
    ["count filter", "tk_count", { entitySet: "Zaak", filter: "GestartOp gt 2026-01-01T00:00:00+01:00 and Verwijderd eq false" }, [NOW("Zaak", "GestartOp", "Datum")]],
    ["group by properties", "tk_group_by", { entitySet: "ZaakActor", properties: "ActorNaam,ActorFractie" }, [NOW("ZaakActor", "ActorNaam", "Naam"), NOW("ZaakActor", "ActorFractie", "FractieNaam")]],
    ["group by filter", "tk_group_by", { entitySet: "Stemming", properties: "Soort", filter: "ActorNaam eq 'x'" }, [NOW("Stemming", "ActorNaam", "Naam")]],
    ["gone: Zaak.Status", "tk_raw", { path: "Zaak", select: "Status" }, [GONE("Zaak", "Status")]],
    ["gone: Document.DatumRegistratie", "tk_count", { entitySet: "Document", filter: "DatumRegistratie ne null" }, [GONE("Document", "DatumRegistratie")]],
    [
      "several names, deduped, one error",
      "tk_raw",
      { path: "Zaak", select: "GestartOp,Status", filter: "GestartOp gt 2026-01-01T00:00:00+01:00", orderby: "GestartOp desc" },
      [NOW("Zaak", "GestartOp", "Datum"), GONE("Zaak", "Status")],
    ],
  ];

  test.each(cases)("%s fails before any request", async (_, name, input, messages) => {
    const calls = mock(() => json({ value: [] }));
    const e = await inputError(name, input);
    expect(e.message).toBe(messages.join("; "));
    expect(e.hint).toContain("references/model.md");
    expect(calls).toHaveLength(0);
  });

  // these send a name the v5 schema lacks (an alias, an unknown navigation, another entity's v4 name): the harness guard is off
  const PASSES_BAD_NAMES = new Set(["$compute alias", "unknown navigation stops the check", "an entity without renames"]);
  const passes: [string, string, Record<string, unknown>][] = [
    ["v5 names", "tk_raw", { path: "Zaak", select: "Nummer,Datum", filter: "Datum gt 2026-01-01T00:00:00+01:00", orderby: "Datum desc" }],
    ["v5 names in a lambda", "tk_raw", { path: "Zaak", filter: "ZaakActor/any(a: a/Rol eq 'Indiener')", expand: "ZaakActor($select=Naam)" }],
    ["Document.Kamer exists in v5", "tk_raw", { path: "Document", filter: "Kamer eq 'Tweede Kamer'" }],
    ["Besluit.Soort exists in v5", "tk_raw", { path: "Besluit", select: "Soort", filter: "Soort eq 'x'" }],
    ["Status on Besluit exists in v5", "tk_raw", { path: "Besluit", select: "Status" }],
    ["Commissie.Soort", "tk_count", { entitySet: "Commissie", filter: "Soort eq 'x'" }],
    ["alias in apply", "tk_raw", { path: "ZaakActor", apply: "groupby((FractieNaam),aggregate($count as n))", orderby: "n desc" }],
    ["alias named like a v4 name", "tk_raw", { path: "Zaak", apply: "groupby((Soort),aggregate($count as GestartOp))", orderby: "GestartOp desc" }],
    ["$compute alias", "tk_raw", { path: "Zaak", compute: "Nummer as Status", select: "Status" }],
    ["string literal with a v4 name", "tk_count", { entitySet: "Zaak", filter: "contains(Onderwerp,'GestartOp')" }],
    ["unknown navigation stops the check", "tk_raw", { path: "Zaak", expand: "Mystery($select=GestartOp)" }],
    ["an entity without renames", "tk_count", { entitySet: "Fractie", filter: "Status eq 'x'" }],
    ["path with v5 nav and key", "tk_raw", { path: `Persoon(${GUID})/PersoonReis`, select: "Volgorde" }],
    ["v4 name on another entity's path", "tk_raw", { path: `Zaak/${GUID}/ZaakActor`, select: "Naam" }],
  ];

  test.each(passes)("%s goes upstream", async (label, name, input) => {
    if (PASSES_BAD_NAMES.has(label)) allowNonV5Names();
    const calls = mock(() => json({ value: [], "@odata.count": 0 }));
    await call(name, input);
    expect(calls.length).toBeGreaterThan(0);
  });
});
