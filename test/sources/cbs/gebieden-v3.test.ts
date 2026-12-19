/**
 * Old "Gebieden in Nederland" tables (v3): rows normalised to the Gebied objects of the v4 tables. Fixtures are live
 * recordings of 82000NED (2013, prefixed codes), 81498ned (2012, bare padded codes) and 60049GIN (2002, `Gemeenten`).
 */
import { describe, expect, test } from "bun:test";
import { gebiedColumns, gebiedFromColumns } from "../../../src/sources/cbs/gebied.ts";
import { GROUP_PREFIX, GROUP_WIDTH, normaliseV3Gebied, prefixedCode } from "../../../src/sources/cbs/gebieden-v3.ts";
import { measureKeys, v3Properties, type V3DataProperty } from "../../../src/sources/cbs/meta.ts";
import { column } from "../../../src/sources/cbs/query.ts";
import type { Cell } from "../../../src/sources/cbs/types.ts";
import { PROPS as P2002, ROWS as R2002 } from "../../fixtures/cbs/gebieden-60049GIN.ts";
import { PROPS as P2013, ROWS as R2013, V4_KOLOMMEN, V4_ROWS } from "../../fixtures/cbs/gebieden-82000NED.ts";
import { PROPS as P2012, ROWS as R2012 } from "../../fixtures/cbs/gebieden-81498ned.ts";

/** Raw v3 rows → the wide rows and columns the query layer hands over (keys = measure keys). */
function viaQueryLayer(props: V3DataProperty[], raw: Record<string, Cell>[], dim: string) {
  const ms = measureKeys(v3Properties(props).topics);
  const kolommen = Object.fromEntries(ms.map((m) => [m.key, column(m)]));
  const rows = raw.map((r) => ({ [dim]: r[dim] ?? null, ...Object.fromEntries(ms.map((m) => [m.key, r[m.id] ?? null])) }));
  return { cols: gebiedColumns(kolommen), rows };
}

describe("normaliseV3Gebied", () => {
  test("2012 (bare, padded codes) gives the v4 shape", () => {
    const { cols, rows } = viaQueryLayer(P2012, R2012, "RegioS");
    const g = normaliseV3Gebied(rows[0] as Record<string, Cell>, cols, "RegioS");
    expect(g.code).toBe("GM1680");
    expect(g.naam).toBe("Aa en Hunze");
    expect(g.corop_gebieden).toEqual({ code: "CR07", naam: "Noord-Drenthe" });
    expect(g.corop_subgebieden).toEqual({ code: "CS070", naam: "Noord-Drenthe" });
    expect(g.ggd_regio_s).toEqual({ code: "GG0706", naam: "GGD Drenthe" });
    expect(g.arrondissementen_rechtsgebieden).toEqual({ code: "AR19", naam: "Assen" });
    expect(g.nuts1_gebieden).toEqual({ code: "NENL1", naam: "Noord-Nederland" });
    expect(g.veiligheidsregio_s).toEqual({ code: "VR03", naam: "Drenthe" });
    expect(g.inwonertal).toBe(25738);
  });
  test("no leading or trailing spaces survive, and blank cells are left out", () => {
    const { cols, rows } = viaQueryLayer(P2012, R2012, "RegioS");
    const g = normaliseV3Gebied(rows[0] as Record<string, Cell>, cols, "RegioS");
    expect(JSON.stringify(g)).not.toMatch(/"\s|\s"/);
    // the agglomeration has no name in 2012
    expect(g.grootstedelijke_agglomeraties).toEqual({ code: "GA00" });
  });
  test("2002 (dimension Gemeenten, unpadded codes) gives the same shape", () => {
    const { cols, rows } = viaQueryLayer(P2002, R2002, "Gemeenten");
    const g = normaliseV3Gebied(rows[0] as Record<string, Cell>, cols, "Gemeenten");
    expect(g.code).toBe("GM1680");
    expect(g.naam).toBe("Aa en Hunze");
    expect(g.corop_gebieden).toEqual({ code: "CR07", naam: "Noord-Drenthe" });
    expect(g.provincies).toEqual({ code: "PV22", naam: "Drenthe" });
    expect(g.nuts3_gebieden).toEqual({ code: "NDNL131", naam: "Noord-Drenthe" });
    // padded text in the old table, a number in the result
    expect(g.inwonertal).toBe(25585);
  });
  test("a group without a known prefix keeps its trimmed code", () => {
    const { cols, rows } = viaQueryLayer(P2002, R2002, "Gemeenten");
    const g = normaliseV3Gebied(rows[0] as Record<string, Cell>, cols, "Gemeenten");
    expect(g.brandweergebieden).toEqual({ code: "71", naam: "Drenthe (0.1)" });
    expect(g.gemeentegrootte).toEqual({ code: "4", omschrijving: "20 000 - < 50 000 inwoners" });
  });
  test("2013 (codes already prefixed) normalised equals the v4 rows", () => {
    const { cols, rows } = viaQueryLayer(P2013, R2013, "RegioS");
    expect(rows.length).toBeGreaterThan(1);
    rows.forEach((r, i) => expect(normaliseV3Gebied(r as Record<string, Cell>, cols, "RegioS")).toEqual(v4Row(i)));
  });
  test("2013 codes stripped to the bare form of 2003-2012 still normalise to the v4 rows, for every group", () => {
    const { cols, rows } = viaQueryLayer(P2013, R2013, "RegioS");
    const prefixed = new Set(cols.filter((c) => c.titel === "code" && GROUP_PREFIX[c.grp]).map((c) => c.grp));
    // all 22 region types of the table are covered, none silently skipped
    expect([...prefixed].sort()).toEqual(Object.keys(GROUP_PREFIX).sort());
    rows.forEach((r, i) => {
      const bare: Record<string, Cell> = { ...r, RegioS: String(r.RegioS).trim().slice(2).replace(/^0+/, "") };
      for (const c of cols) {
        const prefix = GROUP_PREFIX[c.grp];
        const v = r[c.k];
        if (c.titel !== "code" || !prefix || typeof v !== "string") continue;
        const rest = v.trim().slice(prefix.length);
        // numeric codes lose their zeros, padded on both sides like the 2012 table
        bare[c.k] = `  ${/^\d+$/.test(rest) ? rest.replace(/^0+(?=\d)/, "") : rest}  `;
      }
      expect(normaliseV3Gebied(bare, cols, "RegioS")).toEqual(v4Row(i));
    });
  });
});

/** The v4 row as regions.ts builds it. */
function v4Row(i: number) {
  const row = V4_ROWS[i] as Record<string, Cell>;
  return gebiedFromColumns({ code: String(row.RegioS), naam: String(row.RegioS_titel) }, row, gebiedColumns(V4_KOLOMMEN), (v) => v);
}

describe("prefixedCode", () => {
  test("bare codes get prefix and zero padding, prefixed codes and unknown groups stay", () => {
    expect(prefixedCode("7", "corop_gebieden")).toBe("CR07");
    expect(prefixedCode("70", "corop_subgebieden")).toBe("CS070");
    expect(prefixedCode("CR07", "corop_gebieden")).toBe("CR07");
    expect(prefixedCode("NL131", "nuts3_gebieden")).toBe("NDNL131");
    expect(prefixedCode("07", "brandweergebieden")).toBe("07");
    expect(prefixedCode("-", "provincies")).toBe("-");
  });
  test("every width belongs to a prefixed group", () => {
    for (const k of Object.keys(GROUP_WIDTH)) expect(GROUP_PREFIX[k]).toBeDefined();
  });
});
