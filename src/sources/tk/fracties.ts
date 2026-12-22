/**
 * Fractie names as people type them ("GL-PvdA", "Partij voor de Dieren", "cu") against the two name spaces of the
 * gegevensmagazijn: `Fractie.Afkorting` (tk_members filters on it) and `FractieNaam` on Stemming and ZaakActor (votes,
 * motions, ranking), where 6 of 44 names are no afkorting ("GroenLinks" for GL, "NSC", "Keijzer" for "Lid Keijzer").
 * An input that works today is never rewritten: the name lookups run only after a call found nothing (the Fractie rows
 * alone are also read, cached, for the note of fractie-history.ts).
 */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { closest, fold } from "../../lib/closest.ts";
import { and } from "../../lib/odata.ts";
import type { Fractie } from "./model.ts";
import { groupBy, list, ND, TTL, type Tk, type TkFn } from "./odata.ts";

/** One thing a call can be named by: `name` as the target entity spells it, `keys` every spelling that means it. */
export interface FractieEntry {
  name: string;
  keys: string[];
}

export type Resolution =
  | { kind: "same" }
  | { kind: "resolved"; name: string }
  | { kind: "ambiguous"; names: string[] }
  | { kind: "none"; suggestions: string[] };

/**
 * Spellings that folding cannot reach, keyed by fold, valued with an entry key. Each failed in the #72 measurement.
 * An alias counts only when its target is among the entries.
 */
const ALIAS: ReadonlyMap<string, string> = new Map([
  // "GL-PvdA" folds to glpvda, the name to groenlinkspvda
  ["glpvda", "GroenLinks-PvdA"],
  // "CU" is the common short form of ChristenUnie
  ["cu", "ChristenUnie"],
]);

/** The vote spellings (live 2026-12-22) that are neither the afkorting nor the NaamNL, or only the NaamNL: by afkorting. */
export const VOTE_NAMES: ReadonlyMap<string, string> = new Map([
  ["BRINK", "Brinkman"],
  ["GL", "GroenLinks"],
  ["Groep Keijzer", "Keijzer"],
  ["Nieuw Sociaal Contract", "NSC"],
  ["vKA", "Van Kooten-Arissen"],
]);

const MAX_SUGGESTIONS = 3;
/** More keys than suggestions: two keys of one entry (afkorting and NaamNL) count as one suggestion. */
const SUGGESTION_KEYS = 8;

interface Index {
  /** fold of a key → the distinct entry names it can mean, in entry order. */
  byFold: Map<string, string[]>;
  /** One key per fold, the candidates for suggestions; each maps back to its names through `byFold`. */
  keys: string[];
  /** The entry names exactly as spelled. */
  names: Set<string>;
}

function addName(map: Map<string, string[]>, key: string, name: string): void {
  const names = map.get(key);
  if (!names) map.set(key, [name]);
  else if (!names.includes(name)) names.push(name);
}

/** Every key folded once: O(total keys); a name list per fold is a handful at most. */
function indexOf(entries: readonly FractieEntry[]): Index {
  const byFold = new Map<string, string[]>();
  const keys: string[] = [];
  const names = new Set<string>();
  for (const e of entries) {
    names.add(e.name);
    for (const k of e.keys) {
      const f = fold(k);
      if (f === "") continue;
      if (!byFold.has(f)) keys.push(k);
      addName(byFold, f, e.name);
    }
  }
  return { byFold, keys, names };
}

function suggestionsFor(input: string, index: Index): string[] {
  const out: string[] = [];
  for (const key of closest(input, index.keys, { max: SUGGESTION_KEYS }))
    for (const name of index.byFold.get(fold(key)) ?? []) if (!out.includes(name)) out.push(name);
  return out.slice(0, MAX_SUGGESTIONS);
}

/** The entry names the input folds to, directly or through an alias whose target is among the entries. */
function hitsFor(input: string, index: Index): string[] {
  const f = fold(input);
  const hits = [...(index.byFold.get(f) ?? [])];
  const target = ALIAS.get(f);
  for (const name of target ? (index.byFold.get(fold(target)) ?? []) : []) if (!hits.includes(name)) hits.push(name);
  return hits;
}

/**
 * Which entry an input means. `same`: it is an entry's name exactly (the rows compare case-sensitively, so a case variant is `resolved`), so a call that found nothing found
 * nothing for a real reason. `resolved`: one entry name matches by fold or alias. `ambiguous`: several do, none is
 * picked. `none`: nothing matches; `suggestions` are the nearest entry names.
 */
export function resolveFractie(input: string, entries: readonly FractieEntry[]): Resolution {
  const index = indexOf(entries);
  if (index.names.has(input.trim())) return { kind: "same" };
  const hits = hitsFor(input, index);
  if (hits.length === 1) return { kind: "resolved", name: hits[0] as string };
  if (hits.length > 1) return { kind: "ambiguous", names: hits };
  return { kind: "none", suggestions: suggestionsFor(input, index) };
}

// ---------- loading the two name spaces, and re-running a call that found nothing ----------

type Space = "afkorting" | "actor";

/** Every Fractie row, inactive ones too: a fractie that split or merged is still named in old votes. */
export function fractieRows(): Tk<Fractie[]> {
  return Effect.map(
    list<Fractie>(
      "Fractie",
      { $filter: ND, $select: "Id,Afkorting,NaamNL,DatumActief,DatumInactief", $orderby: "Afkorting,Id" },
      Number.POSITIVE_INFINITY,
      TTL.fractieNames,
    ),
    (r) => r.rows,
  );
}

/** `Fractie.Afkorting` entries (tk_members): the afkorting, spelled also as the fractie's NaamNL. */
export function afkortingEntries(): Tk<FractieEntry[]> {
  return Effect.map(fractieRows(), (rows) => {
    const out: FractieEntry[] = [];
    for (const f of rows)
      if (f.Afkorting) out.push({ name: f.Afkorting, keys: [f.Afkorting, f.NaamNL, VOTE_NAMES.get(f.Afkorting)].filter((k): k is string => !!k) });
    return out;
  });
}

interface NameRow {
  FractieNaam?: string | null;
}

/** The distinct names, first seen first. */
function distinctNames(...groups: readonly (readonly NameRow[])[]): string[] {
  const seen = new Set<string>();
  for (const g of groups) for (const r of g) if (r.FractieNaam) seen.add(r.FractieNaam);
  return [...seen];
}

/** Fracties by the lower-cased afkorting and NaamNL they go by. */
function fractiesByName(rows: readonly Fractie[]): Map<string, Fractie[]> {
  const byName = new Map<string, Fractie[]>();
  for (const f of rows)
    for (const key of new Set([f.Afkorting, f.NaamNL]))
      if (key) {
        const list = byName.get(key.toLowerCase());
        if (list) list.push(f);
        else byName.set(key.toLowerCase(), [f]);
      }
  return byName;
}

/**
 * `FractieNaam` entries (votes, motions, ranking): the names that occur on fractie-level Stemming and on ZaakActor,
 * each also spelled as the afkorting and NaamNL of the Fractie rows that carry that name.
 */
export const actorEntries = Effect.fn("tk.actorEntries")(function* (): TkFn<FractieEntry[]> {
  const [stem, actor, fracties] = yield* Effect.all(
    [
      groupBy<NameRow>("Stemming", "FractieNaam", { filter: and(ND, "Persoon_Id eq null"), ttlSeconds: TTL.fractieNames }),
      groupBy<NameRow>("ZaakActor", "FractieNaam", { filter: and(ND, "FractieNaam ne null"), ttlSeconds: TTL.fractieNames }),
      fractieRows(),
    ],
    { concurrency: "unbounded" },
  );
  const byName = fractiesByName(fracties);
  return distinctNames(stem.rows, actor.rows).map((name) => {
    const keys = [name];
    for (const f of byName.get(name.toLowerCase()) ?? []) keys.push(...[f.Afkorting, f.NaamNL].filter((k): k is string => !!k));
    return { name, keys };
  });
});

/**
 * What the input means in `space`. undefined when the lookup failed or found no fracties: the caller keeps its own
 * (empty) answer, as before this lookup existed.
 */
export const resolveIn = Effect.fn("tk.resolveFractieIn")(function* (space: Space, input: string): TkFn<Resolution | undefined> {
  const load = space === "actor" ? actorEntries() : afkortingEntries();
  const entries = yield* Effect.orElseSucceed(load, (): FractieEntry[] => []);
  return entries.length > 0 ? resolveFractie(input, entries) : undefined;
});

const NAME_HINT = "Use the fractie name as at the votes (tk_parties afkorting for current fracties).";

/** The nearest names as a sentence, or nothing. */
export function didYouMean(suggestions: readonly string[]): string {
  return suggestions.length > 0 ? `Did you mean ${suggestions.map((s) => JSON.stringify(s)).join(", ")}? ` : "";
}

/** Nothing matched `input` in the names used at the votes. */
export function noFractie(input: string, suggestions: readonly string[]): ToolInputError {
  return inputError(`no fractie matches "${input}"`, `${didYouMean(suggestions)}${NAME_HINT}`);
}

function ambiguousFractie(input: string, names: readonly string[]): ToolInputError {
  return inputError(`"${input}" matches several fracties: ${names.map((n) => JSON.stringify(n)).join(", ")}`, "Use one of these names exactly.");
}

export interface Rerun<A> {
  space: Space;
  /** The fractie input the first run used. */
  party: string;
  /** The first run found nothing for the fractie. */
  empty: (first: A) => boolean;
  /** The same call under another name. */
  rerun: (name: string) => Tk<A>;
  /** The error when nothing matches; default: {@link noFractie}. */
  none?: (suggestions: readonly string[]) => ToolInputError;
}

/**
 * `first` when it has something, or when the input is already a name (or nothing can be looked up). Otherwise the
 * input is resolved and the call runs again under the resolved name; the party that answered comes back with it.
 * The lookup runs only here, so a call that works sends exactly the requests it always did.
 */
export const orResolved = Effect.fn("tk.orResolved")(function* <A>(first: A, o: Rerun<A>): TkFn<{ value: A; party: string }> {
  if (!o.empty(first)) return { value: first, party: o.party };
  const r = yield* resolveIn(o.space, o.party);
  if (!r || r.kind === "same") return { value: first, party: o.party };
  if (r.kind === "resolved") return { value: yield* o.rerun(r.name), party: r.name };
  if (r.kind === "ambiguous") return yield* ambiguousFractie(o.party, r.names);
  return yield* (o.none ?? ((s) => noFractie(o.party, s)))(r.suggestions);
});

/**
 * The names of `only` as the rows spell them: a name that no row carries is resolved against the vote names, and
 * left alone when it is one, when nothing can be looked up, or (an error) when nothing matches.
 */
export const presentNames = Effect.fn("tk.presentNames")(function* (only: readonly string[], present: ReadonlySet<string>): TkFn<string[]> {
  const missing = only.filter((name) => !present.has(name));
  // loaded once, for all missing names (and not at all when none is missing)
  const entries = missing.length > 0 ? yield* Effect.orElseSucceed(actorEntries(), (): FractieEntry[] => []) : [];
  const out: string[] = [];
  for (const name of only) {
    const r = present.has(name) || entries.length === 0 ? undefined : resolveFractie(name, entries);
    if (r?.kind === "resolved") out.push(r.name);
    else if (r?.kind === "ambiguous") return yield* ambiguousFractie(name, r.names);
    else if (r?.kind === "none") return yield* noFractie(name, r.suggestions);
    else out.push(name);
  }
  return out;
});
