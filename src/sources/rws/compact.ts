/**
 * What is stored of a DD-API series answer. The raw JSON is 4-9 MB per 93 days of 10-minute values; shaping and the
 * summary read only the series' labels, the unit, the times, the values and the quality codes that are not "normal".
 * Times are stored as differences (the first absolute): "600000" is cheaper than "1706742000000", which is what
 * keeps 13 000 points under 200 KB. A new value shape gets a new key prefix (`series2:`, `chunk:`).
 */
import { ddapiFailure, type RawMeting, type RawWaarneming, waarde, waarnemingen } from "./observations.ts";

export interface CompactEntry {
  /** Every code that tells series apart (location, compartiment, grootheid, parameter, unit, device, reference, process, methods). */
  ident: string;
  procestype: string;
  hoedanigheid: string | null;
  /** Parameter, unit and device codes (empty when absent); shown only to tell look-alike rows apart. */
  parameter: string;
  eenheid: string;
  meetapparaat: string;
  /** WaardeBepalingsMethode code and, unless it is "NVT", its label; the same for WaardeBewerkingsMethode. */
  methodeCode: string;
  methode?: string;
  bewerkingCode: string;
  bewerking?: string;
  /** Epoch ms of each point, as differences from the previous one (the first is absolute). */
  t: number[];
  /** The value of each point; null when missing (999 999 999 or no number). */
  v: (number | null)[];
  /** Kwaliteitswaardecode of the points that are not "00" or absent, as [index, code]. */
  q: [number, string][];
}

export interface CompactSeries {
  /** The DD-API's message when it had no data (HTTP 204 or `Succesvol: false`); the entries are then empty. */
  fail?: string;
  eenheid: string;
  entries: CompactEntry[];
}

function notNvt(c: { Code?: string; Omschrijving?: string } | undefined): string | undefined {
  return c?.Code && c.Code !== "NVT" ? (c.Omschrijving ?? c.Code) : undefined;
}

function labelled<K extends string>(key: K, label: string | undefined): { [P in K]?: string } {
  return label === undefined ? {} : ({ [key]: label } as { [P in K]?: string });
}

function identOf(w: RawWaarneming): string {
  const m = w.AquoMetadata ?? {};
  return [w.Locatie?.Code, m.Compartiment?.Code, m.Grootheid?.Code, m.Parameter?.Code, m.Eenheid?.Code, m.MeetApparaat?.Code, m.Hoedanigheid?.Code, m.ProcesType, m.WaardeBepalingsMethode?.Code, m.WaardeBewerkingsMethode?.Code].map((c) => c ?? "").join("|");
}

function compactEntry(w: RawWaarneming): CompactEntry {
  const m = w.AquoMetadata ?? {};
  const t: number[] = [];
  const v: (number | null)[] = [];
  const q: [number, string][] = [];
  let prev = 0;
  for (const meting of w.MetingenLijst ?? []) {
    const ms = Date.parse(meting.Tijdstip ?? "");
    if (Number.isNaN(ms)) continue;
    const code = (meting as RawMeting).WaarnemingMetadata?.Kwaliteitswaardecode;
    if (code !== undefined && code !== "00") q.push([t.length, code]);
    t.push(ms - prev);
    v.push(waarde(meting));
    prev = ms;
  }
  return {
    ident: identOf(w),
    procestype: m.ProcesType ?? "",
    hoedanigheid: m.Hoedanigheid?.Code ?? null,
    parameter: m.Parameter?.Code ?? "",
    eenheid: m.Eenheid?.Code ?? "",
    meetapparaat: m.MeetApparaat?.Code ?? "",
    methodeCode: m.WaardeBepalingsMethode?.Code ?? "",
    ...labelled("methode", notNvt(m.WaardeBepalingsMethode)),
    bewerkingCode: m.WaardeBewerkingsMethode?.Code ?? "",
    ...labelled("bewerking", notNvt(m.WaardeBewerkingsMethode)),
    t,
    v,
    q,
  };
}

/** A raw DD-API answer (or the 204 stand-in) as the compact value. */
export function compactSeries(raw: unknown): CompactSeries {
  const fail = ddapiFailure(raw);
  if (fail !== undefined) return { fail, eenheid: "", entries: [] };
  const list = waarnemingen(raw);
  // `Succesvol: true` with nothing in it is no data too: not stored, and said like a 204
  if (list.length === 0) return { fail: "the DD-API found no data", eenheid: "", entries: [] };
  return { eenheid: list[0]?.AquoMetadata?.Eenheid?.Code ?? "", entries: list.map(compactEntry) };
}

/** A stored value that holds data: an empty answer is not stored (it is cheap to ask again, and data can arrive later). */
export function hasData(c: CompactSeries): boolean {
  return c.fail === undefined;
}

/** The absolute times of an entry's points. */
export function timesOf(e: CompactEntry): number[] {
  let at = 0;
  return e.t.map((d) => (at += d));
}

/** An entry's identity: the series it belongs to, whichever answer or chunk it came in. */
export function entryKey(e: CompactEntry): string {
  return e.ident;
}

export interface Distinguishing {
  parameter?: string;
  eenheid?: string;
  meetapparaat?: string;
}

/** The codes that tell series apart beyond the shown label; empty ones are left out. */
export function distinguishing(e: CompactEntry): Distinguishing {
  return { ...(e.parameter ? { parameter: e.parameter } : {}), ...(e.eenheid ? { eenheid: e.eenheid } : {}), ...(e.meetapparaat ? { meetapparaat: e.meetapparaat } : {}) };
}

const EXTRA_KEYS = ["parameter", "eenheid", "meetapparaat"] as const;

/**
 * Rows whose label (`key`) another row of the same answer shares get the codes of `extra` that differ within that
 * group (an empty code counts as a value); rows that are already distinct are returned as they are, so today's labels
 * stay exactly as they were.
 */
export function tellApart<R>(rows: readonly R[], key: (r: R) => string, extra: (r: R) => Distinguishing): (R & Distinguishing)[] {
  const groups = new Map<string, Distinguishing[]>();
  for (const r of rows) {
    const g = groups.get(key(r)) ?? [];
    g.push(extra(r));
    groups.set(key(r), g);
  }
  // a group has a handful of rows and three keys
  const differing = new Map<string, Set<(typeof EXTRA_KEYS)[number]>>();
  for (const [k, g] of groups) differing.set(k, new Set(g.length > 1 ? EXTRA_KEYS.filter((f) => new Set(g.map((x) => x[f] ?? "")).size > 1) : []));
  // a row without extra codes is a valid R & Distinguishing: every added field is optional
  return rows.map((r) => {
    const own = extra(r);
    const add: Distinguishing = {};
    for (const f of differing.get(key(r)) ?? []) if (own[f]) add[f] = own[f];
    return { ...r, ...add };
  });
}

export interface PlainSeries {
  procestype: string;
  hoedanigheid: string | null;
  extra: Distinguishing;
  /** Sorted by time, one point per timestamp, missing values left out. */
  points: { ms: number; v: number }[];
}

interface Slot {
  s: PlainSeries;
  /** The last chunk that added to it; a second entry of the same chunk is another series. */
  chunk: number;
  joined: boolean;
}

/**
 * The series an entry of chunk `c` continues: the first of its identity that this chunk has not added to yet. A `find`
 * inside the loop over entries is fine here: a series has one slot per duplicate entry in an answer (a handful).
 */
function slotFor(slots: Slot[], c: number): Slot | undefined {
  return slots.find((x) => x.chunk < c);
}

/**
 * The series of one or more answers (quarter chunks of one period) for `[from, to]`. Entries of one answer are never
 * merged (each was its own row before); an entry continues the same series of an earlier chunk, and then the point
 * both neighbouring chunks hold (the DD-API includes both ends) is kept once.
 */
export function plainSeries(chunks: readonly CompactSeries[], from: number, to: number): PlainSeries[] {
  const bySeries = new Map<string, Slot[]>();
  const all: Slot[] = [];
  chunks.forEach((chunk, c) => {
    for (const e of chunk.entries) {
      const slots = bySeries.get(entryKey(e)) ?? [];
      bySeries.set(entryKey(e), slots);
      let slot = slotFor(slots, c);
      if (slot) slot.joined = true;
      else {
        slot = { s: { procestype: e.procestype, hoedanigheid: e.hoedanigheid, extra: distinguishing(e), points: [] }, chunk: c, joined: false };
        slots.push(slot);
        all.push(slot);
      }
      slot.chunk = c;
      addPoints(slot.s, e, from, to);
    }
  });
  return all.map((x) => (x.joined ? { ...x.s, points: sortedOnce(x.s.points) } : x.s));
}

function addPoints(s: PlainSeries, e: CompactEntry, from: number, to: number): void {
  const ms = timesOf(e);
  for (let i = 0; i < ms.length; i++) {
    const at = ms[i] ?? 0;
    const value = e.v[i];
    if (at >= from && at <= to && typeof value === "number") s.points.push({ ms: at, v: value });
  }
}

function sortedOnce(points: { ms: number; v: number }[]): { ms: number; v: number }[] {
  points.sort((a, b) => a.ms - b.ms);
  return points.filter((p, i) => i === 0 || p.ms !== points[i - 1]?.ms);
}
