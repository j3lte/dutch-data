/**
 * How a part of a text is named in an answer, so that `dso_text` finds that same part again: by its kind and number,
 * else by its title, with `#2` and so on where several parts would read the same.
 */
import { norm } from "../../lib/text.ts";

const SPACES = /\s+/g;
/** Also before the `#2` of a name that several parts have. */
const END_DOTS = /\.+(?=$| #\d+$)/;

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
