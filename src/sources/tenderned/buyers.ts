/**
 * Buyers (aanbestedende diensten): the lookup behind tenderned_buyers and the name → id resolution of the
 * `opdrachtgever` filter. The list route only takes 32-hex ids, so a name is searched first
 * (`/aanbestedendediensten?search=`, 2 761 buyers, size ≤ 100).
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { fold } from "../../lib/closest.ts";
import { norm } from "../../lib/text.ts";
import { DAY_S, tnGet, type TnError } from "./client.ts";
import { MAX_BUYERS } from "./filters.ts";

type Obj = Record<string, unknown>;

export interface Buyer {
  id: string;
  naam: string;
  plaats: string | null;
}

const HEX_ID = /^[0-9a-f]{32}$/i;
const NON_ALNUM = /[^a-z0-9]+/g;
const MAX_CANDIDATES = 10;
const PAGE = 100;
const PREFIXES = ["gemeente", "provincie"] as const;

export function isBuyerId(s: string): boolean {
  return HEX_ID.test(s);
}

/** Lower case words separated by single spaces, for whole-word comparison. */
function words(s: string): string {
  return norm(s).replace(NON_ALNUM, " ").trim();
}

function buyerOf(r: Obj): Buyer {
  const place = (r.vestigingsadres as Obj | undefined)?.plaats;
  return { id: String(r.aanbestedendedienstId), naam: String(r.naam ?? ""), plaats: typeof place === "string" && place !== "" ? place : null };
}

/** One `/aanbestedendediensten` page for a name (cached a day): the first `size` hits and the total. */
export const searchBuyers = Effect.fn("tenderned.searchBuyers")(function* (name: string, size: number): Effect.fn.Return<{ totaal: number; buyers: Buyer[] }, TnError, Upstream | Cache> {
  const page = yield* tnGet<{ content?: Obj[]; totalElements?: number }>("/aanbestedendediensten", [["search", name], ["size", String(size)]], { ttlSeconds: DAY_S });
  const buyers = (page.content ?? []).map(buyerOf);
  return { totaal: page.totalElements ?? buyers.length, buyers };
});

function candidateList(hits: readonly Buyer[]): string {
  return hits.slice(0, MAX_CANDIDATES).map((h) => `${h.naam}${h.plaats ? ` (${h.plaats})` : ""} ${h.id}`).join("; ");
}

export interface Picked {
  buyers: Buyer[];
  note?: string;
}

/**
 * Exact name, else "Gemeente <name>", else every hit whose name starts with the query words (≤ MAX_BUYERS: Rijkswaterstaat
 * is split in many units, all named "Rijkswaterstaat …"); else an error with candidates. A name that merely contains the
 * words ("Den Bosch" in three museums and schools) is never merged: those are different organisations.
 */
export function pickBuyers(name: string, hits: readonly Buyer[]): Picked {
  const q = words(name);
  if (hits.length === 0) throw inputError(`no buyer named "${name}"`, "Try a shorter name with tenderned_buyers.");
  const exact = hits.filter((h) => words(h.naam) === q);
  if (exact.length) return { buyers: exact };
  const prefixed = PREFIXES.map((p) => ({ p, found: hits.filter((h) => words(h.naam) === `${p} ${q}`) }));
  const gemeente = prefixed[0]?.found ?? [];
  if (gemeente.length) {
    const other = prefixed[1]?.found[0];
    return { buyers: gemeente, ...(other ? { note: `"${name}" is Gemeente ${name}; ${other.naam} is also a buyer (use its name or id for that one)` } : {}) };
  }
  const starts = hits.every((h) => `${words(h.naam)} `.startsWith(`${q} `));
  if (starts && hits.length <= MAX_BUYERS) {
    return { buyers: [...hits], note: `"${name}" matches ${hits.length} buyers, counted together: ${hits.map((h) => h.naam).join("; ")}` };
  }
  throw inputError(`"${name}" matches several buyers`, `Pick one by its exact name or id: ${candidateList(hits)}. tenderned_buyers lists more.`);
}

export interface Resolved {
  buyers: { id: string; naam: string | null }[];
  notes: string[];
}

const resolveOne = Effect.fn("tenderned.resolveBuyer")(function* (name: string): Effect.fn.Return<Picked, TnError, Upstream | Cache> {
  if (isBuyerId(name)) return { buyers: [{ id: name.toLowerCase(), naam: "", plaats: null }] };
  const { buyers } = yield* searchBuyers(name, PAGE);
  return yield* fromPure(() => pickBuyers(name, buyers));
});

/** Names and ids of the `opdrachtgever` filter → the ids to send, with the buyers resolved (echoed in the result). */
export const resolveBuyers = Effect.fn("tenderned.resolveBuyers")(function* (names: readonly string[]): Effect.fn.Return<Resolved, TnError, Upstream | Cache> {
  const picks = yield* Effect.forEach(names, (n) => resolveOne(n.trim()), { concurrency: 4 });
  const seen = new Map<string, string | null>();
  const notes: string[] = [];
  for (const p of picks) {
    for (const b of p.buyers) if (!seen.has(b.id)) seen.set(b.id, b.naam === "" ? null : b.naam);
    if (p.note) notes.push(p.note);
  }
  if (seen.size > MAX_BUYERS) return yield* tooMany(seen.size);
  return { buyers: [...seen].map(([id, naam]) => ({ id, naam })), notes };
});

export function tooMany(n: number): Effect.Effect<never, ToolInputError> {
  return Effect.fail(inputError(`the opdrachtgever values match ${n} buyers`, `At most ${MAX_BUYERS} buyers per call: use exact names or ids.`));
}

/** tenderned_buyers: buyers whose name contains `naam`. */
export const findBuyers = Effect.fn("tenderned.buyers")(function* (input: { naam: string; limit?: number | undefined }): Effect.fn.Return<unknown, TnError, Upstream | Cache> {
  // always the full page (cached): ranking the exact names first needs all of it, and limit cuts afterwards
  const { totaal, buyers } = yield* searchBuyers(input.naam, PAGE);
  const q = fold(input.naam);
  // the search is on the name, but exact names first helps: "Gemeente Utrecht" before "Utrechtse Heuvelrug"
  const rank = (b: Buyer): number => (fold(b.naam) === q ? 0 : fold(b.naam) === `gemeente${q}` ? 1 : 2);
  const sorted = buyers.map((b, i) => ({ b, i, r: rank(b) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.b);
  const shown = sorted.slice(0, input.limit ?? 20);
  const more = totaal - shown.length;
  return { totaal, opdrachtgevers: shown, ...(more > 0 ? { notes: [`${more} more; give a longer name`] } : {}) };
});
