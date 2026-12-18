/**
 * Answer-time statistics of schriftelijke vragen (tk_questions groupBy): one row per ministry, fractie or member.
 * Pure: the tool fetches the zaken, this module counts.
 */
import { day } from "../../lib/dates.ts";
import { actorLabel } from "./analysis.ts";
import type { Actor, Document, Zaak } from "./model.ts";

export const ANTWOORD = "Antwoord schriftelijke vragen";
const UITSTEL = "Mededeling (uitstel antwoord)";
const INTREKKING = "Mededeling (intrekking schriftelijke vragen)";
/** Reglement van Orde: an answer within three weeks, else a mededeling van uitstel. */
const TERMIJN = 21;

export const GROUP_BY = ["gerichtAan", "fractie", "lid"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

export interface AnswerState {
  /** Earliest answer day; undefined: no answer yet; null: answered, date unknown. */
  antwoord: string | null | undefined;
  uitstel: boolean;
  ingetrokken: boolean;
}

/** The first answer counts ("(nader)" answers and second parts come later); uitstel and intrekking by Soort. */
export function answerState(docs: readonly Document[]): AnswerState {
  let antwoord: string | null | undefined;
  let uitstel = false;
  let ingetrokken = false;
  for (const d of docs) {
    if (d.Soort?.startsWith(ANTWOORD)) {
      const dd = day(d.Datum);
      if (antwoord === undefined || (dd !== null && (antwoord === null || dd < antwoord))) antwoord = dd;
    } else if (d.Soort === UITSTEL) uitstel = true;
    else if (d.Soort === INTREKKING) ingetrokken = true;
  }
  return { antwoord, uitstel, ingetrokken };
}

const TITLE = /^(?:minister|staatssecretaris)\s+(?:van|voor)\s+(.+)$/i;
const SPECIAL: Record<string, string> = { "minister-president": "Algemene Zaken" };

/**
 * Group key for a "Gericht aan" actor: the portfolio in its Functie, so the minister and the staatssecretaris of one
 * ministry share a row. A "minister voor" (no ministry of its own) keeps its portfolio; any other title stays as it is.
 */
export function ministryKey(functie: string | null | undefined, naam?: string | null): string {
  const f = functie?.trim();
  if (!f) return naam ?? "?";
  const special = SPECIAL[f.toLowerCase()];
  if (special) return special;
  return TITLE.exec(f)?.[1] ?? f;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
}

function median(sorted: readonly number[]): number {
  const m = sorted.length >> 1;
  return sorted.length % 2 ? (sorted[m] as number) : ((sorted[m - 1] as number) + (sorted[m] as number)) / 2;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

/**
 * Median days with open questions right-censored (their real duration is ≥ their age): the median of all questions
 * lies between the one with each open one at its age and the one with each open one at infinity. Equal: exact;
 * otherwise "≥" the lower bound.
 */
export function censoredMedian(answered: readonly number[], open: readonly number[]): number | string | null {
  if (!answered.length && !open.length) return null;
  const low = [...answered, ...open].sort((a, b) => a - b);
  const high = [...answered].sort((a, b) => a - b);
  for (let i = 0; i < open.length; i++) high.push(Number.POSITIVE_INFINITY);
  const lo = round1(median(low));
  return median(high) === median(low) ? lo : `≥${lo}`;
}

interface Fact {
  nummer: string | null;
  /** Days to the answer (answered) or age today (open); null when a date is missing. */
  dagen: number | null;
  beantwoord: boolean;
  uitstel: boolean;
}

interface Acc {
  n: number;
  beantwoord: number;
  answeredDays: number[];
  openDays: number[];
  binnen: number;
  telt21: number;
  uitstel: number;
  langst: Fact | null;
}

function emptyAcc(): Acc {
  return { n: 0, beantwoord: 0, answeredDays: [], openDays: [], binnen: 0, telt21: 0, uitstel: 0, langst: null };
}

function add(acc: Acc, f: Fact): void {
  acc.n++;
  if (f.uitstel) acc.uitstel++;
  if (f.beantwoord) {
    acc.beantwoord++;
    if (f.dagen === null) return;
    acc.answeredDays.push(f.dagen);
    acc.telt21++;
    if (f.dagen <= TERMIJN) acc.binnen++;
    return;
  }
  if (f.dagen === null) return;
  acc.openDays.push(f.dagen);
  // an open question younger than the termijn may still be answered in time: left out of the share
  if (f.dagen > TERMIJN) acc.telt21++;
  if (!acc.langst || f.dagen > (acc.langst.dagen ?? 0)) acc.langst = f;
}

function pct(part: number, whole: number): number | null {
  return whole ? round1((part / whole) * 100) : null;
}

function statsRow(by: GroupBy, key: string, a: Acc): Record<string, unknown> {
  const sum = a.answeredDays.reduce((s, d) => s + d, 0);
  return {
    [by]: key,
    n: a.n,
    beantwoord: a.beantwoord,
    open: a.n - a.beantwoord,
    mediaanDagen: censoredMedian(a.answeredDays, a.openDays),
    gemDagen: a.answeredDays.length ? round1(sum / a.answeredDays.length) : null,
    pctBinnen21: pct(a.binnen, a.telt21),
    pctMetUitstel: pct(a.uitstel, a.n),
    langstOpen: a.langst?.dagen ?? null,
    langstOpenZaak: a.langst?.nummer ?? null,
  };
}

/** Keys of one zaak: every distinct ministry it is addressed to; the indiener (not the medeindieners) otherwise. */
function keysOf(actors: readonly Actor[], by: GroupBy): string[] {
  const keys = new Set<string>();
  for (const a of actors) {
    if (by === "gerichtAan") {
      if (a.Relatie === "Gericht aan") keys.add(ministryKey(a.Functie, a.ActorNaam));
    } else if (a.Relatie === "Indiener") keys.add(by === "fractie" ? (a.ActorFractie ?? "?") : actorLabel(a));
  }
  return keys.size ? [...keys] : ["?"];
}

function factOf(z: Zaak, s: AnswerState, today: string): Fact {
  const start = day(z.GestartOp);
  const end = s.antwoord === undefined ? today : s.antwoord;
  return {
    nummer: z.Nummer ?? null,
    dagen: start && end ? daysBetween(start, end) : null,
    beantwoord: s.antwoord !== undefined,
    uitstel: s.uitstel,
  };
}

export interface QuestionStats {
  /** Questions counted (withdrawn ones left out). */
  vragen: number;
  ingetrokken: number;
  groepen: Record<string, unknown>[];
}

/** Rows sorted by n (desc), then key. A question addressed to two ministries counts in both. */
export function questionStats(zaken: readonly Zaak[], by: GroupBy, today: string): QuestionStats {
  const groups = new Map<string, Acc>();
  let vragen = 0;
  let ingetrokken = 0;
  for (const z of zaken) {
    const s = answerState(z.Document ?? []);
    // withdrawn and never answered: no answer time to measure
    if (s.ingetrokken && s.antwoord === undefined) {
      ingetrokken++;
      continue;
    }
    vragen++;
    const f = factOf(z, s, today);
    for (const k of keysOf(z.ZaakActor ?? [], by)) {
      let acc = groups.get(k);
      if (!acc) groups.set(k, (acc = emptyAcc()));
      add(acc, f);
    }
  }
  const groepen = [...groups].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0])).map(([k, a]) => statsRow(by, k, a));
  return { vragen, ingetrokken, groepen };
}
