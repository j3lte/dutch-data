/** Dutch road numbers: letter (A, N, S, E) plus number, as people and feeds spell them differently ("a12", "A012"). */
const ROAD = /^([ANSE])[\s-]*0*(\d{1,3})$/;

/** One spelling per road: "A12" for "a12", "A012", "A-12" or " A 12 "; anything else upper-cased and trimmed. */
export function roadKey(s: string): string {
  const t = s.trim().toUpperCase();
  const m = ROAD.exec(t);
  return m ? `${m[1]}${m[2]}` : t;
}
