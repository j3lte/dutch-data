/**
 * Which Debat Direct segment(s) show a Kamer activiteit, and who spoke when in a segment. Pure functions.
 *
 * There is no shared id: Debat Direct debate ids and meetingIds don't exist in the gegevensmagazijn (checked
 * 2026-12-17), so the match is a heuristic on day, room, title words, dossier and time. One activiteit can be several
 * segments: a plenary debate is split by the votes or a schorsing (2026A09593: 10:15–14:11 and 14:28–15:02).
 */
import { norm } from "../../lib/text.ts";
import { ddMs, type DdDebate } from "./debatdirect.ts";

/** What the match needs of an Activiteit. */
export interface TkActivity {
  nummer: string;
  onderwerp: string;
  soort: string;
  /** YYYY-MM-DD */
  datum: string;
  /** Planned Aanvangstijd / Eindtijd (ISO with offset). */
  van: string | null;
  tot: string | null;
  /** Reservering → Zaal naam; plenary activiteiten have none. */
  zaal: string | null;
  /** Kamerstukdossier numbers of its zaken. */
  dossiers: string[];
}

export interface VideoMatch {
  segments: DdDebate[];
  /** false: nothing matched on title or dossier, the segment is only the nearest in time. */
  zeker: boolean;
  /** What matched: "titel", "dossier", "zaal" joined with "+", or "tijd". */
  reden: string;
}

export interface Turn {
  personId: string;
  rol: "spreker" | "interrumpant" | "voorzitter";
  van: string;
  /** null while the debate is still running. */
  tot: string | null;
}

const NON_ALNUM = /[^a-z0-9]+/g;
const HAS_LETTER = /[a-z]/;
const PLENARY = /^(plenair|stemming|regeling|vragenuur|mededeling|hamerstuk|opening)/i;
/** Function words and debate kinds: "Tweeminutendebat Participatiewet" is Debat Direct's "Participatiewet". */
const STOP = new Set(
  "van de het een voor over door met aan bij tot uit naar als debat tweeminutendebat dertigledendebat commissiedebat notaoverleg wetgevingsoverleg plenair".split(" "),
);
const STRONG = 0.5;
const NEAR_MS = 2 * 3_600_000;

/** Room name as a key: "Plenaire zaal", "plenaire-zaal" → "plenairezaal". */
export function roomKey(s: string): string {
  return norm(s).replace(NON_ALNUM, "");
}

/** The activiteit's room key: its zaal, else the plenaire zaal for plenary kinds, else unknown (null). */
export function roomOf(a: TkActivity): string | null {
  if (a.zaal) return roomKey(a.zaal);
  return PLENARY.test(a.soort) ? "plenairezaal" : null;
}

/** Debates in that room (all of them when the room is unknown). */
export function inRoom(room: string | null, agenda: readonly DdDebate[]): DdDebate[] {
  return room ? agenda.filter((d) => roomKey(d.locationName) === room) : [...agenda];
}

function titleWords(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of norm(s).split(NON_ALNUM)) if (w.length >= 3 && HAS_LETTER.test(w) && !STOP.has(w)) out.add(w);
  return out;
}

/** Share of the shorter title's words found in the other (overlap coefficient): Debat Direct titles are shorter. */
export function titleOverlap(a: string, b: string): number {
  const x = titleWords(a);
  const y = titleWords(b);
  if (!x.size || !y.size) return 0;
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  let n = 0;
  for (const w of small) if (big.has(w)) n++;
  return n / small.size;
}

function startMs(d: DdDebate): number {
  return ddMs(d.startedAt ?? d.startsAt ?? "");
}

/** The candidate starting nearest to the planned start, within 2 h. */
function nearest(a: TkActivity, cands: readonly DdDebate[]): VideoMatch | null {
  if (!a.van) return null;
  const v = ddMs(a.van);
  let best: DdDebate | undefined;
  let gap = NEAR_MS;
  for (const d of cands) {
    const g = Math.abs(startMs(d) - v);
    if (g <= gap) {
      best = d;
      gap = g;
    }
  }
  return best ? { segments: [best], zeker: false, reden: "tijd" } : null;
}

/**
 * Every candidate whose title shares at least half its words with the onderwerp, or that shares a dossier, in time
 * order. None: the nearest in time (zeker false). Nothing near either: null.
 */
export function matchSegments(a: TkActivity, cands: readonly DdDebate[]): VideoMatch | null {
  const dossiers = new Set(a.dossiers);
  const strong: DdDebate[] = [];
  let byTitle = false;
  let byDossier = false;
  for (const d of cands) {
    const t = titleOverlap(a.onderwerp, d.name) >= STRONG;
    // a debate has a handful of dossiers at most
    const ds = (d.dossierIds ?? []).some((x) => dossiers.has(x));
    if (t || ds) strong.push(d);
    byTitle ||= t;
    byDossier ||= ds;
  }
  if (!strong.length) return nearest(a, cands);
  const keyed = strong.map((d) => ({ d, t: startMs(d) })).sort((x, y) => x.t - y.t);
  const reden = [byTitle && "titel", byDossier && "dossier", roomOf(a) !== null && "zaal"].filter(Boolean).join("+");
  return { segments: keyed.map((k) => k.d), zeker: true, reden };
}

const TURN_ROLE: Readonly<Record<string, Turn["rol"]>> = { speaker: "spreker", interrupter: "interrumpant", chairman: "voorzitter" };
/** Events that end the current turn. "continued" (after a schorsing) does not start one: the next speaker does. */
const TURN_END = new Set(["speaker", "interrupter", "chairman", "suspended", "debate_end"]);

/**
 * Who had the floor when, from Debat Direct's speaker events: a speaker, interrupter or chairman event starts a turn
 * that runs to the next such event (or a schorsing, or the end). The same person continuing is one turn.
 */
export function speakerTurns(d: DdDebate): Turn[] {
  const events = (d.events ?? []).map((e) => ({ e, t: ddMs(e.eventStart) })).sort((x, y) => x.t - y.t);
  const out: Turn[] = [];
  let open: Turn | undefined;
  for (const { e } of events) {
    if (!TURN_END.has(e.eventType)) continue;
    const rol = TURN_ROLE[e.eventType];
    if (open && rol === open.rol && e.objectId === open.personId) continue;
    if (open) open.tot = e.eventStart;
    open = rol && e.objectId ? { personId: e.objectId, rol, van: e.eventStart, tot: null } : undefined;
    if (open) out.push(open);
  }
  if (open) open.tot = d.endedAt ?? null;
  return out;
}

/** A person matches a speaker needle (already lower case): part of the name, or exactly the fractie. */
export function turnMatches(p: { naam: string; fractie: string | null } | undefined, needle: string): boolean {
  if (!p) return false;
  return p.naam.toLowerCase().includes(needle) || p.fractie?.toLowerCase() === needle;
}
