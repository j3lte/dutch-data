/** Change events as result rows. Pure. */
import type { ChangeEvent } from "./events.ts";
import type { Version } from "./seed-format.ts";

export interface ChangeRow {
  datum: string | null;
  soort: string;
  /** The organisations as they were before. */
  voor: string;
  na: string;
  toekomstig: boolean;
  /** Legal basis: Staatsblad, Staatscourant or gazette links. */
  grondslag: string | null;
  geregistreerd: string | null;
  opmerking: string | null;
}

export interface Names {
  now: ReadonlyMap<string, string>;
  /** By hv_ id. */
  was: Readonly<Record<string, Version>>;
}

/** An event the register kept only to say it was wrong names no organisation. */
export function isEmpty(e: ChangeEvent): boolean {
  return e.opgeheven.length + e.nieuw.length + e.blijft.length === 0;
}

function named(codes: readonly string[], names: Names): string {
  return codes.map((c) => `${names.now.get(c) ?? c} (${c})`).join("; ");
}

/** A state change has one organisation: before it had the version's name, after it the current one. */
function sides(e: ChangeEvent, names: Names): { voor: string; na: string; opmerking: string | null } {
  const old = e.versie === undefined ? undefined : names.was[e.versie];
  if (old === undefined) {
    const voor = named([...e.opgeheven, ...e.blijft], names);
    const na = named([...e.nieuw, ...e.blijft], names);
    return { voor: voor || "nieuw", na: na || "geen opvolger geregistreerd", opmerking: e.opmerking ?? null };
  }
  const same = old.naam === names.now.get(old.code);
  return {
    voor: `${old.naam} (${old.code})`,
    na: named([...e.nieuw, ...e.blijft], names),
    opmerking: e.opmerking ?? (same ? "Naam gelijk gebleven; het register zegt niet wat er veranderde." : null),
  };
}

export function changeRow(e: ChangeEvent, names: Names, day: string): ChangeRow {
  const { voor, na, opmerking } = sides(e, names);
  return {
    datum: e.datum === "" ? null : e.datum,
    soort: e.soort,
    voor,
    na,
    toekomstig: e.datum > day,
    grondslag: e.grondslag?.join(" ") ?? null,
    geregistreerd: e.geregistreerd ?? null,
    opmerking,
  };
}

/** Newest first; events without a date last. */
export function newestFirst(a: ChangeEvent, b: ChangeEvent): number {
  return b.datum.localeCompare(a.datum) || a.id.localeCompare(b.id);
}

export function involves(e: ChangeEvent, codes: ReadonlySet<string>): boolean {
  return e.opgeheven.some((c) => codes.has(c)) || e.nieuw.some((c) => codes.has(c)) || e.blijft.some((c) => codes.has(c));
}
