/**
 * Normalized model of a CBS StatLine table, shared by both backends (OData v4 datasets.cbs.nl and OData v3
 * opendata.cbs.nl / dataderden.cbs.nl).
 */

/** One output value: a code, a title, a number, or null (unknown, secret or not applicable: never 0). */
export type Cell = string | number | null;
/** One output row: `<Dim>` code + `<Dim>_titel`, then one key per measure column. */
export type Row = Record<string, Cell>;

/** A table in the CBS (or dataderden) catalog. */
export interface CatEntry {
  id: string;
  title: string;
  short?: string;
  lang: string;
  catalog: string;
  /** YYYY-MM-DD, of the backend that serves the table. */
  modified: string;
  /** The full Modified timestamp: cache validity compares this, so a second publication on the same day invalidates. */
  stamp: string;
  freq?: string;
  period?: string;
  rows?: number;
  /** v4's ObservationCount: tells a partly filled "Gebieden in Nederland" from a complete one. Not for output. */
  observations?: number;
  /** Regulier | Gediscontinueerd | Vervallen | Regular | Discontinued */
  status: string;
  /** Served by datasets.cbs.nl (v4). */
  v4: boolean;
  /** v3 host. */
  host: string;
  /** v4's Modified when v4 lags v3 for this table (then `v4` is false: served from v3). */
  v4Behind?: string;
}

export interface Group {
  id: string;
  title: string;
  parent: string | null;
}

export interface Code {
  id: string;
  title: string;
  group?: string | null;
  status?: string;
  /** Abolished region (merged gemeente, …): its description starts with "Opgeheven per". Name lookups prefer current codes. */
  opgeheven?: true;
}

export interface Dim {
  id: string;
  title: string;
  /** Dimension | GeoDimension | GeoDetailDimension | TimeDimension */
  kind: string;
  groups?: boolean;
  mapYear?: string | null;
}

export interface Measure {
  /** v4 Measure code or v3 topic key. */
  id: string;
  /** Output column name (title slug, unique per table). */
  key: string;
  title: string;
  /** Measure-group path, " › "-joined. */
  group?: string;
  unit?: string;
  decimals?: number;
  /** Long | Double | String | … */
  type?: string;
  /** CBS presents it as relative (an average or median, though the unit looks like a count's). */
  relative?: true;
}

export interface Meta {
  id: string;
  backend: "v4" | "v3";
  /** Version of the stored v4 metadata's fields. */
  shape?: number;
  /** v3 host (unused for v4). */
  host: string;
  catalog: string;
  title: string;
  summary?: string;
  modified: string;
  /** The catalog entry's full Modified timestamp (cache validity). */
  stamp: string;
  status: string;
  period?: string;
  freq?: string;
  dims: Dim[];
  measures: Measure[];
  /** v3 DefaultSelection codes per dimension. */
  defaults?: Record<string, string[]>;
  bron: string;
  /** Passed on as `let` (e.g. served from v3 because v4 lags). */
  note?: string;
  /** Set while fetching only: an optional part failed non-definitively, so this value is answered but never stored. */
  partial?: true;
}

export interface CodeList {
  codes: Code[];
  groups: Group[];
  /** v3 only: fixed key width (keys are space-padded on the server). */
  width?: number;
}

/** Server-side selection of one dimension. Neither codes nor prefix = all codes; `wide` = expanded from a group/prefix/`*`. */
export interface Sel {
  codes?: string[];
  prefix?: string[];
  wide?: boolean;
}

export interface Query {
  meta: Meta;
  /** Every dimension present; {} = all codes. */
  sel: Record<string, Sel>;
  measures: Measure[];
  /** Server-side ranking (v4) on the single measure. */
  top?: { n: number; desc: boolean };
  /** Set when time took its default and newer months or quarters exist. */
  newer?: string;
  /** Code lists already loaded by buildQuery (saves re-reading them from the cache). */
  cls?: Record<string, CodeList>;
}

/**
 * What a handler has already read for one table, handed down so the next step does not read it again. `cls` is valid
 * for `meta` only (the same object): a step that switches to another Meta must load its own code lists.
 */
export interface Loaded {
  meta: Meta;
  /** Code lists by dimension id; a step that loads one adds it. */
  cls: Record<string, CodeList>;
}

export interface Column {
  /** Measure id, or "berekend" for a column computed client-side. */
  id: string;
  titel: string;
  eenheid?: string;
  groep?: string;
  /** Kerncijfers wijken en buurten: the table year this column comes from. */
  jaar?: string;
}

export interface Result {
  tabel: string;
  titel: string;
  bron: string;
  /** When CBS last changed the table (YYYY-MM-DD), not the period the figures cover. */
  gewijzigd?: string;
  api: "v4" | "v3";
  /** Dimensions fixed to one code → "Title (code)": what the numbers are filtered on. */
  vast: Record<string, string>;
  kolommen: Record<string, Column>;
  rijen: Row[];
  /** Provisional periods in the selection ([] = none); only for tables with a time dimension. */
  voorlopig?: string[];
  /** compareTo: the period the values were compared with, "Title (code)"; `vast` holds the other one. */
  vergelekenMet?: string;
  /** perInhabitant: the tables the inwoners come from. */
  inwonersBron?: string[];
  /**
   * aggregateTo: the region type, the Gebieden in Nederland tables used, regions left null, gemeenten outside the
   * indeling, regions whose members differ between compared periods.
   */
  aggregatie?: { naar: string; indeling: string[]; ontbrekend?: string[]; nietIngedeeld?: string[]; ledenGewijzigd?: string[] };
  /** All-null rows dropped (historical codes in a group/prefix selection). */
  legeRijenWeggelaten?: number;
  /** A note to pass on. */
  let?: string;
}
