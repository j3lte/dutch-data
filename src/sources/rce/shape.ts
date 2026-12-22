/** Query rows → monuments: the rows of one monument are grouped by kind of fact and deduplicated. */
import { metres, wktPoint } from "../../lib/geo.ts";
import { round } from "../../lib/numbers.ts";
import { pageUrl, type Row } from "./client.ts";
import { cleanLabel } from "./functions.ts";
import { STATUS } from "./queries.ts";

export type Status = "rijksmonument" | "geen rijksmonument" | "voorbeschermd" | "onbekend";

/** Checked in this order: a monument that also carries "geen" or "voorbeschermd" is never presented as protected. */
const STATUS_ORDER: readonly (readonly [string, Status])[] = [
  [STATUS.geen, "geen rijksmonument"],
  [STATUS.voorbeschermd, "voorbeschermd"],
  [STATUS.rijksmonument, "rijksmonument"],
];

export function statusOf(iris: readonly string[]): Status {
  const ids = new Set(iris.map((i) => i.slice(i.lastIndexOf("/") + 1)));
  return STATUS_ORDER.find(([id]) => ids.has(id))?.[1] ?? "onbekend";
}

export interface RegisterAddress {
  straat?: string;
  huisnummer?: string;
  huisletter?: string;
  toevoeging?: string;
  postcode?: string;
  woonplaats?: string;
  vbo?: string;
}

/** The BAG address a caller asked about. */
export interface AskedAddress {
  huisnummer: string;
  huisletter: string;
  toevoeging: string;
  vbo: string;
}

const NUMBER_AND_REST = /^\s*(\d+)(.*)$/;
const SEPARATORS = /[^A-Z0-9]/g;
const LEADING_ZEROS = /(^|[A-Z])0+(?=\d)/g;
const DIGITS = /^\d+$/;

/** A letter and toevoeging as one comparable text: no separators, no leading zeros ("A-01" → "A1"). */
function suffix(text: string): string {
  return text.toUpperCase().replace(SEPARATORS, "").replace(LEADING_ZEROS, "$1");
}

/**
 * The numbers with their suffix in a register address. The huisnummer can be "2 A", "1 D 1", "2 /1" or "9 + 9a"; its
 * own letter and toevoeging fields win when present.
 */
function partsOf(a: RegisterAddress): { nummer: string; suffix: string }[] {
  const own = a.huisletter || a.toevoeging ? suffix(`${a.huisletter ?? ""}-${a.toevoeging ?? ""}`) : undefined;
  return (a.huisnummer ?? "").split("+").flatMap((part) => {
    const [, nummer, rest = ""] = NUMBER_AND_REST.exec(part) ?? [];
    return nummer ? [{ nummer, suffix: own ?? suffix(rest) }] : [];
  });
}

/** `exact`: this address. `plain`: the number without the asked letter or toevoeging, which may include it. */
export type AddressMatch = "exact" | "plain" | undefined;

/** Whether a register address covers the asked one. A plain number that is another BAG object does not. */
export function matchAddress(a: RegisterAddress, asked: AskedAddress): AddressMatch {
  if (asked.vbo && a.vbo === asked.vbo) return "exact";
  const wanted = suffix(`${asked.huisletter}-${asked.toevoeging}`);
  const same = partsOf(a).filter((p) => p.nummer === asked.huisnummer);
  if (same.some((p) => p.suffix === wanted)) return "exact";
  const otherObject = !!a.vbo && !!asked.vbo;
  return same.some((p) => !p.suffix) && !otherObject ? "plain" : undefined;
}

function houseNumber(a: RegisterAddress): string {
  const n = a.huisnummer ?? "";
  return DIGITS.test(n) ? `${n}${a.huisletter ?? ""}${a.toevoeging ? `-${a.toevoeging}` : ""}` : n;
}

export function addressLine(a: RegisterAddress): string {
  const street = [a.straat, houseNumber(a)].filter(Boolean).join(" ");
  const place = [a.postcode, a.woonplaats].filter(Boolean).join(" ");
  return [street, place].filter(Boolean).join(", ");
}

/** The rows of one monument per kind of fact. */
export type Facts = ReadonlyMap<string, Row[]>;

/** Rows with a ?nr, grouped by monument and then by ?k; identical rows are kept once. */
export function byMonument(rows: readonly Row[]): Map<string, Map<string, Row[]>> {
  const out = new Map<string, Map<string, Row[]>>();
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r.nr || !r.k) continue;
    const id = JSON.stringify(r);
    if (seen.has(id)) continue;
    seen.add(id);
    let facts = out.get(r.nr);
    if (!facts) out.set(r.nr, (facts = new Map()));
    const list = facts.get(r.k);
    if (list) list.push(r);
    else facts.set(r.k, [r]);
  }
  return out;
}

/** The distinct ?a values of one kind of fact. */
function texts(facts: Facts, k: string): string[] {
  return [...new Set((facts.get(k) ?? []).flatMap((r) => (r.a ? [r.a] : [])))];
}

export function addressesOf(facts: Facts): RegisterAddress[] {
  return (facts.get("adres") ?? []).map((r) => ({
    ...(r.a ? { straat: r.a } : {}),
    ...(r.b ? { huisnummer: r.b } : {}),
    ...(r.c ? { postcode: r.c } : {}),
    ...(r.d ? { woonplaats: r.d } : {}),
    ...(r.e ? { huisletter: r.e } : {}),
    ...(r.f ? { toevoeging: r.f } : {}),
    ...(r.g ? { vbo: r.g } : {}),
  }));
}

const BY_NUMBER = new Intl.Collator("nl", { numeric: true });

/** Function labels without their code suffixes, each once. */
function functions(facts: Facts, k: string): string[] {
  return [...new Set(texts(facts, k).map(cleanLabel))];
}

/** The one address of a list row, from the query's "street|number|postcode|place|letter|addition". */
function fromKey(key: string): RegisterAddress {
  const [straat, huisnummer, postcode, woonplaats, huisletter, toevoeging] = key.split("|").map((v) => v || undefined);
  return { ...(straat ? { straat } : {}), ...(huisnummer ? { huisnummer } : {}), ...(postcode ? { postcode } : {}), ...(woonplaats ? { woonplaats } : {}), ...(huisletter ? { huisletter } : {}), ...(toevoeging ? { toevoeging } : {}) };
}

function addressLines(facts: Facts): string[] {
  return [...new Set(addressesOf(facts).map(addressLine))].filter(Boolean).sort(BY_NUMBER.compare);
}

export interface Point {
  lat: number;
  lon: number;
}

/** The register stores each point twice with tiny differences: the first one, to 6 decimals. */
export function pointOf(wkt: string | undefined): Point | undefined {
  const p = wktPoint(wkt);
  return p ? { lon: round(p[0], 6), lat: round(p[1], 6) } : undefined;
}

/** [number, whole metres] of the box query's monuments within the radius, nearest first. */
export function within(rows: readonly Row[], at: Point, radiusM: number): [string, number][] {
  const out: [string, number][] = [];
  for (const r of rows) {
    const p = pointOf(r.a);
    if (!r.nr || !p) continue;
    const d = metres(at, p);
    if (d <= radiusM) out.push([r.nr, d]);
  }
  return out.sort((a, b) => a[1] - b[1] || Number(a[0]) - Number(b[0])).map(([nr, d]) => [nr, Math.round(d)]);
}

const HEADING = /^\s*(?:inleiding|omschrijving|waardering)\b[\s:.]*/i;
const WHITESPACE = /\s+/g;
const BEGIN_CHARS = 90;

/** The first words of a description, for a monument without a name. */
function firstWords(facts: Facts): string | null {
  const t = texts(facts, "begin")[0]?.replace(HEADING, "").replace(WHITESPACE, " ").trim();
  if (!t) return null;
  if (t.length <= BEGIN_CHARS) return t;
  return `${t.slice(0, BEGIN_CHARS).replace(/\s\S*$/, "")}…`;
}

export interface ListRow {
  nummer: string;
  status?: Status;
  naam: string | null;
  adres: string | null;
  meerAdressen: number;
  gemeente: string | null;
  functie: string | null;
  lat: number | null;
  lon: number | null;
  pagina: string;
}

/** One row of a list. `status` is given only where it is not plainly "rijksmonument". */
export function listRow(nummer: string, facts: Facts): ListRow {
  const one = facts.get("eenAdres")?.[0];
  const point = pointOf(texts(facts, "punt")[0]);
  const status = statusOf(texts(facts, "status"));
  return {
    nummer,
    ...(status === "rijksmonument" ? {} : { status }),
    naam: texts(facts, "naam")[0] ?? firstWords(facts),
    adres: (one?.a && addressLine(fromKey(one.a))) || null,
    meerAdressen: Math.max(0, Number(one?.b ?? 0) - 1),
    gemeente: texts(facts, "gemeente")[0] ?? null,
    functie: functions(facts, "functie").join("; ") || null,
    lat: point?.lat ?? null,
    lon: point?.lon ?? null,
    pagina: pageUrl(nummer),
  };
}

export interface Period {
  gebeurtenis: string | null;
  van: number | null;
  tot: number | null;
  naam: string | null;
  rol: string | null;
}

function year(date: string | undefined): number | null {
  const y = Number.parseInt(date ?? "", 10);
  return Number.isFinite(y) ? y : null;
}

function periods(facts: Facts): Period[] {
  const out = new Map<string, Period>();
  for (const r of facts.get("periode") ?? []) {
    const p: Period = { gebeurtenis: r.a && r.a !== "niet bepaald" ? r.a : null, van: year(r.b), tot: year(r.c), naam: r.d ?? null, rol: r.e ?? null };
    if (p.van === null && p.tot === null && p.naam === null) continue;
    out.set(JSON.stringify(p), p);
  }
  return [...out.values()].sort((a, b) => (a.van ?? Infinity) - (b.van ?? Infinity));
}

export interface Complex {
  nummer: string;
  naam: string | null;
  aantalAndere: number;
  onderdelen: { nummer: string; naam: string | null; status: Status; pagina: string }[];
}

/** The parts of a complex by number, at most `max`, from rows with a part's number, name and status. */
export function partsList(rows: readonly { nummer: string; naam: string | undefined; status: string | undefined }[], max: number): { aantal: number; onderdelen: Complex["onderdelen"] } {
  const parts = new Map<string, { naam: string | null; status: string[] }>();
  for (const r of rows) {
    const part = parts.get(r.nummer) ?? { naam: r.naam ?? null, status: [] };
    if (r.status) part.status.push(r.status);
    parts.set(r.nummer, part);
  }
  const numbers = [...parts.keys()].sort(BY_NUMBER.compare);
  return {
    aantal: numbers.length,
    onderdelen: numbers.slice(0, max).map((n) => ({ nummer: n, naam: parts.get(n)?.naam ?? null, status: statusOf(parts.get(n)?.status ?? []), pagina: pageUrl(n) })),
  };
}

/** The complexes a monument is part of, with their other parts: a few monuments are in two. */
function complexesOf(facts: Facts, max: number): Complex[] {
  const rows = facts.get("complex") ?? [];
  const numbers = [...new Set(rows.flatMap((r) => (r.a ? [r.a] : [])))].sort(BY_NUMBER.compare);
  return numbers.map((nummer) => {
    const own = rows.filter((r) => r.a === nummer);
    const { aantal, onderdelen } = partsList(own.flatMap((r) => (r.c ? [{ nummer: r.c, naam: r.d, status: r.e }] : [])), max);
    return { nummer, naam: own.find((r) => r.b)?.b ?? null, aantalAndere: aantal, onderdelen };
  });
}

function present<T>(key: string, list: T[]): Record<string, T[]> {
  return list.length ? { [key]: list } : {};
}

export interface DetailOptions {
  maxTekens: number;
  maxOnderdelen: number;
}

function description(facts: Facts, max: number): { omschrijving?: string; omschrijvingTekens?: number } {
  const full = texts(facts, "omschrijving").join("\n\n").trim();
  if (!full) return {};
  return full.length > max ? { omschrijving: `${full.slice(0, max)}…`, omschrijvingTekens: full.length } : { omschrijving: full };
}

const OWMS = /^.*\//;
const PROVINCE_TAIL = /_\(provincie\)$/;

export function provinceName(iri: string): string {
  const name = iri.replace(OWMS, "").replace(PROVINCE_TAIL, "");
  return name === "Fryslan" ? "Friesland" : name;
}

/** Everything about one monument. */
export function detail(nummer: string, facts: Facts, o: DetailOptions) {
  const status = statusOf(texts(facts, "status"));
  const lines = addressLines(facts);
  const point = pointOf(texts(facts, "punt")[0]);
  const provincie = texts(facts, "provincie")[0];
  const aantalAdressen = Number(texts(facts, "aantalAdressen")[0] ?? lines.length);
  const ingeschreven = texts(facts, "ingeschreven").sort()[0];
  return {
    nummer,
    rijksmonument: status === "rijksmonument",
    status,
    naam: texts(facts, "naam")[0] ?? null,
    ...present("aard", texts(facts, "aard")),
    ...present("adressen", lines),
    ...(aantalAdressen > lines.length ? { aantalAdressen } : {}),
    gemeente: texts(facts, "gemeente")[0] ?? null,
    ...(provincie ? { provincie: provinceName(provincie) } : {}),
    ...present("oorspronkelijkeFunctie", functions(facts, "functie")),
    ...present("huidigeFunctie", functions(facts, "huidig")),
    ...present("stijl", texts(facts, "stijl")),
    ...present("periodes", periods(facts)),
    ...(ingeschreven ? { ingeschreven } : {}),
    ...description(facts, o.maxTekens),
    ...present("complexen", complexesOf(facts, o.maxOnderdelen)),
    ...(point ?? {}),
    ...present("bagVerblijfsobjecten", [...new Set(addressesOf(facts).flatMap((a) => (a.vbo ? [a.vbo] : [])))].sort()),
    pagina: pageUrl(nummer),
  };
}
