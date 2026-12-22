/**
 * When a fractie started or ended inside the asked period, its figures stop or start there: `GroenLinks-PvdA` votes end
 * where `PRO` votes begin. Nothing is merged; a short note gives the dates and, when the seats show it, the other name.
 * The feed has no predecessor field, so the link comes from the seats: A was succeeded by B when B started within
 * LINK_DAYS of A's end and more than half of A's last members sat in B at its start. A split-off is not a link (the
 * old fractie goes on), and neither is an election, after which the members scatter or stay. A fractie with one member
 * left passes this rule when that member goes on: the note says so instead of calling it a successor.
 */
import { Effect } from "effect";
import { addDays, day, today } from "../../lib/dates.ts";
import { and } from "../../lib/odata.ts";
import { fractieRows, VOTE_NAMES } from "./fracties.ts";
import type { Fractie, FractieZetelPersoon } from "./model.ts";
import { list, ND, TTL, type TkFn } from "./odata.ts";
import { idIn } from "./persons.ts";

/** GroenLinks-PvdA ended a day after PRO started; a new Kamer's fracties start within days of the old ones' end. */
const LINK_DAYS = 7;

export interface Period {
  since?: string | undefined;
  until?: string | undefined;
}

/** One Fractie row with its days; `name` as votes spell it, which every fractie input accepts. */
interface Span {
  id: string;
  name: string;
  keys: string[];
  start: string | null;
  end: string | null;
}

export interface Link {
  from: Span;
  to: Span;
  /** `from` had one member left: that member went on as `to`, which is no successor party. */
  sole: boolean;
}

export function spans(rows: readonly Fractie[]): Span[] {
  const out: Span[] = [];
  for (const f of rows) {
    const own = f.Afkorting ?? f.NaamNL;
    if (!f.Id || !own) continue;
    const name = VOTE_NAMES.get(own) ?? own;
    const keys = [own, f.NaamNL ?? own, name].map((k) => k.toLowerCase());
    out.push({ id: f.Id, name, keys, start: day(f.DatumActief), end: day(f.DatumInactief) });
  }
  return out;
}

function near(a: string, b: string): boolean {
  return a >= addDays(b, -LINK_DAYS) && a <= addDays(b, LINK_DAYS);
}

/** Starts inside the period (after `since`). Without `since` every start counts. */
function startsInside(s: Span, p: Period): boolean {
  return s.start !== null && (p.since === undefined || s.start > p.since) && s.start <= (p.until ?? today());
}

/** Ends before the period does. */
function endsInside(s: Span, p: Period): boolean {
  return s.end !== null && s.end < (p.until ?? today());
}

function coversPeriod(s: Span, p: Period): boolean {
  return p.since !== undefined && !endsInside(s, p) && s.start !== null && s.start <= p.since;
}

/** The rows of one asked name that did not exist for the whole period; none when one row covers it. */
function brokenSpans(name: string, all: readonly Span[], p: Period): Span[] {
  const key = name.toLowerCase();
  const own = all.filter((s) => s.keys.includes(key));
  if (own.some((s) => coversPeriod(s, p))) return [];
  return own.filter((s) => (s.start !== null && p.since !== undefined && s.start > p.since) || endsInside(s, p) || (p.since === undefined && s.start !== null));
}

/** The rows that could be the other side of a change of `s`: ended around its start, or started around its end. */
function candidates(s: Span, all: readonly Span[]): Span[] {
  return all.filter((o) => o.id !== s.id && ((s.start && o.end && near(o.end, s.start)) || (s.end && o.start && near(o.start, s.end))));
}

interface Seat {
  persoon: string;
  van: string | null;
  tot: string | null;
}

/** Who held a seat at the fractie's end (`last`) or start (`first`). */
function membersAt(seats: readonly Seat[], at: string, side: "first" | "last"): Set<string> {
  const out = new Set<string>();
  for (const s of seats) {
    const there = side === "last" ? s.tot === null || s.tot >= addDays(at, -LINK_DAYS) : s.van !== null && s.van <= addDays(at, LINK_DAYS);
    if (there) out.add(s.persoon);
  }
  return out;
}

/** More than half of A's last members sat in B at its start. */
export function succeeded(a: Span, b: Span, seats: ReadonlyMap<string, readonly Seat[]>): boolean {
  if (!a.end || !b.start || !near(a.end, b.start)) return false;
  const last = membersAt(seats.get(a.id) ?? [], a.end, "last");
  const first = membersAt(seats.get(b.id) ?? [], b.start, "first");
  let moved = 0;
  for (const p of last) if (first.has(p)) moved++;
  return moved * 2 > last.size;
}

/** The links between the changed rows and their candidates: one seat request, none without candidates. */
const linksOf = Effect.fn("tk.fractieLinks")(function* (changed: readonly Span[], all: readonly Span[]): TkFn<Link[]> {
  const pairs: [Span, Span][] = [];
  const ids = new Set<string>();
  for (const s of changed)
    for (const o of candidates(s, all)) {
      pairs.push([s, o], [o, s]);
      ids.add(s.id).add(o.id);
    }
  if (!ids.size) return [];
  const { rows } = yield* list<FractieZetelPersoon>(
    "FractieZetelPersoon",
    {
      $filter: and(ND, idIn("FractieZetel/Fractie/Id", [...ids].sort())),
      $select: "Persoon_Id,Van,TotEnMet",
      $orderby: "Id",
      $expand: "FractieZetel($select=Id;$expand=Fractie($select=Id))",
    },
    Number.POSITIVE_INFINITY,
    TTL.fractieNames,
  );
  const seats = new Map<string, Seat[]>();
  for (const r of rows) {
    const id = r.FractieZetel?.Fractie?.Id;
    if (!id || !r.Persoon_Id) continue;
    const seat = { persoon: r.Persoon_Id, van: day(r.Van), tot: day(r.TotEnMet) };
    const own = seats.get(id);
    if (own) own.push(seat);
    else seats.set(id, [seat]);
  }
  const out = new Map<string, Link>();
  for (const [from, to] of pairs)
    if (succeeded(from, to, seats)) out.set(`${from.id} ${to.id}`, { from, to, sole: membersAt(seats.get(from.id) ?? [], from.end as string, "last").size === 1 });
  return [...out.values()];
});

/**
 * "Nieuw Sociaal Contract: 2023-12-05 t/m 2025-11-11" for a fractie that did not exist on day d; nothing when it did.
 * The name matches as the seat filter does: the afkorting or a vote spelling exactly, else part of the name.
 */
export const existedNote = Effect.fn("tk.fractieExistedNote")(function* (name: string, d: string): TkFn<string | undefined> {
  const all = spans(yield* fractieRows());
  const key = name.toLowerCase();
  const exact = all.filter((s) => s.keys.includes(key));
  const own = exact.length ? exact : all.filter((s) => s.keys.some((k) => k.includes(key)));
  if (!own.length || own.some((s) => (s.start === null || s.start <= d) && (s.end === null || s.end >= d))) return undefined;
  return `geen zetels op ${d}; ${own.map((s) => `${s.name}: ${s.start} t/m ${s.end ?? "nu"}`).join("; ")}`;
});

function names(xs: readonly Span[]): string {
  return xs.map((s) => s.name).join(" en ");
}

/** "(voorganger A)", or when A had one member left "(het enige lid van A ging hierin verder)". */
function cameFrom(links: readonly Link[]): string {
  if (!links.length) return "";
  const from = names(links.map((l) => l.from));
  return links.every((l) => l.sole) ? ` (het enige lid van ${from} ging hierin verder)` : ` (voorganger ${from})`;
}

function wentTo(links: readonly Link[]): string {
  if (!links.length) return "";
  const to = names(links.map((l) => l.to));
  return links.every((l) => l.sole) ? ` (enige lid verder als ${to})` : ` (opvolger ${to})`;
}

/** "PRO: vanaf 2026-06-09 (voorganger GroenLinks-PvdA)" for one row of an asked name. */
function askedPart(s: Span, links: readonly Link[], p: Period): string | undefined {
  const before = links.filter((l) => l.to.id === s.id);
  const after = links.filter((l) => l.from.id === s.id);
  const parts: string[] = [];
  // without a since every fractie "starts inside": only a predecessor makes that worth saying
  if (startsInside(s, p) && (p.since !== undefined || before.length)) parts.push(`vanaf ${s.start}${cameFrom(before)}`);
  if (endsInside(s, p) || (s.end !== null && s.end < today())) parts.push(`t/m ${s.end}${wentTo(after)}`);
  return parts.length ? `${s.name}: ${parts.join(", ")}` : undefined;
}

const ASKED_NOTE = "; andere fractienamen zijn niet meegeteld, vraag die apart op";

const askedNote = Effect.fn("tk.askedFractieNote")(function* (asked: readonly string[], p: Period): TkFn<string | undefined> {
  const all = spans(yield* fractieRows());
  const changed = asked.flatMap((name) => brokenSpans(name, all, p));
  if (!changed.length) return undefined;
  const links = yield* linksOf(changed, all);
  const parts = changed.map((s) => askedPart(s, links, p)).filter((x): x is string => x !== undefined);
  return parts.length ? `${parts.join("; ")}${ASKED_NOTE}` : undefined;
});

const listedNote = Effect.fn("tk.listedFractieNote")(function* (listed: readonly string[], p: Period): TkFn<string | undefined> {
  if (!listed.length) return undefined;
  const all = spans(yield* fractieRows());
  const present = new Set(listed.map((n) => n.toLowerCase()));
  const changed = all.filter((s) => s.keys.some((k) => present.has(k)) && ((startsInside(s, p) && p.since !== undefined) || endsInside(s, p)));
  const links = yield* linksOf(changed, all);
  const parts: string[] = [];
  // a change outside the period says nothing about these figures
  for (const l of links)
    if (startsInside(l.to, p) || endsInside(l.from, p))
      parts.push(`${l.from.name} t/m ${l.from.end}${l.sole ? ", enige lid verder als" : " →"} ${l.to.name} vanaf ${l.to.start}`);
  return parts.length ? `aparte rijen, niet samengeteld: ${parts.join("; ")}` : undefined;
});

/**
 * The note for figures per fractie over a period: `asked` are the fractie names the caller gave (as resolved),
 * `listed` the names in the rows when none was given. A failed lookup gives no note: the figures stand on their own.
 */
export const periodNote = Effect.fn("tk.fractiePeriodNote")(function* (
  asked: readonly (string | undefined)[],
  listed: readonly (string | null | undefined)[],
  p: Period,
): TkFn<string | undefined> {
  const given = asked.filter((n): n is string => !!n);
  const note = given.length ? askedNote(given, p) : listedNote(listed.filter((n): n is string => !!n), p);
  return yield* Effect.orElseSucceed(note, () => undefined);
});

/** Two optional notes as one. */
export function joinNotes(...notes: readonly (string | undefined)[]): string | undefined {
  const given = notes.filter(Boolean);
  return given.length ? given.join("; ") : undefined;
}
