/** CSV line splitting, shared by the sources that read downloads. */

/**
 * Split one logical CSV line (RFC 4180 quoting: "" inside quotes is a quote), its first `max` fields. Slices, no
 * per-character concat.
 */
export function splitCsvLine(line: string, d: string, max = Number.POSITIVE_INFINITY): string[] {
  const out: string[] = [];
  const n = line.length;
  let i = 0;
  while (out.length < max) {
    if (line.charCodeAt(i) === 34 /* " */) {
      const parts: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j <= n) {
        const q = line.indexOf('"', j);
        if (q < 0) {
          parts.push(line.slice(j));
          j = n;
          break;
        }
        if (line.charCodeAt(q + 1) === 34) {
          parts.push(line.slice(j, q + 1));
          j = q + 2;
          continue;
        }
        parts.push(line.slice(j, q));
        j = q + 1;
        closed = true;
        break;
      }
      const next = closed ? line.indexOf(d, j) : -1;
      // text between a closing quote and the delimiter is kept (lenient, as before)
      parts.push(closed ? (next < 0 ? line.slice(j) : line.slice(j, next)) : "");
      out.push(parts.join(""));
      if (next < 0) return out;
      i = next + 1;
    } else {
      const next = line.indexOf(d, i);
      if (next < 0) {
        out.push(line.slice(i));
        return out;
      }
      out.push(line.slice(i, next));
      i = next + 1;
    }
  }
  return out;
}
