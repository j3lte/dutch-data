/**
 * Source-agnostic organisation-name helpers: whole-word normalisation and the "Gemeente <name>" / "Provincie <name>"
 * pick (people say "Utrecht" for the gemeente; registers list the organisations with their kind as a prefix).
 */
import { norm } from "./text.ts";

const NON_ALNUM = /[^a-z0-9]+/g;

/** Lower case words separated by single spaces, for whole-word comparison ("'s-Hertogenbosch" → "s hertogenbosch"). */
export function words(s: string): string {
  return norm(s).replace(NON_ALNUM, " ").trim();
}

export interface PrefixPick<T> {
  hits: T[];
  /** The first hit of a later prefix when an earlier one won (Provincie Utrecht next to Gemeente Utrecht). */
  other?: T;
}

/**
 * The items named "<prefix> <q>" for the first prefix that has any (`q` is already `words`-normalised); `other` is
 * the first item of the next prefix that also has one, so the caller can say the name is ambiguous. undefined when no
 * prefix matches.
 */
export function pickByPrefix<T>(q: string, items: readonly T[], nameOf: (item: T) => string, prefixes: readonly string[]): PrefixPick<T> | undefined {
  const names = items.map((item) => ({ item, name: words(nameOf(item)) }));
  const groups = prefixes.map((p) => names.filter((n) => n.name === `${p} ${q}`).map((n) => n.item));
  const first = groups.findIndex((g) => g.length > 0);
  if (first < 0) return undefined;
  const other = groups.slice(first + 1).find((g) => g.length > 0)?.[0];
  return { hits: groups[first] as T[], ...(other === undefined ? {} : { other }) };
}
