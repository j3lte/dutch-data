/**
 * "Gebieden in Nederland" rows of the old v3 tables (1996-2012, with no v4 twin) as the same `Gebied` objects the v4
 * tables give: codes trimmed and prefixed like v4 (`CR07`, `GG0706`), the gemeente as `GM` + four digits.
 */
import { slug } from "../../lib/text.ts";
import type { Cell } from "./types.ts";

/** A gemeente: code, naam, top-level statistics (inwonertal, …) and one {code, naam, …} object per region type. */
export type Gebied = { code: string; naam: string } & Record<string, Cell | Record<string, Cell>>;

export interface GebiedColumn {
  k: string;
  /** Slug of the column's last group. */
  grp: string;
  /** Slug of the column's title. */
  titel: string;
}

/** Slugs once per column, not once per row. */
export function gebiedColumns(kolommen: Record<string, { titel: string; groep?: string }>): GebiedColumn[] {
  return Object.entries(kolommen).map(([k, c]) => ({ k, grp: slug((c.groep ?? "").split(" › ").pop() ?? ""), titel: slug(c.titel) }));
}

const GEMEENTE_GROUP = "codes_en_namen_van_gemeenten";

/**
 * The shared row loop: regions a gemeente belongs to, nested by region type (`provincies`, `corop_gebieden`,
 * `ggd_regio_s`, …); `value` maps one trimmed cell of a column.
 */
export function gebiedFromColumns(
  head: { code: string; naam: string },
  row: Record<string, Cell>,
  cols: readonly GebiedColumn[],
  value: (v: Cell, col: GebiedColumn) => Cell,
): Gebied {
  const out: Gebied = { code: head.code, naam: head.naam };
  for (const col of cols) {
    const raw = row[col.k];
    const v = value(typeof raw === "string" ? raw.trim() : (raw ?? null), col);
    if (v == null || v === "" || col.grp === GEMEENTE_GROUP) continue;
    if (col.grp === "statistische_gegevens") out[col.titel] = v;
    else {
      let nested = out[col.grp];
      if (!nested || typeof nested !== "object") {
        nested = {};
        out[col.grp] = nested;
      }
      nested[col.titel] = v;
    }
  }
  return out;
}

/**
 * v4 code prefix per region type (group slug), read off the 2013 table 82000NED through v3 (2026-12-19), where
 * the codes already carry it: arrondissement AR19, COROP CR07, COROP-sub CS070, COROP-plus CP0700, GGD GG0706,
 * KvK KK01, landbouwgebied LB2205, landbouwgebied (groep) LG02, landsdeel LD01, NUTS1 NENL1, NUTS2 NTNL13,
 * NUTS3 NDNL131, politie-eenheid RE01, provincie PV22, ressort RT05, RPA RP03, toeristengebied TR12,
 * veiligheidsregio VR03, WGR WG07, zorgkantoor ZK06, grootstedelijke agglomeratie GA00, stadsgewest SG00.
 * Gemeentegrootte and stedelijkheid are bare in every year, so they are not here.
 */
export const GROUP_PREFIX: Record<string, string> = {
  arrondissementen_rechtsgebieden: "AR",
  corop_gebieden: "CR",
  corop_subgebieden: "CS",
  corop_plusgebieden: "CP",
  ggd_regio_s: "GG",
  kamer_van_koophandel: "KK",
  landbouwgebieden: "LB",
  landbouwgebieden_groepen: "LG",
  landsdelen: "LD",
  nuts1_gebieden: "NE",
  nuts2_gebieden: "NT",
  nuts3_gebieden: "ND",
  politie_regionale_eenheden: "RE",
  provincies: "PV",
  ressorten_rechtsgebieden: "RT",
  rpa_gebieden: "RP",
  toeristengebieden: "TR",
  veiligheidsregio_s: "VR",
  wgr_samenwerkingsgebieden: "WG",
  zorgkantoorregio_s: "ZK",
  grootstedelijke_agglomeraties: "GA",
  stadsgewesten: "SG",
};

/** Digits of a numeric code per region type (same table and date); a group not here (NUTS: `NL131`) is never padded. */
export const GROUP_WIDTH: Record<string, number> = {
  arrondissementen_rechtsgebieden: 2,
  corop_gebieden: 2,
  corop_subgebieden: 3,
  corop_plusgebieden: 4,
  ggd_regio_s: 4,
  kamer_van_koophandel: 2,
  landbouwgebieden: 4,
  landbouwgebieden_groepen: 2,
  landsdelen: 2,
  politie_regionale_eenheden: 2,
  provincies: 2,
  ressorten_rechtsgebieden: 2,
  rpa_gebieden: 2,
  toeristengebieden: 2,
  veiligheidsregio_s: 2,
  wgr_samenwerkingsgebieden: 2,
  zorgkantoorregio_s: 2,
  grootstedelijke_agglomeraties: 2,
  stadsgewesten: 2,
};

/**
 * A trimmed region code in its v4 form: a bare code gets the group's prefix (digits zero-padded to its width), one
 * that already starts with it stays, a group with no prefix keeps the code, and so does a placeholder like "-".
 * Bare NUTS codes (`NL1`) start with letters too, but not with their prefix (`NE`): they get it.
 */
export function prefixedCode(code: string, grp: string): string {
  const prefix = GROUP_PREFIX[grp];
  if (!prefix || !/^[0-9A-Za-z]/.test(code) || code.startsWith(prefix)) return code;
  return prefix + (/^\d+$/.test(code) ? code.padStart(GROUP_WIDTH[grp] ?? 0, "0") : code);
}

/** The gemeente code: `GM` + four digits when the table has it bare ("1680"). */
function gemeenteCode(v: Cell | undefined): string {
  const code = String(v ?? "").trim();
  return /^\d+$/.test(code) ? `GM${code.padStart(4, "0")}` : code;
}

/** v3 has no region titles: the name is the "Naam" column under "Codes en namen van gemeenten". */
function gemeenteNaam(row: Record<string, Cell>, cols: readonly GebiedColumn[]): string {
  const title = row.RegioS_titel ?? row.Gemeenten_titel;
  const col = cols.find((c) => c.grp === GEMEENTE_GROUP && c.titel === "naam");
  return String(typeof title === "string" && title.trim() ? title : (col ? row[col.k] : "") ?? "").trim();
}

const NUMERIC = /^-?\d+(\.\d+)?$/;

/** One cell of a v3 row: region codes prefixed, statistics that the old tables send as padded text turned into numbers. */
function v3Value(v: Cell, { grp, titel }: GebiedColumn): Cell {
  if (typeof v !== "string") return v;
  if (titel === "code") return prefixedCode(v, grp);
  return grp === "statistische_gegevens" && NUMERIC.test(v) ? Number(v) : v;
}

/** A row of an old "Gebieden in Nederland" table (gemeente dimension `RegioS`, or `Gemeenten` before 2003) as a `Gebied`. */
export function normaliseV3Gebied(row: Record<string, Cell>, cols: readonly GebiedColumn[], dim: "RegioS" | "Gemeenten"): Gebied {
  return gebiedFromColumns({ code: gemeenteCode(row[dim]), naam: gemeenteNaam(row, cols) }, row, cols, v3Value);
}
