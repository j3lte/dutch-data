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
/** The (vice-)minister-president answers as head of government: Algemene Zaken. */
const SPECIAL: Record<string, string> = { "minister-president": "Algemene Zaken", "viceminister-president": "Algemene Zaken" };

/**
 * Group key for a "Gericht aan" actor: the portfolio in its Functie, so the minister and the staatssecretaris of one
 * ministry share a row. A "minister voor" (no ministry of its own) keeps its portfolio; any other title stays as it is.
 * Ministries renamed by a new cabinet (Economische Zaken en Klimaat → Economische Zaken) stay separate keys.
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

export interface CensoredMedian {
  mediaan: number | null;
  /** true: open questions can still raise it, so `mediaan` is a lower bound. */
  ondergrens: boolean;
}

/**
 * Median days with open questions right-censored (their real duration is ≥ their age): the median of all questions
 * lies between the one with each open one at its age and the one with each open one at infinity. Equal: exact;
 * otherwise the lower bound, flagged. Numeric either way, so clients can sort on it.
 */
export function censoredMedian(answered: readonly number[], open: readonly number[]): CensoredMedian {
  if (!answered.length && !open.length) return { mediaan: null, ondergrens: false };
  const low = [...answered, ...open].sort((a, b) => a - b);
  const high = [...answered].sort((a, b) => a - b);
  for (let i = 0; i < open.length; i++) high.push(Number.POSITIVE_INFINITY);
  return { mediaan: round1(median(low)), ondergrens: median(high) !== median(low) };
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
  zonderDagen: number;
  langst: Fact | null;
}

function emptyAcc(): Acc {
  return { n: 0, beantwoord: 0, answeredDays: [], openDays: [], binnen: 0, telt21: 0, uitstel: 0, zonderDagen: 0, langst: null };
}

/**
 * The 21-day denominator: answered questions with known days and open ones past the termijn. An open question younger
 * than the termijn may still be answered in time and can't have had uitstel yet: out of both shares.
 */
function inTermijnShare(acc: Acc, f: Fact, dagen: number): void {
  if (!f.beantwoord && dagen <= TERMIJN) return;
  acc.telt21++;
  if (f.uitstel) acc.uitstel++;
  if (f.beantwoord && dagen <= TERMIJN) acc.binnen++;
}

function add(acc: Acc, f: Fact): void {
  acc.n++;
  if (f.beantwoord) acc.beantwoord++;
  if (f.dagen === null) {
    acc.zonderDagen++;
    return;
  }
  inTermijnShare(acc, f, f.dagen);
  if (f.beantwoord) {
    acc.answeredDays.push(f.dagen);
    return;
  }
  acc.openDays.push(f.dagen);
  if (!acc.langst || f.dagen > (acc.langst.dagen ?? 0)) acc.langst = f;
}

function pct(part: number, whole: number): number | null {
  return whole ? round1((part / whole) * 100) : null;
}

function statsRow(by: GroupBy, label: string, a: Acc): Record<string, unknown> {
  const sum = a.answeredDays.reduce((s, d) => s + d, 0);
  const m = censoredMedian(a.answeredDays, a.openDays);
  return {
    [by]: label,
    n: a.n,
    beantwoord: a.beantwoord,
    open: a.n - a.beantwoord,
    mediaanDagen: m.mediaan,
    mediaanOndergrens: m.ondergrens,
    gemDagen: a.answeredDays.length ? round1(sum / a.answeredDays.length) : null,
    pctBinnen21: pct(a.binnen, a.telt21),
    pctMetUitstel: pct(a.uitstel, a.telt21),
    langstOpen: a.langst?.dagen ?? null,
    langstOpenZaak: a.langst?.nummer ?? null,
    zonderDagen: a.zonderDagen,
  };
}

export interface StatsOptions {
  /** The tool's addressedTo: with gerichtAan only the ministries whose bewindspersoon matched it get the question. */
  addressedTo?: string | undefined;
}

/** A group: its key (Persoon_Id for lid) and the labels seen for it (a member who switched fractie has two). */
interface Key {
  key: string;
  label: string;
}

function matches(a: Actor, needle: string | undefined): boolean {
  if (!needle) return true;
  return (a.ActorNaam ?? "").toLowerCase().includes(needle) || (a.Functie ?? "").toLowerCase().includes(needle);
}

function indienerKey(a: Actor, by: GroupBy): Key {
  if (by === "fractie") return { key: a.ActorFractie ?? "?", label: a.ActorFractie ?? "?" };
  return { key: a.Persoon_Id ?? actorLabel(a), label: a.ActorNaam ?? "?" };
}

/** Keys of one zaak: every distinct ministry it is addressed to; the indiener (not the medeindieners) otherwise. */
function keysOf(actors: readonly Actor[], by: GroupBy, needle: string | undefined): Key[] {
  const keys = new Map<string, Key>();
  for (const a of actors) {
    if (by === "gerichtAan") {
      if (a.Relatie !== "Gericht aan" || !matches(a, needle)) continue;
      const k = ministryKey(a.Functie, a.ActorNaam);
      keys.set(k, { key: k, label: k });
    } else if (a.Relatie === "Indiener") {
      const k = indienerKey(a, by);
      keys.set(k.key, k);
    }
  }
  if (keys.size || needle) return [...keys.values()];
  return [{ key: "?", label: "?" }];
}

interface Group {
  acc: Acc;
  label: string;
  /** lid: the fracties of the member's questions, in order seen. */
  fracties: Set<string>;
}

function groupLabel(by: GroupBy, g: Group): string {
  if (by !== "lid" || !g.fracties.size) return g.label;
  return `${g.label} (${[...g.fracties].join(", ")})`;
}

function fractieOf(actors: readonly Actor[]): string | null {
  for (const a of actors) if (a.Relatie === "Indiener") return a.ActorFractie ?? null;
  return null;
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

function addToGroups(groups: Map<string, Group>, z: Zaak, f: Fact, by: GroupBy, needle: string | undefined): void {
  const actors = z.ZaakActor ?? [];
  const fractie = by === "lid" ? fractieOf(actors) : null;
  for (const k of keysOf(actors, by, needle)) {
    let g = groups.get(k.key);
    if (!g) groups.set(k.key, (g = { acc: emptyAcc(), label: k.label, fracties: new Set() }));
    if (fractie) g.fracties.add(fractie);
    add(g.acc, f);
  }
}

/** Rows sorted by n (desc), then label. A question addressed to two ministries counts in both. */
export function questionStats(zaken: readonly Zaak[], by: GroupBy, today: string, o: StatsOptions = {}): QuestionStats {
  const groups = new Map<string, Group>();
  const needle = by === "gerichtAan" ? o.addressedTo?.toLowerCase() : undefined;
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
    addToGroups(groups, z, factOf(z, s, today), by, needle);
  }
  const rows = [...groups.values()].map((g) => ({ label: groupLabel(by, g), acc: g.acc }));
  rows.sort((a, b) => b.acc.n - a.acc.n || a.label.localeCompare(b.label));
  return { vragen, ingetrokken, groepen: rows.map((r) => statsRow(by, r.label, r.acc)) };
}
