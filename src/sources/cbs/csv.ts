/**
 * The CSV of a table for a spreadsheet: a header from the query (so that a table without rows has one too), the rows,
 * and below one empty row where the figures come from and under which licence.
 */
import { BOM, csvLine } from "../../lib/csv-write.ts";
import type { Dim, Measure, Query, Result, Row } from "./types.ts";

const LICENCE_URL = "https://creativecommons.org/licenses/by/4.0/";

export interface CsvColumn {
  /** The key of the column in a row. */
  key: string;
  name: string;
  /** What sets apart two columns of one name: the group of a measure first, then `tag` or the key. */
  group?: string | undefined;
  /** Instead of the key, where that holds more than the id of the dimension. */
  tag?: string;
}

function measureColumn(m: Measure): CsvColumn {
  return { key: m.key, name: m.unit ? `${m.title} (${m.unit})` : m.title, group: m.group };
}

/** The columns with a name used more than once changed by `other`. */
function apart(columns: readonly CsvColumn[], other: (c: CsvColumn) => string): CsvColumn[] {
  const used = new Map<string, number>();
  for (const c of columns) used.set(c.name, (used.get(c.name) ?? 0) + 1);
  return columns.map((c) => ((used.get(c.name) as number) > 1 ? { ...c, name: other(c) } : c));
}

/** Code and title of each varying dimension, then the measures. */
export function csvColumns(q: Query, varying: readonly Dim[]): CsvColumn[] {
  const columns: CsvColumn[] = [];
  for (const d of varying) columns.push({ key: d.id, name: `${d.title} (code)` }, { key: `${d.id}_titel`, name: d.title, tag: d.id });
  for (const m of q.measures) columns.push(measureColumn(m));
  const grouped = apart(columns, (c) => (c.group ? `${c.group} › ${c.name}` : c.name));
  return apart(grouped, (c) => `${c.name} [${c.tag ?? c.key}]`);
}

export function csvHeader(columns: readonly CsvColumn[]): string {
  return BOM + csvLine(columns.map((c) => c.name));
}

/** The lines of these rows, as one part of the file. */
export function csvRows(columns: readonly CsvColumn[], rows: readonly Row[]): string {
  return rows.map((r) => csvLine(columns.map((c) => r[c.key] ?? null))).join("");
}

/** Source, licence and what the figures are filtered on, from the answer of the table. `date` is the day of retrieval. */
export function csvFooter(q: Query, r: Result, date: string): string {
  const lines: (string | number)[][] = [
    [],
    ["Bron", "Centraal Bureau voor de Statistiek (CBS), StatLine"],
    ["Tabel", `${r.tabel}: ${r.titel}`],
    ["StatLine", r.bron],
    ["Licentie", "CC BY 4.0", LICENCE_URL],
    ["Opgehaald op", date],
  ];
  if (r.gewijzigd) lines.push(["Door CBS gewijzigd op", r.gewijzigd]);
  const titles = new Map(q.meta.dims.map((d) => [d.id, d.title]));
  for (const [id, value] of Object.entries(r.vast)) lines.push([`Vast: ${titles.get(id) ?? id}`, value]);
  if (r.voorlopig?.length) lines.push(["Voorlopige cijfers", r.voorlopig.join(", ")]);
  if (r.let) lines.push(["Let op", r.let]);
  if (r.legeRijenWeggelaten) lines.push(["Lege rijen weggelaten", r.legeRijenWeggelaten]);
  return lines.map(csvLine).join("");
}
