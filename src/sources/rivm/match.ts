/** A code or measure from what a person types: its code, its title, or words from the title. */
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { norm } from "../../lib/text.ts";

export interface Named {
  key: string;
  title: string;
}

const NUMBERING = /^\d+(\.(\d+|[a-z]))*\s+/;
const HYPHENS = /[-\s]+/g;
/** Choices an error lists in full; a longer list is cut to the closest. */
const ALL_CHOICES = 40;
const CLOSEST = 8;

/** norm, with a hyphen as a space: "hart- en vaatziekten" is "hart en vaatziekten". */
export function loose(s: string): string {
  return norm(s).replace(HYPHENS, " ").trim();
}

/** Title without the "2.1.10 " numbering some code lists carry. */
function plain(title: string): string {
  return loose(norm(title).replace(NUMBERING, ""));
}

/** All items whose code or title is `q`, else those whose title has every word of `q`. */
export function matches<T extends Named>(items: readonly T[], q: string, aliases: Readonly<Record<string, string>> = {}): T[] {
  const n = loose(q);
  const wanted = loose(aliases[n] ?? n);
  const exact = items.filter((i) => loose(i.key) === wanted || plain(i.title) === wanted || loose(i.title) === wanted);
  if (exact.length) return exact;
  const words = wanted.split(" ");
  return items.filter((i) => {
    const t = loose(i.title);
    return words.every((w) => t.includes(w));
  });
}

function pairs(s: string): Set<string> {
  const t = loose(s);
  return new Set(Array.from({ length: Math.max(t.length - 1, 0) }, (_, i) => t.slice(i, i + 2)));
}

/** Share of letter pairs two texts have in common (Dice). */
function likeness(a: Set<string>, title: string): number {
  const b = pairs(title);
  let common = 0;
  for (const p of a) if (b.has(p)) common++;
  return (2 * common) / (a.size + b.size || 1);
}

/** The titles closest to `q`, `first` in front: all of a short list. */
export function closest(items: readonly Named[], q: string, first: readonly string[] = []): string[] {
  const want = pairs(q);
  const sorted = items.map((i) => ({ title: i.title, score: likeness(want, i.title) })).sort((a, b) => b.score - a.score);
  const titles = [...new Set([...first, ...sorted.map((i) => i.title)])];
  return titles.slice(0, items.length > ALL_CHOICES ? CLOSEST : items.length);
}

/** Exactly one match, else an error that lists the choices. `near` puts likely titles first. */
export function matchOne<T extends Named>(what: string, items: readonly T[], q: string, aliases: Readonly<Record<string, string>> = {}, near: Readonly<Record<string, string>> = {}): T | ToolInputError {
  const hit = matches(items, q, aliases);
  if (hit.length === 1) return hit[0] as T;
  if (hit.length) return inputError(`${what} "${q}" matches several`, `Use one of: ${hit.map((i) => i.title).join("; ")}.`);
  const first = near[loose(q)];
  return inputError(`no ${what} "${q}"`, `Closest: ${closest(items, q, first ? [first] : []).join("; ")}.`);
}
