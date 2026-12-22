/** What the tools share when they turn results into rows. */
import { pct, share } from "../../lib/numbers.ts";
import type { ListRow } from "./client.ts";
import type { Election } from "./elections.ts";
import { isJoint, isLocal, partyNames, unnumbered } from "./parties.ts";

export const CREDIT = "Kiesraad, CC0";

export interface ListOut {
  lijst: string;
  stemmen: number | null;
  procent: number | null;
  zetels: number | null;
  /** Eerste Kamer only. */
  gewogen?: number | null;
  gewogenPct?: number | null;
}

function total(rows: readonly ListRow[], of: "stemmen" | "gewogen"): number {
  let sum = 0;
  for (const row of rows) sum += row[of] ?? 0;
  return sum;
}

/** A weighted vote is worth hundreds: no vote by the Statenleden themselves adds up to this. */
const WEIGHTED_FROM = 10_000;

/** EK 2003 and 2007 give the weighted votes as votes: they are moved to their own column. */
function ownColumns(election: Election, rows: readonly ListRow[]): readonly ListRow[] {
  if (election.soort !== "EK" || total(rows, "gewogen") > 0 || total(rows, "stemmen") < WEIGHTED_FROM) return rows;
  return rows.map((r) => ({ ...r, gewogen: r.stemmen, stemmen: null }));
}

/** Rows by votes (weighted votes where the election has them), shares of the votes of the lists. */
export function listRows(election: Election, all: readonly ListRow[]): ListOut[] {
  const rows = ownColumns(election, all);
  const votes = total(rows, "stemmen");
  const weighted = total(rows, "gewogen");
  const order = weighted > 0 ? "gewogen" : "stemmen";
  return [...rows]
    .sort((a, b) => (b[order] ?? 0) - (a[order] ?? 0))
    .map((l) => ({
      lijst: l.naam,
      stemmen: l.stemmen,
      procent: l.stemmen === null ? null : share(l.stemmen, votes, 2),
      zetels: l.zetels,
      ...(weighted > 0 ? { gewogen: l.gewogen, gewogenPct: l.gewogen === null ? null : pct(l.gewogen, weighted) } : {}),
    }));
}

/** Where the lists do not add up to the valid votes the site gives (old elections): what procent is of. */
export function shareNote(code: string, all: readonly ListRow[], valid: number | null): string[] {
  const votes = total(all, "stemmen");
  if (valid === null || valid === 0 || votes === 0 || Math.abs(votes - valid) <= valid / 1000) return [];
  return [`${code}: procent is of the ${votes} votes of the lists; the site gives ${valid} valid votes.`];
}

type Votes = "both" | "weighted" | "cast";

function votesOf(rows: readonly ListOut[]): Votes {
  if (!rows.some((r) => r.gewogen != null)) return "cast";
  return rows.some((r) => r.stemmen !== null) ? "both" : "weighted";
}

const EK_VOTES: Readonly<Record<Votes, string>> = {
  both: "stemmen are cast by Statenleden, gewogen is weighted by province; seats follow gewogen.",
  weighted: "only weighted votes (gewogen, by province) are published.",
  cast: "stemmen are cast by Statenleden; no weighted votes are published.",
};

/** What the votes of each Eerste Kamer election are. */
export function ekNotes(shown: readonly { election: Election; rows: readonly ListOut[] }[]): string[] {
  const codes = new Map<Votes, string[]>();
  for (const { election, rows } of shown) {
    if (election.soort !== "EK") continue;
    const kind = votesOf(rows);
    const list = codes.get(kind);
    if (list) list.push(election.code);
    else codes.set(kind, [election.code]);
  }
  return [...codes].map(([kind, list]) => `${list.join(", ")}: ${EK_VOTES[kind]}`);
}

/** Turnout above 100%: more voters than the gemeente has on its roll. */
export function turnoutNote(pcts: readonly (number | null | undefined)[]): string[] {
  return pcts.some((p) => (p ?? 0) > 100) ? ["Turnout above 100%: people from elsewhere may vote there (kiezerspas), as on the Wadden islands."] : [];
}

const EXAMPLES = 3;

/** `"PGA/PvdA" (PvdA), "FWM-PvdA" (PvdA) and 2 more`: one example for each set of parties. */
function examples(names: readonly string[]): string {
  const sets = new Map<string, string>();
  for (const name of names) {
    const parties = partyNames(name).join(" + ");
    if (!sets.has(parties)) sets.set(parties, name);
  }
  const shown = [...sets].slice(0, EXAMPLES).map(([parties, name]) => `"${name}" (${parties})`);
  const rest = names.length - shown.length;
  return `${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** What a list of more than one party, or of a party and a local name, counts for. */
function mixedNotes(names: readonly string[], asked: boolean): string[] {
  const joint = names.filter(isJoint);
  const local = asked ? names.filter(isLocal) : [];
  return [
    ...(joint.length > 0 ? [`Gezamenlijke lijst van (joint list of) ${examples(joint)}: one list, counted whole; its votes are not split between the parties.`] : []),
    ...(local.length > 0 ? [`Lijst van een partij samen met of onder een lokale naam (one party with or under a local name): ${examples(local)}. The whole list is counted.`] : []),
  ];
}

export interface Shown {
  /** Totals over the whole country. */
  national: boolean;
  /** A party was asked for. */
  asked?: boolean;
  /** The rows have seats. */
  seats?: boolean;
}

/** The caveats of the lists shown, each once. */
export function listNotes(election: Election, names: readonly string[], { national, asked = false, seats = false }: Shown): string[] {
  const notes = mixedNotes(names, asked);
  if (national && seats && (election.soort === "GR" || election.soort === "PS" || election.soort === "WS")) {
    notes.push("National totals add up separate elections: zetels are over all councils together.");
  }
  return notes;
}

interface Countable {
  lijst: string;
  stemmen: number | null;
  procent: number | null;
  zetels: number | null;
  gewogen?: number | null;
  gewogenPct?: number | null;
}

function plus(a: number | null, b: number | null): number | null {
  return a === null && b === null ? null : Math.round(((a ?? 0) + (b ?? 0)) * 100) / 100;
}

function added<T extends Countable>(a: T, b: T, lijst: string): T {
  const weighted = a.gewogen === undefined ? {} : { gewogen: plus(a.gewogen, b.gewogen ?? null), gewogenPct: plus(a.gewogenPct ?? null, b.gewogenPct ?? null) };
  return { ...a, lijst, stemmen: plus(a.stemmen, b.stemmen), procent: plus(a.procent, b.procent), zetels: plus(a.zetels, b.zetels), ...weighted };
}

/** The parties that have several numbers in one election. */
export interface Bases {
  has(base: string): boolean;
}

/** `"CHU 1", "CHU 2" are numbered lists of one party`: one note per party. */
export function numberedNote(base: string, lists: Iterable<string>): string {
  const names = [...lists].map((name) => `"${name}"`).sort();
  return `${names.join(", ")} are numbered lists of one party: added as "${base}".`;
}

/**
 * The numbered lists of one party as one row; `notes` names what was added, `added` holds the same per party. With
 * `bases` (the parties that have several numbers in the election) only those lose the number, also when one stands
 * alone, and every other name stays as it is.
 */
export function addNumbered<T extends Countable>(rows: readonly T[], bases?: Bases): { rows: T[]; notes: string[]; added: Map<string, string[]> } {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const base = bases === undefined ? unnumbered(row.lijst) : underParty(row.lijst, bases);
    const group = groups.get(base);
    if (group) group.push(row);
    else groups.set(base, [row]);
  }
  const out: T[] = [];
  const notes: string[] = [];
  const summed = new Map<string, string[]>();
  for (const [base, group] of groups) {
    const first = group[0] as T;
    if (group.length === 1) out.push(bases === undefined ? first : { ...first, lijst: base });
    else {
      out.push(group.reduce((a, b) => added(a, b, base)));
      const names = group.map((row) => row.lijst);
      summed.set(base, names);
      notes.push(numberedNote(base, names));
    }
  }
  return { rows: out, notes, added: summed };
}

/** The name a list counts under: without its number only for a party in `bases`. */
export function underParty(name: string, bases: Bases): string {
  const base = unnumbered(name);
  return bases.has(base) ? base : name;
}

/** A list the databank writes twice with the same votes, counted once. */
export function twiceNotes(where: string, twice: readonly { naam: string; stemmen: number }[] = []): string[] {
  return twice.map((l) => `${where}: "${l.naam}" stands twice with ${l.stemmen} votes: counted once. Probably two lists for which the databank gives one figure, so one is not in the shares.`);
}
