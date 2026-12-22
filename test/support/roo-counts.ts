/** How many bodies of one kind there should be: a counted number, moved by the changes since that day. */
export interface Sides {
  voor: string;
  na: string;
}

/** `prefix` is the kind's code prefix ("gm"); the rows are roo_changes rows, "naam (gm0153); …" per side. */
export function countAfter(counted: number, prefix: string, rows: readonly Sides[]): number {
  const code = new RegExp(`\\((${prefix}\\d+)\\)`, "g");
  const size = (side: string) => new Set([...side.matchAll(code)].map((m) => m[1])).size;
  return rows.reduce((n, r) => n + size(r.na) - size(r.voor), counted);
}
