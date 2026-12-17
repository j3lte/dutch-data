/** Grouping into a `Map` of lists, built in one pass (index first, then join). */

/** Append `v` to the list under `k`, creating the list on first use. */
export function pushTo<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}
