/**
 * How a part of a text is named in an answer, so that `dso_text` finds that same part again: by its kind and number,
 * else by its title, with `#2` and so on where several parts would read the same.
 */
import { norm } from "../../lib/text.ts";

const SPACES = /\s+/g;
/** Also before the `#2` of a name that several parts have. */
const END_DOTS = /\.+(?=$| #\d+$)/;
/**
 * What points inside a part, from there to the end of a reference: "onder a", "sub b", "aanhef", "eerste lid". Only
 * with a letter or a number: "onder water" is a subject. A heading can end so too: try the full wording first.
 * The ordinals are a list: a heading can also end in "waarde" or "zijnde", with a lid after it.
 */
export const ITEM = /[\s,]+(?:aanhef|(?:onder|onderdeel|sub)\s+(?:[a-z]|\d+)|(?:eerste|tweede|derde|vierde|vijfde|zesde|zevende|achtste|negende|elfde|twaalfde|\w*(?:tiende|tigste|laatste)|\d+(?:e|de|ste))\s+lid)\b.*$/i;

/** How often a reference is made shorter to find a part above it: each round goes through all parts. */
export const MAX_SHORTER = 10;

/** Two ways of writing that name the same part have one key. */
export function addressKey(text: string): string {
  return norm(text).replace(SPACES, " ").trim().replace(END_DOTS, "");
}

/** The name of every part; `base` is what it would be called if it were the only one. */
export function addressesOf<T>(parts: readonly T[], base: (part: T) => string): Map<T, string> {
  const keys = parts.map((p) => addressKey(base(p)));
  const total = new Map<string, number>();
  for (const key of keys) total.set(key, (total.get(key) ?? 0) + 1);
  const seen = new Map<string, number>();
  return new Map(
    parts.map((part, i) => {
      const key = keys[i] ?? "";
      if (total.get(key) === 1) return [part, base(part)];
      const nth = (seen.get(key) ?? 0) + 1;
      seen.set(key, nth);
      return [part, `${base(part)} #${nth}`];
    }),
  );
}
