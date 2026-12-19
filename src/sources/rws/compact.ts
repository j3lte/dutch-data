/**
 * What is stored of a DD-API series answer. The raw JSON is 4-9 MB per 93 days of 10-minute values; shaping and the
 * summary read only the series' labels, the unit, the times, the values and the quality codes that are not "normal".
 * Times are stored as differences (the first absolute): "600000" is cheaper than "1706742000000", which is what
 * keeps 13 000 points under 200 KB. A new value shape gets a new key prefix (`series2:`, `chunk:`).
 */
import { ddapiFailure, type RawMeting, type RawWaarneming, waarde, waarnemingen } from "./observations.ts";

export interface CompactEntry {
  procestype: string;
  hoedanigheid: string | null;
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
    procestype: m.ProcesType ?? "",
    hoedanigheid: m.Hoedanigheid?.Code ?? null,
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
  return [e.procestype, e.hoedanigheid ?? "", e.methodeCode, e.bewerkingCode].join("|");
}

export interface PlainSeries {
  procestype: string;
  hoedanigheid: string | null;
  /** Sorted by time, one point per timestamp, missing values left out. */
  points: { ms: number; v: number }[];
}

/**
 * The series of one or more answers (quarter chunks of one period) for `[from, to]`: entries of one series joined,
 * the point both neighbouring chunks hold (the DD-API includes both ends) kept once.
 */
export function plainSeries(chunks: readonly CompactSeries[], from: number, to: number): PlainSeries[] {
  const byKey = new Map<string, PlainSeries>();
  for (const e of chunks.flatMap((c) => c.entries)) {
    const key = entryKey(e);
    let s = byKey.get(key);
    if (!s) byKey.set(key, (s = { procestype: e.procestype, hoedanigheid: e.hoedanigheid, points: [] }));
    const ms = timesOf(e);
    for (let i = 0; i < ms.length; i++) {
      const at = ms[i] ?? 0;
      const value = e.v[i];
      if (at >= from && at <= to && typeof value === "number") s.points.push({ ms: at, v: value });
    }
  }
  for (const s of byKey.values()) s.points = sortedOnce(s.points);
  return [...byKey.values()];
}

function sortedOnce(points: { ms: number; v: number }[]): { ms: number; v: number }[] {
  points.sort((a, b) => a.ms - b.ms);
  return points.filter((p, i) => i === 0 || p.ms !== points[i - 1]?.ms);
}
