/**
 * The `Gebied` object ("Gebieden in Nederland": a gemeente with its regions nested by region type) and the row loop
 * that builds it. Shared by the v4 path (regions.ts) and the old v3 tables (gebieden-v3.ts).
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

export const GEMEENTE_GROUP = "codes_en_namen_van_gemeenten";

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

