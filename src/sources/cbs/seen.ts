/**
 * Which rows of a file are written already. A file can hold hundreds of thousands of rows, and a string per row costs
 * tens of megabytes, so a combination of listed codes is one bit: its place follows from the place of each code in its
 * list. Only a row with a code that is not in the list is kept as a string (CBS can have a code that the cached list
 * does not know yet).
 */

/**
 * `lists` holds the selected codes of each varying dimension. The function that comes back takes the codes of one row,
 * in the same order, and says whether this is the first time.
 */
export function seenRows(lists: readonly (readonly string[])[]): (codes: readonly string[]) => boolean {
  const places: Map<string, number>[] = [];
  let size = 1;
  for (const list of lists) {
    const of = new Map<string, number>();
    for (const code of list) if (!of.has(code)) of.set(code, of.size);
    places.push(of);
    size *= of.size;
  }
  const bits = new Uint8Array(Math.ceil(size / 8));
  const unlisted = new Set<string>();

  function placeOf(codes: readonly string[]): number | undefined {
    let at = 0;
    for (let i = 0; i < places.length; i++) {
      const of = places[i] as Map<string, number>;
      const place = of.get(codes[i] as string);
      if (place === undefined) return undefined;
      at = at * of.size + place;
    }
    return at;
  }

  function addUnlisted(key: string): boolean {
    if (unlisted.has(key)) return false;
    unlisted.add(key);
    return true;
  }

  return (codes) => {
    const at = placeOf(codes);
    if (at === undefined) return addUnlisted(codes.join("|"));
    const byte = at >> 3;
    const bit = 1 << (at & 7);
    const held = bits[byte] as number;
    if (held & bit) return false;
    bits[byte] = held | bit;
    return true;
  };
}
