/** What the tools share when they turn results into rows. */
import { pct, share } from "../../lib/numbers.ts";
import type { ListRow } from "./client.ts";
import type { Election } from "./elections.ts";
import { isJoint } from "./parties.ts";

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

/** Rows by votes (weighted votes where the election has them), shares computed from the votes. */
export function listRows(all: readonly ListRow[], valid: number | null): ListOut[] {
  const votes = valid ?? total(all, "stemmen");
  const weighted = total(all, "gewogen");
  const order = weighted > 0 ? "gewogen" : "stemmen";
  return [...all]
    .sort((a, b) => (b[order] ?? 0) - (a[order] ?? 0))
    .map((l) => ({
      lijst: l.naam,
      stemmen: l.stemmen,
      procent: l.stemmen === null ? null : share(l.stemmen, votes, 2),
      zetels: l.zetels,
      ...(weighted > 0 ? { gewogen: l.gewogen, gewogenPct: l.gewogen === null ? null : pct(l.gewogen, weighted) } : {}),
    }));
}

/** The caveats of the lists shown, each once. */
export function listNotes(election: Election, names: readonly string[], national: boolean): string[] {
  const notes: string[] = [];
  if (names.some(isJoint)) notes.push("A joint list (A / B) is one list: its votes are not split between the parties.");
  if (election.soort === "EK") notes.push("Eerste Kamer: cast by Statenleden; seats follow the weighted votes (gewogen).");
  if (national && (election.soort === "GR" || election.soort === "PS" || election.soort === "WS")) {
    notes.push("National totals add up separate elections: zetels are over all councils together.");
  }
  return notes;
}
