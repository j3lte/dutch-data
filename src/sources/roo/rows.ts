/** Change events as result rows. Pure. */
import { dayBefore, type ChangeEvent } from "./events.ts";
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
  /** hv_ ids whose name could not be fetched. */
  failed?: ReadonlySet<string>;
}

/** An event the register kept only to say it was wrong names no organisation. */
export function isEmpty(e: ChangeEvent): boolean {
  return e.opgeheven.length + e.nieuw.length + e.blijft.length === 0;
}

/** The name on `day`: that of the first earlier state that lasted until then or later, else today's. */
export function nameOn(code: string, day: string, names: Names): string {
  const later = day === "" ? [] : Object.values(names.was).filter((v) => v.code === code && v.tot !== undefined && v.tot >= day);
  return later.toSorted((a, b) => (a.tot as string).localeCompare(b.tot as string))[0]?.naam ?? names.now.get(code) ?? code;
}

function named(codes: readonly string[], day: string, names: Names): string {
  return codes.map((c) => `${nameOn(c, day, names)} (${c})`).join("; ");
}

function whyNoName(versie: string, names: Names): string {
  return names.failed?.has(versie) ? "De eerdere naam is niet opgehaald." : "Het register geeft de eerdere naam niet.";
}

/** A state change has one organisation: before it had the version's name, after it the name it had from that day. */
function sides(e: ChangeEvent, names: Names): { voor: string; na: string; opmerking: string | null } {
  const before = e.datum === "" ? "" : dayBefore(e.datum);
  const na = named([...e.nieuw, ...e.blijft], e.datum, names);
  const old = e.versie === undefined ? undefined : names.was[e.versie];
  if (old === undefined) {
    const voor = named([...e.opgeheven, ...e.blijft], before, names);
    const lost = e.versie === undefined ? null : whyNoName(e.versie, names);
    return { voor: voor || "nieuw", na: na || "geen opvolger geregistreerd", opmerking: e.opmerking ?? lost };
  }
  const voor = `${old.naam} (${old.code})`;
  return { voor, na, opmerking: e.opmerking ?? (voor === na ? "Naam gelijk gebleven; het register zegt niet wat er veranderde." : null) };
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

/** What to say of an announced event that the register dropped. */
export function droppedNote(e: ChangeEvent, names: ReadonlyMap<string, string>): string {
  const who = named([...e.opgeheven, ...e.nieuw, ...e.blijft], "", { now: names, was: {} });
  return `Een aangekondigde wijziging (${e.datum}, ${e.soort}: ${who}) staat niet meer in het register en is weggelaten.`;
}
