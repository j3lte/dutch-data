/**
 * Which Debat Direct segment(s) show a Kamer activiteit, and who spoke when in a segment. Pure functions.
 *
 * There is no shared id: Debat Direct debate ids and meetingIds don't exist in the gegevensmagazijn (checked
 * 2026-12-17), so the match is a heuristic on day, room, title words, dossier and time. One activiteit can be several
 * segments: a plenary debate is split by the votes or a schorsing (2026A09593: 10:15–14:11 and 14:28–15:02).
 * Procedural items (Stemmingen, Regeling van werkzaamheden, …) recur every plenary day and their onderwerp lists other
 * debates (the Stemmingen of 2026-12-10 names three), so they match on kind and time, never on title alone.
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
  /** Planned Aanvangstijd (ISO with offset). */
  van: string | null;
  /** Reservering → Zaal naam; plenary activiteiten have none. */
  zaal: string | null;
  /** A closed meeting is not filmed: never guessed by time alone. */
  besloten: boolean;
  /** Kamerstukdossier numbers of its zaken. */
  dossiers: string[];
}

export interface VideoMatch {
  segments: DdDebate[];
  /** false: only the nearest in time, or several procedural segments with no planned time to choose by. */
  zeker: boolean;
  /** What matched: "titel", "dossier", "zaal" joined with "+"; "soort" (+"tijd") for procedural items; or "tijd". */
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
export const PLENARY = /^(plenair|stemming|regeling|vragenuur|mededeling|hamerstuk|opening)/i;
/**
 * Function words, debate kinds and agenda boilerplate: "Tweeminutendebat Participatiewet" is Debat Direct's
 * "Participatiewet"; "Procedurevergadering Defensie" must not match "Procedurevergadering commissie voor BiZa".
 */
const STOP = new Set(
  ("van de het een voor over door met aan bij tot uit naar als debat tweeminutendebat dertigledendebat commissiedebat " +
    "notaoverleg wetgevingsoverleg plenair procedurevergadering commissie aanvang middagvergadering").split(" "),
);
/** Kamer Soorten / Debat Direct debateTypes that are a fixed part of a plenary day. */
const PROCEDURAL = ["stemmingen", "regeling van werkzaamheden", "hamerstukken", "mededelingen", "opening", "vragenuur"];
const PAREN = /\s*\(.*$/;
const EXTRA = /^extra /;
const STRONG = 0.5;
const NEAR_MS = 2 * 3_600_000;
/** Procedural segments this close to the nearest one compete on title: Regeling 13:52 vs Extra regeling 13:53. */
const SLACK_MS = 30 * 60_000;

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

/** Shared words over all words (Jaccard): "Extra regeling" beats "Regeling" for an Extra Regeling, and vice versa. */
function titleJaccard(a: string, b: string): number {
  const x = titleWords(a);
  const y = titleWords(b);
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n ? n / (x.size + y.size - n) : 0;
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

function byStart(ds: readonly DdDebate[]): DdDebate[] {
  return ds
    .map((d) => ({ d, t: startMs(d) }))
    .sort((x, y) => x.t - y.t)
    .map((k) => k.d);
}

/** The procedural kind of a Soort or debate name ("Extra regeling …", "Regeling … (stemmingen)"), if any. */
export function proceduralKind(s: string): string | undefined {
  const k = norm(s).replace(PAREN, "").replace(EXTRA, "").trim();
  // six kinds: a scan is fine
  return PROCEDURAL.find((p) => k.startsWith(p));
}

/** The procedural kind of a Debat Direct debate (Stemmingen, Regeling, …), if any. */
export function ddKind(d: DdDebate): string | undefined {
  return proceduralKind(d.debateType ?? d.name);
}

/** Distance of a segment's start from the planned start; 0 when there is no planned time. */
function gapMs(a: TkActivity, d: DdDebate): number {
  return a.van ? Math.abs(startMs(d) - ddMs(a.van)) : 0;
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
 * A procedural item: the segment of the same kind starting nearest the planned time; within 30 min of that one the
 * best title wins. No planned time: every segment of the kind, sure only when there is one.
 */
function procedural(a: TkActivity, kind: string, cands: readonly DdDebate[]): VideoMatch | null {
  const same = cands.filter((d) => ddKind(d) === kind);
  if (!same.length) return null;
  if (!a.van) return { segments: byStart(same), zeker: same.length === 1, reden: "soort" };
  const scored = same.map((d) => ({ d, gap: gapMs(a, d), title: titleJaccard(a.onderwerp, d.name) }));
  const limit = Math.min(...scored.map((x) => x.gap)) + SLACK_MS;
  const near = scored.filter((x) => x.gap <= limit);
  let best = near[0];
  for (const x of near) if (best && (x.title > best.title || (x.title === best.title && x.gap < best.gap))) best = x;
  return best ? { segments: [best.d], zeker: best.gap <= NEAR_MS, reden: "soort+tijd" } : null;
}

/** Strong candidates of one debate: segments with the same name (a split debate), how they matched, how near. */
interface Group {
  segs: DdDebate[];
  title: number;
  dossier: boolean;
  gap: number;
}

/** Candidates matching on title (≥ half the words) or dossier, grouped by name without a "(…)" suffix. */
function strongGroups(a: TkActivity, pool: readonly DdDebate[]): Group[] {
  const dossiers = new Set(a.dossiers);
  const groups = new Map<string, Group>();
  for (const d of pool) {
    const title = titleOverlap(a.onderwerp, d.name);
    // a debate has a handful of dossiers at most
    const dossier = (d.dossierIds ?? []).some((x) => dossiers.has(x));
    if (title < STRONG && !dossier) continue;
    const key = norm(d.name).replace(PAREN, "");
    const g = groups.get(key);
    if (!g) groups.set(key, { segs: [d], title, dossier, gap: gapMs(a, d) });
    else {
      g.segs.push(d);
      g.title = Math.max(g.title, title);
      g.dossier ||= dossier;
      g.gap = Math.min(g.gap, gapMs(a, d));
    }
  }
  return [...groups.values()];
}

/** Dossier beats title, a better title beats a worse one, then the start nearest the planned time. */
function better(x: Group, y: Group): boolean {
  if (x.dossier !== y.dossier) return x.dossier;
  if (x.title !== y.title) return x.title > y.title;
  return x.gap < y.gap;
}

/**
 * The segments showing the activiteit. Procedural kinds by kind and time; anything else: the best group of strong
 * matches (all its segments, in time order). None: the nearest start in a known room (zeker false), never for a
 * besloten meeting or an unknown room, where any debate of the day would do. Nothing: null.
 */
export function matchSegments(a: TkActivity, cands: readonly DdDebate[]): VideoMatch | null {
  const kind = proceduralKind(a.soort);
  if (kind) return procedural(a, kind, cands);
  const pool = cands.filter((d) => !ddKind(d));
  let best: Group | undefined;
  for (const g of strongGroups(a, pool)) if (!best || better(g, best)) best = g;
  if (best) {
    const reden = [best.title >= STRONG && "titel", best.dossier && "dossier", roomOf(a) !== null && "zaal"].filter(Boolean).join("+");
    return { segments: byStart(best.segs), zeker: true, reden };
  }
  return roomOf(a) !== null && !a.besloten ? nearest(a, pool) : null;
}

const TURN_ROLE: Readonly<Record<string, Turn["rol"]>> = { speaker: "spreker", interrupter: "interrumpant", chairman: "voorzitter" };
/** Events that end the current turn. "continued" (after a schorsing) does not start one: the next speaker does. */
const TURN_END = new Set(["speaker", "interrupter", "chairman", "suspended", "debate_end"]);

/**
 * Who had the floor when, from Debat Direct's speaker events: a speaker, interrupter or chairman event starts a turn
 * that runs to the next such event (or a schorsing, or the end). The same person continuing is one turn.
 */
export function speakerTurns(d: DdDebate): Turn[] {
  // Debat Direct lists events newest first: reversed, the stable sort keeps events of the same second in real order
  const events = [...(d.events ?? [])]
    .reverse()
    .map((e) => ({ e, t: ddMs(e.eventStart) }))
    .sort((x, y) => x.t - y.t);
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
