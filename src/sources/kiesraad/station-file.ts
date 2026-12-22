/**
 * The polling-station CSV of one election (data.overheid.nl, publisher Kiesraad: research data, not the official
 * result), reduced to a compact value to cache. One row per station and list; up to 425 000 rows.
 * A gemeente can be missing from the file, or be left out here (NAMELESS_BLANK).
 */
import { Buffer } from "node:buffer";
import { Data, Effect } from "effect";
import { splitCsvLine } from "../../lib/csv.ts";
import { streamZipEntry } from "../../lib/zip.ts";
import type { ZipError } from "../../lib/zip.ts";

export interface Stembureau {
  /** `SB<n>`. Not unique: in TK2021 the early-voting stations of some gemeenten reuse SB1. */
  code: string;
  naam: string;
  postcode: string | null;
  /** Votes per list, in the order of the group's `lijsten`. */
  stemmen: number[];
}

export interface StationGroep {
  /** The file's own value (`AB2023_HunzeenAas`); null outside the waterschap elections. */
  waterschap: string | null;
  lijsten: string[];
  stembureaus: Stembureau[];
}

export interface StationGemeente {
  naam: string;
  /** One group, or one per waterschap: a gemeente can lie in two, with different lists. */
  groepen: StationGroep[];
}

/** By gemeente code, 4 digits. */
export type StationFile = Record<string, StationGemeente>;

export class StationFileError extends Data.TaggedError("StationFileError")<{ message: string }> {}

const COLUMNS = ["GemeenteCode", "GemeenteNaam", "Postcode", "StembureauNaam", "StembureauCode", "PartijNaam", "AantalStemmen"] as const;
type Column = (typeof COLUMNS)[number];
type Columns = Record<Column, number> & { Waterschap: number; width: number };
type Row = Record<Column, string> & { Waterschap: string | null };

/**
 * GR2014 Leeuwarderadeel: every row is this "list", 86 per station: per-candidate counts with subtotals mixed in and
 * no party name. Their sum is twice the real total, so a gemeente with such a station is left out.
 */
const NAMELESS_BLANK = "Blanco (lijst )";
/** GR2014 and GR2018 name it `..._Per_Gemeente_Per_Stembureau.csv`. */
const STATION_ENTRY = /Per_Stembureau\.csv$/i;
/** The largest is TK2021: 41 MB. */
const MAX_CSV_BYTES = 64 * 1024 * 1024;
const MAX_LINE = 64 * 1024;
/** AB2023 has rows without a list name (Borsele), in the per-gemeente file too. */
const UNNAMED_LIST = "(lijst zonder naam)";
const GEMEENTE_CODE = /^\d{1,4}$/;
const VOTES = /^\d+$/;
/** Also the broken ones: "(postcode: 7001)", "(postcode: 4731 LV Oude)". */
const POSTCODE_SUFFIX = /\s*\(postcode:[^()]*\)\s*$/;
const PREFIX = /^Stembureau\s+(?=\S)/;
const POSTCODE = /^\d{4}[A-Z]{2}/;

function readHeader(line: string): Columns {
  const names = splitCsvLine(line, ";");
  const at = new Map(names.map((name, i) => [name.trim(), i]));
  const columns = { Waterschap: at.get("Waterschap") ?? -1, width: names.length } as Columns;
  for (const name of COLUMNS) {
    const i = at.get(name);
    if (i === undefined) throw new StationFileError({ message: `unexpected station file: no column ${name}` });
    columns[name] = i;
  }
  return columns;
}

function readRow(line: string, columns: Columns, lineNo: number): Row {
  const values = splitCsvLine(line, ";");
  if (values.length !== columns.width) throw new StationFileError({ message: `station file line ${lineNo}: ${values.length} values, expected ${columns.width}` });
  const row = { Waterschap: columns.Waterschap < 0 ? null : (values[columns.Waterschap] as string) } as Row;
  for (const name of COLUMNS) row[name] = values[columns[name]] as string;
  if (!GEMEENTE_CODE.test(row.GemeenteCode) || !VOTES.test(row.AantalStemmen)) {
    throw new StationFileError({ message: `station file line ${lineNo}: no gemeente code or vote count` });
  }
  return row;
}

function stationName(raw: string): string {
  const trimmed = raw.trim();
  const name = trimmed.replace(POSTCODE_SUFFIX, "") || trimmed;
  return name.replace(PREFIX, "");
}

function postcode(raw: string): string | null {
  const compact = raw.replace(/\s+/g, "");
  return POSTCODE.exec(compact.toUpperCase())?.[0] ?? (compact || null);
}

interface Group {
  out: StationGroep;
  lists: Map<string, number>;
  stations: Map<string, Stembureau>;
}

interface Builder {
  file: StationFile;
  groups: Map<string, Group>;
  /** Stations that had their nameless blank row. */
  blanks: Set<Stembureau>;
  /** Gemeente codes (4 digits) left out. */
  unusable: Set<string>;
}

function groupOf(builder: Builder, row: Row): Group {
  const key = `${row.GemeenteCode}\0${row.Waterschap}`;
  let group = builder.groups.get(key);
  if (!group) {
    const code = row.GemeenteCode.padStart(4, "0");
    const gemeente = (builder.file[code] ??= { naam: row.GemeenteNaam, groepen: [] });
    group = { out: { waterschap: row.Waterschap, lijsten: [], stembureaus: [] }, lists: new Map(), stations: new Map() };
    gemeente.groepen.push(group.out);
    builder.groups.set(key, group);
  }
  return group;
}

function listIndex(group: Group, name: string): number {
  let index = group.lists.get(name);
  if (index === undefined) {
    index = group.out.lijsten.push(name) - 1;
    group.lists.set(name, index);
  }
  return index;
}

/** A station is its code, name and postcode together: the code or the name alone is shared by several. */
function stationOf(group: Group, row: Row): Stembureau {
  const key = `${row.StembureauCode}\0${row.StembureauNaam}\0${row.Postcode}`;
  let station = group.stations.get(key);
  if (!station) {
    station = { code: row.StembureauCode, naam: stationName(row.StembureauNaam), postcode: postcode(row.Postcode), stemmen: [] };
    group.out.stembureaus.push(station);
    group.stations.set(key, station);
  }
  return station;
}

function addRow(builder: Builder, row: Row): void {
  const group = groupOf(builder, row);
  const index = listIndex(group, row.PartijNaam.trim() || UNNAMED_LIST);
  const station = stationOf(group, row);
  if (row.PartijNaam === NAMELESS_BLANK) {
    if (builder.blanks.has(station)) builder.unusable.add(row.GemeenteCode.padStart(4, "0"));
    builder.blanks.add(station);
  }
  const votes = station.stemmen;
  // no holes: they would become null in JSON
  while (votes.length <= index) votes.push(0);
  // added, not assigned: two rows of one list in a station are both votes
  votes[index] = (votes[index] as number) + Number(row.AantalStemmen);
}

/** Lists first seen after a station: it got no row for them. */
function padVotes(groups: Map<string, Group>): void {
  for (const { out } of groups.values()) {
    for (const station of out.stembureaus) while (station.stemmen.length < out.lijsten.length) station.stemmen.push(0);
  }
}

export interface StationReducer {
  /** The next bytes of the CSV, cut anywhere. Throws StationFileError. */
  push(chunk: Uint8Array): void;
  /** Call once, after the last chunk. Throws StationFileError. */
  finish(): StationFile;
}

/**
 * Reduces the CSV (UTF-8, `;`, optional BOM and quotes, CRLF or LF) as it arrives. Lines are cut in the bytes and
 * decoded one at a time: a newline byte is never part of another character, the file (41 MB) never becomes one string,
 * and a short name cut from a line keeps only that line alive.
 */
export function stationReducer(): StationReducer {
  const builder: Builder = { file: {}, groups: new Map(), blanks: new Set(), unusable: new Set() };
  let columns: Columns | undefined;
  let lineNo = 0;
  let rest: Buffer = Buffer.alloc(0);

  function take(bytes: Buffer, from: number, to: number): void {
    const line = bytes.toString("utf8", from, bytes[to - 1] === 13 ? to - 1 : to);
    if (++lineNo === 1) columns = readHeader(line.charCodeAt(0) === 0xfeff ? line.slice(1) : line);
    else if (line) addRow(builder, readRow(line, columns as Columns, lineNo));
  }

  return {
    push(chunk) {
      const bytes = rest.length ? Buffer.concat([rest, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      let from = 0;
      for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, from)) {
        take(bytes, from, end);
        from = end + 1;
      }
      // a copy: the chunk is not ours to keep
      rest = Buffer.from(bytes.subarray(from));
      // without this, input with no newline would be copied again at every chunk
      if (rest.length > MAX_LINE) throw new StationFileError({ message: `unexpected station file: a line over ${MAX_LINE} bytes` });
    },
    finish() {
      if (rest.length) take(rest, 0, rest.length);
      if (lineNo === 0) readHeader("");
      if (builder.groups.size === 0) throw new StationFileError({ message: "station file has no rows" });
      padVotes(builder.groups);
      for (const code of builder.unusable) delete builder.file[code];
      return builder.file;
    },
  };
}

/** The whole CSV at once. */
export function reduceStations(csv: Uint8Array): StationFile {
  const reducer = stationReducer();
  reducer.push(csv);
  return reducer.finish();
}

function asStationError(e: unknown): StationFileError {
  return e instanceof StationFileError ? e : new StationFileError({ message: `station file could not be read: ${String(e)}` });
}

/** The reduced station file of a dataset ZIP, unpacked and reduced chunk by chunk. */
export const readStationZip = Effect.fn("kiesraad.readStationZip")(function* (zip: Uint8Array): Effect.fn.Return<StationFile, ZipError | StationFileError> {
  const reducer = stationReducer();
  yield* streamZipEntry(zip, (name) => STATION_ENTRY.test(name), { maxBytes: MAX_CSV_BYTES, sink: reducer.push, sinkError: asStationError });
  return yield* Effect.try({ try: () => reducer.finish(), catch: asStationError });
});
