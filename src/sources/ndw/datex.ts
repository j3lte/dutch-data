/**
 * DATEX II v3 situations from NDW's actueel_beeld (and the bridge planning feed): one `sit:situation` holds one or
 * more `sit:situationRecord`s (roadworks: a speed limit plus lane closures). They become one Situation here: the most
 * specific soort of its records, the largest delay and queue, the first location found. Locations come as AlertC
 * codes (table 6.13/6.14, resolved through VILD by the callers) plus WGS84 (a point, or a `posList` of "lat lon" pairs).
 */
import { attr, elements, firstElement, firstText } from "../../lib/xml-scan.ts";

export type Soort = "file" | "ongeval" | "werk" | "evenement" | "overig";

export interface AlertC {
  primair: number | null;
  secundair: number | null;
  richting: string | null;
  tabel: string | null;
}

export interface Situation {
  id: string;
  soort: Soort;
  /** Record types (`AbnormalTraffic`, `Accident`, …), in record order. */
  types: string[];
  /** The records' *Type values (`stationaryTraffic`, `laneClosures`, …), in record order, without duplicates; "AbnormalTraffic" for such a record without one. */
  details: string[];
  start: string | null;
  eind: string | null;
  /** probabilityOfOccurrence `certain` on any record (planned roadworks are often `probable`, bridge plans `riskOf`). */
  zeker: boolean;
  vertragingS: number | null;
  fileLengteM: number | null;
  oorzaak: string | null;
  oorzaakTekst: string | null;
  alertc: AlertC;
  lat: number | null;
  lon: number | null;
  /** externalLocationCode (bridges: the RIS index, ISRS code). */
  extern: string | null;
  /** generalPublicComment, the operator's free text ("Pijlwagen", "Verkeer wordt omgeleid"); internal notes skipped. */
  opmerking: string | null;
  /** the source name: who reported it ("Gemeente Breda", "WNZ-Z [RWS West-Nederland Zuid District Zuid]") */
  beheerder: string | null;
}

const RANK: Record<Soort, number> = { overig: 0, evenement: 1, werk: 2, ongeval: 3, file: 4 };
const WORK_TYPES = new Set(["RoadOrCarriagewayOrLaneManagement", "SpeedManagement", "ReroutingManagement", "MaintenanceWorks", "ConstructionWorks", "Roadworks"]);
const DETAIL_RE = /<sit:(\w+Type)>(\w+)<\/sit:\1>/g;
// kinds that say nothing about what happens on the road; "other" is no detail either
const NO_DETAIL = new Set(["causeType", "persistenceDeterminationType", "mobilityType", "commentType"]);
const WORKS_TEXT = /werkzaamheden/i;
const FRACTION = /(\.\d{3})\d+/;
const FRESH_MS = 86_400_000;

/** DATEX times carry up to 9 fraction digits; Date.parse wants at most 3. */
export function isoMs(s: string | null): number | null {
  if (s === null) return null;
  const ms = Date.parse(s.replace(FRACTION, "$1"));
  return Number.isFinite(ms) ? ms : null;
}

/** A jam record that started under 24 hours before the feed: today's traffic, not the bare record long-running works carry. */
function freshJam(type: string, rec: string, publication: number | null): boolean {
  if (type !== "AbnormalTraffic" || publication === null) return false;
  const start = isoMs(firstText(rec, "com:overallStartTime") ?? null);
  return start !== null && publication - start < FRESH_MS;
}

/** Roadworks: a works record, or traffic management caused by roadMaintenance or described as "…werkzaamheden". */
function recordSoort(type: string, cause: string | null, causeText: string | null): Soort {
  if (type === "AbnormalTraffic") return "file";
  if (type === "Accident") return "ongeval";
  if (type === "PublicEvent") return "evenement";
  if (type === "MaintenanceWorks" || type === "ConstructionWorks") return "werk";
  if (WORK_TYPES.has(type) && (cause === "roadMaintenance" || WORKS_TEXT.test(causeText ?? ""))) return "werk";
  return "overig";
}

// Not lib/numbers `num`: that takes numbers only; this parses XML text and maps "" / blank to null (travel.ts' copy does not).
function num(s: string | undefined): number | null {
  if (s === undefined || s.trim() === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function maxOf(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function pointCode(rec: string, which: "Primary" | "Secondary"): number | null {
  const el = firstElement(rec, `loc:alertCMethod4${which}PointLocation`) ?? firstElement(rec, `loc:alertCMethod2${which}PointLocation`);
  return el ? num(firstText(el.inner, "loc:specificLocation")) : null;
}

function alertc(rec: string): AlertC {
  return {
    primair: pointCode(rec, "Primary"),
    secundair: pointCode(rec, "Secondary"),
    richting: firstText(rec, "loc:alertCDirectionCoded") ?? null,
    tabel: firstText(rec, "loc:alertCLocationTableNumber") ?? null,
  };
}

// sticky: it must match at the first posList only (an empty first list gives no position, not the next list's)
const POS_LIST_RE = /<loc:posList(?:\s[^>]*)?>\s*([^\s<]+)(?:\s+([^\s<]+))?/y;

export function position(rec: string): { lat: number | null; lon: number | null } {
  const lat = num(firstText(rec, "loc:latitude"));
  const lon = num(firstText(rec, "loc:longitude"));
  if (lat !== null && lon !== null) return { lat, lon };
  // the first pair of the posList, read in place instead of extracting and splitting the whole list
  POS_LIST_RE.lastIndex = Math.max(0, rec.indexOf("<loc:posList"));
  const m = rec.includes("<loc:posList") ? POS_LIST_RE.exec(rec) : null;
  return { lat: num(m?.[1]), lon: num(m?.[2]) };
}

function details(rec: string, into: string[], seen: Set<string>): void {
  for (const m of rec.matchAll(DETAIL_RE)) {
    const [, kind, value] = m;
    if (!kind || !value || value === "other" || NO_DETAIL.has(kind) || seen.has(value)) continue;
    seen.add(value);
    into.push(value);
  }
}

function valueIn(rec: string, tag: string): string | null {
  const el = firstElement(rec, tag);
  return el ? (firstText(el.inner, "com:value") ?? null) : null;
}

/** The first generalPublicComment that is not an internal note (planned works carry the contractor's notes too). */
function publicComment(rec: string): string | null {
  for (const c of elements(rec, "sit:generalPublicComment")) {
    if (firstText(c.inner, "sit:commentType") === "internalNote") continue;
    const text = firstText(c.inner, "com:value");
    if (text) return text;
  }
  return null;
}

function addTexts(s: Situation, rec: string): void {
  s.opmerking ??= publicComment(rec);
  s.beheerder ??= valueIn(rec, "sit:source");
}

function empty(id: string): Situation {
  return {
    id,
    soort: "overig",
    types: [],
    details: [],
    start: null,
    eind: null,
    zeker: false,
    vertragingS: null,
    fileLengteM: null,
    oorzaak: null,
    oorzaakTekst: null,
    alertc: { primair: null, secundair: null, richting: null, tabel: null },
    lat: null,
    lon: null,
    extern: null,
    opmerking: null,
    beheerder: null,
  };
}

function hasPlace(s: Situation): boolean {
  return s.alertc.primair !== null || s.lat !== null;
}

/** Slow or stationary traffic must stay visible when the situation is not a file. */
function keepAbnormal(s: Situation, type: string, seen: Set<string>): void {
  if (type !== "AbnormalTraffic" || seen.has(type)) return;
  seen.add(type);
  s.details.push(type);
}

/** The record's type, for the caller to judge the record by. */
function addRecord(s: Situation, open: string, rec: string, seen: Set<string>, soorten: Set<Soort>): string {
  const type = (attr(open, "xsi:type") ?? "").replace(/^sit:/, "");
  const cause = firstText(rec, "sit:causeType") ?? null;
  const text = valueIn(rec, "sit:causeDescription");
  soorten.add(recordSoort(type, cause, text));
  s.types.push(type);
  const before = s.details.length;
  details(rec, s.details, seen);
  if (s.details.length === before) keepAbnormal(s, type, seen);
  s.start ??= firstText(rec, "com:overallStartTime") ?? null;
  s.eind ??= firstText(rec, "com:overallEndTime") ?? null;
  s.zeker ||= firstText(rec, "sit:probabilityOfOccurrence") === "certain";
  s.vertragingS = maxOf(s.vertragingS, num(firstText(rec, "sit:delayTimeValue")));
  s.fileLengteM = maxOf(s.fileLengteM, num(firstText(rec, "sit:queueLength")));
  s.oorzaak ??= cause;
  s.oorzaakTekst ??= text;
  addTexts(s, rec);
  s.extern ??= firstText(rec, "loc:externalLocationCode") ?? null;
  if (!hasPlace(s)) Object.assign(s, { alertc: alertc(rec) }, position(rec));
  return type;
}

/**
 * The highest-ranked soort of the records. Inside roadworks, AbnormalTraffic is a file only with a delay or queue
 * length, or a fresh record (see freshJam): seen 2026-12-22, long-running works carry a bare "stationaryTraffic" record
 * for weeks.
 */
function soortOf(s: Situation, soorten: ReadonlySet<Soort>, fresh: boolean): Soort {
  const measured = fresh || (s.vertragingS ?? 0) > 0 || (s.fileLengteM ?? 0) > 0;
  let best: Soort = "overig";
  for (const soort of soorten) {
    if (soort === "file" && !measured && soorten.has("werk")) continue;
    if (RANK[soort] > RANK[best]) best = soort;
  }
  return best;
}

/** Every situation in a DATEX II v3 SituationPublication, O(n) over the document. */
export function situations(xml: string): Situation[] {
  const out: Situation[] = [];
  const publication = isoMs(firstText(xml, "com:publicationTime") ?? null);
  for (const sit of elements(xml, "sit:situation")) {
    const s = empty(attr(sit.open, "id") ?? "");
    const seen = new Set<string>();
    const soorten = new Set<Soort>();
    let fresh = false;
    for (const r of elements(sit.inner, "sit:situationRecord")) {
      const type = addRecord(s, r.open, r.inner, seen, soorten);
      fresh ||= freshJam(type, r.inner, publication);
    }
    s.soort = soortOf(s, soorten, fresh);
    out.push(s);
  }
  return out;
}
