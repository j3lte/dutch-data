/**
 * ndw_traffic_now sums: totals over every situation left after the filters (not only the ones `limit` shows), and
 * the same sums per group (road or province). A snapshot only: NDW has no history feed, so no km × minutes over time.
 */
import type { Soort } from "./datex.ts";

/** The fields the sums read; TrafficRow has them all. */
export interface Measured {
  soort: Soort;
  weg: string | null;
  van: string | null;
  tot: string | null;
  fileKm: number | null;
  vertragingMin: number | null;
  /** has an accident record, whatever the soort */
  _ongeval?: boolean;
}

export interface Totalen {
  perSoort: Partial<Record<Soort, number>>;
  fileKmTotaal: number;
  vertragingMinTotaal: number;
  langsteFile: { weg: string | null; van: string | null; tot: string | null; km: number } | null;
  /** jams (soort file) without a queue length or delay: left out of the sums */
  onbekend: { fileKm: number; vertragingMin: number };
  /** accidents that perSoort counts as file, not as ongeval (soort ongeval lists them too); absent when none */
  ongevalMetFile?: number;
}

export interface Groep {
  groep: string;
  situaties: number;
  files: number;
  fileKm: number;
  vertragingMin: number;
}

export const ONBEKEND = "onbekend";

/** One decimal, without float noise from adding tenths. */
function tenth(n: number): number {
  return Math.round(n * 10) / 10;
}

function longest(rows: readonly Measured[]): Measured | undefined {
  let best: Measured | undefined;
  // a queue length on roadworks or an accident is no jam
  for (const r of rows) if (r.soort === "file" && r.fileKm !== null && (best === undefined || r.fileKm > (best.fileKm ?? 0))) best = r;
  return best;
}

/**
 * Null km or delay on a jam means NDW didn't send it, so it counts in `onbekend`; on roadworks or an accident it
 * usually means there is no queue, so it counts nowhere.
 */
export function totals(rows: readonly Measured[]): Totalen {
  const perSoort: Partial<Record<Soort, number>> = {};
  let km = 0;
  let min = 0;
  const onbekend = { fileKm: 0, vertragingMin: 0 };
  for (const r of rows) {
    perSoort[r.soort] = (perSoort[r.soort] ?? 0) + 1;
    km += r.fileKm ?? 0;
    min += r.vertragingMin ?? 0;
    if (r.soort !== "file") continue;
    if (r.fileKm === null) onbekend.fileKm++;
    if (r.vertragingMin === null) onbekend.vertragingMin++;
  }
  const l = longest(rows);
  const langsteFile = l ? { weg: l.weg, van: l.van, tot: l.tot, km: l.fileKm as number } : null;
  const ongevalMetFile = rows.filter((r) => r.soort === "file" && r._ongeval).length;
  return { perSoort, ...(ongevalMetFile > 0 ? { ongevalMetFile } : {}), fileKmTotaal: tenth(km), vertragingMinTotaal: min, langsteFile, onbekend };
}

function byKm(a: Groep, b: Groep): number {
  const unknown = Number(a.groep === ONBEKEND) - Number(b.groep === ONBEKEND);
  return unknown || b.fileKm - a.fileKm || b.files - a.files || b.vertragingMin - a.vertragingMin || b.situaties - a.situaties || a.groep.localeCompare(b.groep);
}

/** Rows per group name (`key` gives ONBEKEND when it can't tell), most queue km first, onbekend last. */
export function groups<R extends Measured>(rows: readonly R[], key: (r: R) => string): Groep[] {
  const map = new Map<string, Groep>();
  for (const r of rows) {
    const k = key(r);
    let g = map.get(k);
    if (!g) {
      g = { groep: k, situaties: 0, files: 0, fileKm: 0, vertragingMin: 0 };
      map.set(k, g);
    }
    g.situaties++;
    if (r.soort === "file") g.files++;
    g.fileKm += r.fileKm ?? 0;
    g.vertragingMin += r.vertragingMin ?? 0;
  }
  const out = [...map.values()];
  for (const g of out) g.fileKm = tenth(g.fileKm);
  return out.sort(byKm);
}
