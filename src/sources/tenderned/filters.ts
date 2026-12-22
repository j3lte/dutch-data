/**
 * The shared filter block of tenderned_search and tenderned_count → the API's query entries. Pure: bad input throws a
 * ToolInputError (run it through `fromPure`). The API ignores unknown parameters, answers 422 for an unknown code and
 * 400 for a malformed CPV, so everything is validated and normalised here first.
 */
import { inputError } from "../../core/errors.ts";
import { unitBounds, type DayRange } from "../../lib/dates.ts";
import { BUYER_TYPES, CONTRACT_TYPES, NATURES, NOTICE_TYPES, PROCEDURES, REGIONS, SCOPES, lookupCode, nutsVintages, resolveCode, type CodeTable } from "./codes.ts";

export type Entries = [key: string, value: string][];

export interface Filters {
  zoek?: string | undefined;
  opdrachtgever?: readonly string[] | undefined;
  soortOpdrachtgever?: readonly string[] | undefined;
  publicatieType?: readonly string[] | undefined;
  procedure?: readonly string[] | undefined;
  typeOpdracht?: readonly string[] | undefined;
  niveau?: string | undefined;
  aard?: readonly string[] | undefined;
  cpv?: readonly string[] | undefined;
  regio?: readonly string[] | undefined;
  van?: string | undefined;
  tot?: string | undefined;
  sluitingVan?: string | undefined;
  sluitingTot?: string | undefined;
  open?: boolean | undefined;
}

/** Longest search text the tool takes. */
export const MAX_ZOEK = 200;
/** Most CPV codes in one call, and most buyer ids one call may filter on. */
export const MAX_CPV = 10;
export const MAX_BUYERS = 25;

type ListKey = "soortOpdrachtgever" | "publicatieType" | "procedure" | "typeOpdracht" | "aard";

/** List filters that are a plain code table, in the order they go into the query. */
const LIST_CLAUSES: readonly (readonly [key: ListKey, api: string, table: CodeTable])[] = [
  ["soortOpdrachtgever", "typeAanbestedendeDienst", BUYER_TYPES],
  ["publicatieType", "publicatieType", NOTICE_TYPES],
  ["procedure", "procedure", PROCEDURES],
  ["typeOpdracht", "typeOpdracht", CONTRACT_TYPES],
  ["aard", "aardVanDeOpdracht", NATURES],
];

const CPV = /^(\d{8})(?:-(\d))?$/;
const NUTS = /^NL[0-9A-Z]{1,3}$/;

/** Codes of one list filter, in the order given, each once. */
export function codesOf(t: CodeTable, values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).map((v) => resolveCode(t, v)))];
}

/**
 * A CPV as the API wants it: 8 digits, a dash, a check digit. The API does not validate the check digit (72000000-0,
 * -5 and -9 give the same 13 093 hits) and the filter includes all sub-codes, so a bare code gets `-0`.
 */
export function cpvParam(value: string): string {
  const m = CPV.exec(value.trim());
  if (!m) throw inputError(`cpv "${value}" is not a CPV code`, "Use 8 digits, e.g. 72000000 (IT services) or 72000000-5. Sub-codes are included.");
  return `${m[1]}-${m[2] ?? "0"}`;
}

/** A province name or a NUTS code (NL35, NL350) → the NUTS codes to ask for: two where a region was renumbered. */
export function regionCodes(value: string): readonly string[] {
  const v = value.trim();
  const nuts = v.toUpperCase();
  const code = NUTS.test(nuts) ? nuts : lookupCode(REGIONS, v);
  if (code === undefined) throw inputError(`regio "${value}" is not a province or NUTS code`, `Use a province (${REGIONS.rows.map((r) => r[1]).join(", ")}) or a NUTS code like NL35 or NL350.`);
  return nutsVintages(code);
}

function listEntries(f: Filters, out: Entries): void {
  for (const [key, api, table] of LIST_CLAUSES) for (const c of codesOf(table, f[key])) out.push([api, c]);
  if (f.niveau !== undefined) out.push(["nationaalOfEuropees", resolveCode(SCOPES, f.niveau)]);
}

function codeEntries(f: Filters, out: Entries): void {
  const cpv = f.cpv ?? [];
  if (cpv.length > MAX_CPV) throw inputError(`${cpv.length} cpv codes is too many`, `Give at most ${MAX_CPV}.`);
  for (const c of new Set(cpv.map(cpvParam))) out.push(["cpvCodes", c]);
  for (const r of new Set((f.regio ?? []).flatMap(regionCodes))) out.push(["nutsCodes", r]);
}

/** First and last day of a pair of period parameters (each YYYY, YYYY-MM or YYYY-MM-DD), `from` before `to`. */
export function rangeOf(from: string | undefined, to: string | undefined, fromField: string, toField: string): Partial<DayRange> {
  const van = from === undefined ? undefined : unitBounds(from, fromField).van;
  const tot = to === undefined ? undefined : unitBounds(to, toField).tot;
  if (van !== undefined && tot !== undefined && van > tot) throw inputError(`${fromField} is after ${toField}`, `Give ${fromField} before ${toField} (both included).`);
  return { ...(van === undefined ? {} : { van }), ...(tot === undefined ? {} : { tot }) };
}

function periodEntries(f: Filters, out: Entries): void {
  const pub = rangeOf(f.van, f.tot, "van", "tot");
  if (pub.van) out.push(["publicatieDatumVanaf", pub.van]);
  if (pub.tot) out.push(["publicatieDatumTot", pub.tot]);
  const close = rangeOf(f.sluitingVan, f.sluitingTot, "sluitingVan", "sluitingTot");
  if (f.open && (close.van || close.tot)) throw inputError("open cannot be combined with sluitingVan or sluitingTot", "Use open alone for tenders still open, or sluitingVan/sluitingTot for a closing-date range.");
  if (close.van) out.push(["sluitingsDatumVanaf", close.van]);
  if (close.tot) out.push(["sluitingsDatumTot", close.tot]);
  if (f.open) out.push(["sluitingsDatumPreset", "TKM"]);
}

function textEntries(f: Filters, out: Entries): void {
  const zoek = f.zoek?.trim();
  if (zoek === undefined || zoek === "") return;
  if (zoek.length > MAX_ZOEK) throw inputError(`zoek is ${zoek.length} characters`, `Use at most ${MAX_ZOEK}.`);
  out.push(["search", zoek]);
}

/** The query entries of the filters; `buyerIds` are the resolved 32-hex ids of `opdrachtgever` (repeated key = OR). */
export function filterEntries(f: Filters, buyerIds: readonly string[] = []): Entries {
  const out: Entries = [];
  textEntries(f, out);
  for (const id of buyerIds) out.push(["aanbestedendeDienstId", id]);
  listEntries(f, out);
  codeEntries(f, out);
  periodEntries(f, out);
  return out;
}

/** The entries as a query string (repeated keys kept, in order). */
export function queryString(entries: Entries): string {
  const p = new URLSearchParams();
  for (const [k, v] of entries) p.append(k, v);
  return p.toString();
}
