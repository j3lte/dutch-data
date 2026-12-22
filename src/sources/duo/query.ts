/** Any datastore table of DUO: find the dataset, see its columns, filter, search and page. */
import { Effect } from "effect";
import { inputError, UpstreamError, type ToolInputError } from "../../core/errors.ts";
import { fold } from "../../lib/closest.ts";
import { norm } from "../../lib/text.ts";
import { ADVICE_NOTE, TEST_NOTE } from "./codes.ts";
import { ALL_ROWS, changed, datasets, search, SOURCE, unknown, type Dataset, type DuoError, type DuoServices, type Query, type Records, type Resource, type Row } from "./client.ts";
import { nameTest } from "./schools.ts";

/** Old VO tables that write 1 to 4 pupils as 4. */
const FOUR_FOR_SMALL: ReadonlySet<string> = new Set(["01voins-v1", "02voins-v1", "04_voex-v1"]);
/** Columns that count people: only there is -1 the marker for 1 to 4. */
const COUNT_COLUMN = /AANTAL|^(DIP)?(MAN|VROUW)\d{4}$|^(BBL|BOLDT|BOLVT|EX|ENTREE|EXAMENKANDIDATEN|GESLAAGDEN|GEZAKTEN|TOTAAL MBO|NIET_GESPECIFICEERD_NAAR_SECTOR)$|^SECTORKAMER_|^JAAR_\d{4}$/i;
const CODE_NOTES: Record<string, string> = { "wpoadvies-v1": ADVICE_NOTE, "wporeferentieniveau-v1": TEST_NOTE };

export interface QueryInput {
  dataset?: string | undefined;
  tabel?: string | undefined;
  schema?: boolean | undefined;
  filter?: readonly string[] | undefined;
  zoek?: string | undefined;
  kolommen?: readonly string[] | undefined;
  sorteer?: string | undefined;
  limit: number;
  offset?: number | undefined;
}

function listDatasets(all: readonly Dataset[], zoek: string | undefined, limit: number, offset: number) {
  const match = zoek ? nameTest(zoek.replace(/\*/g, "")) : () => true;
  const found = all.filter((d) => d.resources.some((r) => r.datastore) && match(`${d.name} ${d.title} ${d.resources.map((r) => r.name).join(" ")}`));
  return {
    totaal: found.length,
    ...(offset + limit < found.length ? { volgende: offset + limit } : {}),
    datasets: found.slice(offset, offset + limit).map((d) => ({
      dataset: d.name,
      titel: d.title,
      tabellen: d.resources.filter((r) => r.datastore).length,
      bijgewerkt: d.resources.map((r) => r.modified ?? "").sort().at(-1) || null,
    })),
  };
}

export function pickDataset(all: readonly Dataset[], name: string): Dataset | ToolInputError {
  const found = all.find((d) => d.name.toLowerCase() === name.trim().toLowerCase()) ?? all.find((d) => fold(d.name) === fold(name));
  return found ?? unknown("dataset", name, all.map((d) => d.name), "duo_query without dataset lists them");
}

/** A table by its name. DUO has a dataset with two tables of one name: the one changed last is read (`twin`). */
export function pickTable(set: Dataset, name: string): (Resource & { twin?: true }) | ToolInputError {
  const tables = set.resources.filter((r) => r.datastore);
  const exact = tables.filter((r) => fold(r.name) === fold(name));
  const match = nameTest(name);
  const hits = exact.length > 0 ? exact : tables.filter((r) => match(r.name));
  const [newest, second] = [...hits].sort((a, b) => (b.modified ?? "").localeCompare(a.modified ?? ""));
  if (newest && !second) return newest;
  if (newest && second && hits.every((r) => r.name === newest.name)) return { ...newest, twin: true };
  const listed = (hits.length > 0 ? hits : tables).map((r) => r.name).join("; ");
  return inputError(`${hits.length === 0 ? "unknown" : "ambiguous"} tabel "${name}"`, `tables of ${set.name}: ${listed}`);
}

function column(columns: readonly string[], name: string): string | ToolInputError {
  const found = columns.find((c) => c === name) ?? columns.find((c) => fold(c) === fold(name));
  return found ?? unknown("column", name, columns);
}

/** "KOL=waarde" entries as datastore filters: the same column twice means either value. */
export function parseFilters(entries: readonly string[], columns: readonly string[]): Record<string, string[]> | ToolInputError {
  const out: Record<string, string[]> = {};
  for (const entry of entries) {
    const at = entry.indexOf("=");
    if (at < 1) return inputError(`bad filter "${entry}"`, 'write it as "COLUMN=value"');
    const col = column(columns, entry.slice(0, at).trim());
    if (typeof col !== "string") return col;
    (out[col] ??= []).push(entry.slice(at + 1).trim());
  }
  return out;
}

/** Full-text words; a trailing * asks for a prefix, which CKAN writes as "word:*". */
export function searchWords(zoek: string): string {
  if (!zoek.includes("*")) return zoek;
  return zoek
    .split(/\s+/)
    .flatMap((w) => {
      const bare = w.replace(/[^\p{L}\p{N}]+/gu, "");
      return bare ? [w.endsWith("*") ? `${bare}:*` : bare] : [];
    })
    .join(" & ");
}

export function sortClause(sorteer: string, columns: readonly string[]): string | ToolInputError {
  const m = /^(.*?)(?:\s+(asc|desc))?$/i.exec(sorteer.trim());
  const col = column(columns, m?.[1]?.trim() ?? sorteer);
  if (typeof col !== "string") return col;
  return `"${col}" ${(m?.[2] ?? "asc").toLowerCase()}`;
}

/** -1 is DUO's marker for 1 to 4 people. */
export function markSmall(rows: readonly Row[], columns: readonly string[]): { rows: Row[]; small: boolean } {
  let small = false;
  const out = rows.map((r) =>
    Object.fromEntries(
      columns.map((c) => {
        const v = r[c];
        if (!COUNT_COLUMN.test(c) || (v !== -1 && v !== "-1")) return [c, v];
        small = true;
        return [c, "<5"];
      }),
    ),
  );
  return { rows: out, small };
}

/** The distinct raw values of a column, from at most ALL_ROWS rows (`partial` when the table has more). */
const columnValues = Effect.fn("duo.columnValues")(function* (id: string, col: string): Effect.fn.Return<{ values: string[]; partial: boolean }, DuoError, DuoServices> {
  const r = yield* search(id, { fields: [col], limit: ALL_ROWS });
  return { values: [...new Set(r.records.map((x) => String(x[col] ?? "")))], partial: r.total > r.records.length };
});

function noValue(col: string, value: string, column: { values: string[]; partial: boolean }): ToolInputError {
  const known = [...new Set(column.values.map((v) => v.trim()))];
  const where = column.partial ? ` (values seen in the first ${ALL_ROWS} rows only)` : "";
  return unknown(`value of ${col}`, value, known, `duo_query with schema=true shows a sample row${where}`);
}

interface Matched {
  filters: Record<string, string[]>;
  notes: string[];
}

/**
 * DUO pads text values in some years ("LIB       ") and datastore filters match exactly: send every raw value that is
 * the asked one after trimming and lower-casing. Numeric columns are sent as given.
 */
const rawValues = Effect.fn("duo.rawValues")(function* (id: string, filters: Record<string, string[]>, sample: Row): Effect.fn.Return<Matched, DuoError, DuoServices> {
  const out: Matched = { filters: {}, notes: [] };
  for (const [col, wanted] of Object.entries(filters)) {
    if (typeof sample[col] === "number") {
      out.filters[col] = wanted;
      continue;
    }
    const column = yield* columnValues(id, col);
    if (column.partial) out.notes.push(`${col}: spellings were matched in the first ${ALL_ROWS} rows only; a padded variant further on is missed.`);
    const all: string[] = [];
    for (const value of wanted) {
      const variants = column.values.filter((v) => norm(v) === norm(value));
      if (variants.length === 0 && !column.partial) return yield* Effect.fail(noValue(col, value, column));
      all.push(...(variants.length > 0 ? variants : [value]));
    }
    out.filters[col] = [...new Set(all)];
  }
  return out;
});

/** An empty result for a filter value that is in no row is bad input, not an answer. */
const checkValues = Effect.fn("duo.checkValues")(function* (id: string, filters: Record<string, string[]>): Effect.fn.Return<void, DuoError, DuoServices> {
  for (const [col, wanted] of Object.entries(filters)) {
    if ((yield* search(id, { filters: { [col]: wanted }, limit: 0 })).total > 0) continue;
    return yield* Effect.fail(noValue(col, wanted[0] ?? "", yield* columnValues(id, col)));
  }
});

function broken(table: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 200, reason: "refused", message: `DUO's table "${table}" holds an HTML error page instead of data` });
}

const buildQuery = (q: QueryInput, columns: readonly string[]): { query: Query; filters: Record<string, string[]>; shown: string[] } | ToolInputError => {
  const filters = parseFilters(q.filter ?? [], columns);
  if ("_tag" in filters) return filters as ToolInputError;
  const shown: string[] = [];
  for (const name of q.kolommen ?? columns) {
    const col = column(columns, name);
    if (typeof col !== "string") return col;
    shown.push(col);
  }
  const sort = q.sorteer === undefined ? undefined : sortClause(q.sorteer, columns);
  if (sort !== undefined && typeof sort !== "string") return sort;
  const query: Query = {
    filters,
    limit: q.limit,
    offset: q.offset ?? 0,
    ...(q.kolommen ? { fields: shown } : {}),
    ...(q.zoek ? { q: searchWords(q.zoek) } : {}),
    ...(sort === undefined ? {} : { sort }),
  };
  return { query, filters, shown };
};

function page(r: Records, q: QueryInput, shown: readonly string[], dataset: string, extra: readonly string[]) {
  const { rows, small } = markSmall(r.records, shown);
  const next = (q.offset ?? 0) + rows.length;
  const notes = [
    ...(small ? ['"<5" is a group of 1 to 4 people (-1 in the data): never add it as a number.'] : []),
    ...(FOUR_FOR_SMALL.has(dataset) ? ["In this old table the value 4 means 1 to 4 pupils."] : []),
    ...(CODE_NOTES[dataset] ? [CODE_NOTES[dataset]] : []),
    ...extra,
  ];
  return { totaal: r.total, ...(next < r.total ? { volgende: next } : {}), rows, ...(notes.length > 0 ? { notes } : {}) };
}

const tableRun = Effect.fn("duo.table")(function* (set: Dataset, table: Resource & { twin?: true }, q: QueryInput) {
  const sample = yield* search(table.id, { limit: 1 });
  if (sample.fields.length === 0 || sample.fields.some((f) => f.startsWith("<"))) return yield* Effect.fail(broken(table.name));
  const twin = table.twin ? [`Two tables have this name; this is the one changed last.`] : [];
  const head = { dataset: set.name, tabel: table.name, bijgewerkt: table.modified };
  if (q.schema) return { ...head, totaal: sample.total, kolommen: sample.fields, voorbeeld: markSmall(sample.records, sample.fields).rows, ...(twin.length > 0 ? { notes: twin } : {}) };
  const built = buildQuery(q, sample.fields);
  if ("_tag" in built) return yield* Effect.fail(built);
  const matched = yield* rawValues(table.id, built.filters, sample.records[0] ?? {});
  const found = yield* search(table.id, { ...built.query, filters: matched.filters });
  if (found.total === 0) yield* checkValues(table.id, matched.filters);
  return { ...head, ...page(found, q, built.shown, set.name, [...twin, ...matched.notes]) };
});

export const queryRun = Effect.fn("duo.query")(function* (q: QueryInput) {
  const all = yield* datasets();
  if (q.dataset === undefined) return listDatasets(all, q.zoek, q.limit, q.offset ?? 0);
  const set = pickDataset(all, q.dataset);
  if ("_tag" in set) return yield* Effect.fail(set);
  const tables = set.resources.filter((r) => r.datastore);
  if (tables.length === 0) return yield* Effect.fail(changed(`dataset ${set.name} has no datastore table`));
  if (q.tabel === undefined && tables.length > 1) {
    return { dataset: set.name, tabellen: tables.map((r) => ({ tabel: r.name, bijgewerkt: r.modified })), notes: ["Give tabel to read one."] };
  }
  const table = q.tabel === undefined ? (tables[0] as Resource) : pickTable(set, q.tabel);
  if ("_tag" in table) return yield* Effect.fail(table);
  return yield* tableRun(set, table, q);
});
