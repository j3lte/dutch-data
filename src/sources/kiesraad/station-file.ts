/**
 * The polling-station CSV of one election (data.overheid.nl, publisher Kiesraad: research data, not the official
 * result), reduced to a compact value to cache. One row per station and list; up to 425 000 rows.
 */
import { Data } from "effect";
import { splitCsvLine } from "../../lib/csv.ts";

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
  const votes = stationOf(group, row).stemmen;
  // no holes: they would become null in JSON
  while (votes.length <= index) votes.push(0);
  // added, not assigned: a station can list several "Blanco (lijst )" (GR2014)
  votes[index] = (votes[index] as number) + Number(row.AantalStemmen);
}

/** Lists first seen after a station: it got no row for them. */
function padVotes(groups: Map<string, Group>): void {
  for (const { out } of groups.values()) {
    for (const station of out.stembureaus) while (station.stemmen.length < out.lijsten.length) station.stemmen.push(0);
  }
}

/** The line starting at `from`, without its CR, and where the next one starts. Lazy: the files reach 41 MB. */
function lineAt(text: string, from: number): { line: string; next: number } {
  const found = text.indexOf("\n", from);
  const end = found < 0 ? text.length : found;
  return { line: text.slice(from, text.charCodeAt(end - 1) === 13 ? end - 1 : end), next: end + 1 };
}

/** Reduce the CSV text (`;`, optional BOM and quotes, CRLF or LF). Throws StationFileError on anything else. */
export function reduceStations(csv: string): StationFile {
  const header = lineAt(csv, csv.charCodeAt(0) === 0xfeff ? 1 : 0);
  const columns = readHeader(header.line);
  const builder: Builder = { file: {}, groups: new Map() };
  let lineNo = 1;
  for (let at = header.next; at < csv.length; ) {
    const { line, next } = lineAt(csv, at);
    at = next;
    lineNo++;
    if (line) addRow(builder, readRow(line, columns, lineNo));
  }
  if (builder.groups.size === 0) throw new StationFileError({ message: "station file has no rows" });
  padVotes(builder.groups);
  return builder.file;
}
