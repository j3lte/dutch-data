import { describe, expect, test } from "bun:test";
import { newestRecallsFirst } from "../../../src/sources/rdw/apk.ts";
import { runTool } from "../../../src/core/runner.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { json, runDriven, runDrivenExit, world } from "../../support/effect.ts";
import { APK_SETS, callE, quoted, rdwRoute, tool, type Obj } from "./support.ts";

const route = rdwRoute(APK_SETS);

function call(input: Obj): Promise<Obj> {
  return runDriven(callE("rdw_apk", input), { route });
}

describe("rdw_apk", () => {
  test("documented example: expiry, inspections, defects with descriptions, recalls", async () => {
    const r = await call({ kenteken: "00-BBL-8" });
    expect(r).toMatchObject({ kenteken: "00BBL8", vervaldatumApk: "2027-01-29", nietGevonden: false });
    const keuringen = r.keuringen as Obj[];
    expect(keuringen).toHaveLength(4);
    expect(keuringen[0]).toEqual({ datum: "2026-01-23", soort: "periodieke controle", erkenning: "APK Zware voertuigen", vervaldatumKeuring: "2027-01-29" });
    const gebreken = r.gebreken as Obj[];
    expect(gebreken).toHaveLength(10);
    expect(gebreken[0]).toEqual({ datum: "2026-01-23", gebrekId: "AC4", omschrijving: "Stuur- of fuseekogel met slijtage kleiner of gelijk 1,0 mm", aantal: 1 });
    expect(gebreken[3]).toEqual({ datum: "2026-01-23", gebrekId: "522", omschrijving: "Licht- donkerscheiding dimlicht onduidelijk", aantal: 2 });
    const recalls = r.terugroepacties as Obj[];
    // newest publication first
    expect(recalls.map((x) => x.referentie)).toEqual(["MGP140311", "MGP130086"]);
    expect(recalls[1]).toMatchObject({ status: "Producent heeft herstel gemeld", risico: "ERN", publicatiedatum: "2013-06-06" });
    expect(String(recalls[1]?.omschrijvingDefect).length).toBeGreaterThan(10);
    expect(r.bron).toContain("https://opendata.rdw.nl/d/vkij-7mwc");
  });

  test("recalls are sorted newest publication first, undated ones last", () => {
    const rows = [{ referentie: "A", publicatiedatum: "2013-06-06" }, { referentie: "B", publicatiedatum: null }, { referentie: "C", publicatiedatum: "2024-01-02" }];
    expect(newestRecallsFirst(rows).map((r) => r.referentie)).toEqual(["C", "A", "B"]);
  });

  test("bron lists only the datasets read: the reference tables only when something points at them", async () => {
    const full = (await call({ kenteken: "00BBL8" })).bron as string[];
    expect(full).toContain("https://opendata.rdw.nl/d/hx2c-gt7k");
    expect(full).toContain("https://opendata.rdw.nl/d/j9yg-7rg9");
    const none = (await call({ kenteken: "ZZ99ZZ" })).bron as string[];
    expect(none).toEqual(["vkij-7mwc", "sgfe-77wx", "a34c-vvps", "t49b-isb7"].map((id) => `https://opendata.rdw.nl/d/${id}`));
  });

  test("uniform keys per list", async () => {
    const r = await call({ kenteken: "00BBL8" });
    for (const list of [r.keuringen, r.gebreken, r.terugroepacties] as Obj[][]) {
      expect(list.length).toBeGreaterThan(0);
      for (const row of list) expect(Object.keys(row)).toEqual(Object.keys(list[0] as Obj));
    }
  });

  test("a defect id missing from the reference list has a null description, not a failure", async () => {
    const r = (await runDriven(callE("rdw_apk", { kenteken: "00BBL8" }), { route: rdwRoute({ ...APK_SETS, "hx2c-gt7k": [] }) })) as { gebreken: Obj[] };
    expect(r.gebreken[0]).toMatchObject({ gebrekId: "AC4", omschrijving: null });
  });

  test("an id defined twice takes the newest definition", async () => {
    const ref = [
      { gebrek_identificatie: "AC4", ingangsdatum_gebrek: "20170401", gebrek_omschrijving: "old" },
      { gebrek_identificatie: "AC4", ingangsdatum_gebrek: "20230101", gebrek_omschrijving: "new" },
    ];
    const r = (await runDriven(callE("rdw_apk", { kenteken: "00BBL8" }), { route: rdwRoute({ ...APK_SETS, "hx2c-gt7k": ref }) })) as { gebreken: Obj[] };
    expect(r.gebreken[0]).toMatchObject({ omschrijving: "new" });
  });

  test("unknown plate: empty lists and nietGevonden, not an error, and no follow-up requests", async () => {
    const r = await call({ kenteken: "ZZ99ZZ" });
    expect(r).toMatchObject({ kenteken: "ZZ99ZZ", vervaldatumApk: null, keuringen: [], gebreken: [], terugroepacties: [], nietGevonden: true });
    expect(world().calls).toHaveLength(4);
  });

  test("requests: newest first, `max` as limit, the reference list read whole once", async () => {
    await call({ kenteken: "00BBL8", max: 5 });
    const calls = world().calls.map((c) => new URL(c.url));
    const by = (id: string) => calls.find((u) => u.pathname === `/resource/${id}.json`)?.searchParams;
    expect(by("sgfe-77wx")?.get("$limit")).toBe("5");
    expect(by("sgfe-77wx")?.get("$order")).toBe("meld_datum_door_keuringsinstantie DESC,meld_tijd_door_keuringsinstantie DESC");
    expect(by("a34c-vvps")?.get("$limit")).toBe("5");
    expect(quoted(by("t49b-isb7")?.get("$where") ?? null)).toEqual(["00BBL8"]);
    expect(quoted(by("j9yg-7rg9")?.get("$where") ?? null)).toEqual(["MGP130086", "MGP140311"]);
    // a capped list keeps the newest recalls, not arbitrary ones
    expect(by("t49b-isb7")?.get("$order")).toBe("referentiecode_rdw DESC");
    expect(by("hx2c-gt7k")?.has("$where")).toBe(false);
    expect(calls).toHaveLength(6);
  });

  test.each([[{ kenteken: "GT%" }], [{ kenteken: "" }], [{ kenteken: "A", max: 0 }], [{ kenteken: "A", max: 101 }], [{}]])("%j is refused before any request", async (input) => {
    const exit = await runDrivenExit(callE("rdw_apk", input as Obj), { route });
    expect(exit._tag).toBe("Failure");
    expect(world().calls).toHaveLength(0);
  });

  test("a wildcard plate gets the full-plate hint", async () => {
    const exit = await runDrivenExit(callE("rdw_apk", { kenteken: "GT*" }), { route });
    const err = exit._tag === "Failure" ? (exit.cause.reasons[0] as { error?: unknown }).error : undefined;
    expect(err).toBeInstanceOf(ToolInputError);
  });

  test("an upstream 500 is an UpstreamError and an isError result", async () => {
    const exit = await runDrivenExit(callE("rdw_apk", { kenteken: "00BBL8" }), { route: () => json({}, 500) });
    const err = exit._tag === "Failure" ? (exit.cause.reasons[0] as { error?: unknown }).error : undefined;
    expect(err).toBeInstanceOf(UpstreamError);
    const out = await runDriven(runTool(tool("rdw_apk"), { kenteken: "00BBL8" }, { decode: true, deadline: true, format: "json" }), { route: () => json({}, 500) });
    expect(out.isError).toBe(true);
  });

  test("the tool says one exact plate and points to rdw_vehicle", () => {
    const t = tool("rdw_apk");
    expect(t.description).toContain("exact");
    expect(t.description).toContain("rdw_vehicle");
  });
});
