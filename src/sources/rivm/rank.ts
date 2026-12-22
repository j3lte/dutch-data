/** Local ranking: the server ignores `$orderby` on figures. */
export interface Ranked {
  code: string;
  value: number | null;
}

export interface Ranking {
  areas: number;
  without: number;
  /** Equal values share a rank. */
  top: { rang: number; code: string; value: number }[];
  /** Areas left out although they have the value of the last one shown. */
  tied: number;
}

export function rank(rows: readonly Ranked[], n: number, descending: boolean): Ranking {
  const have: { code: string; value: number }[] = [];
  for (const r of rows) if (r.value !== null) have.push({ code: r.code, value: r.value });
  const sign = descending ? -1 : 1;
  have.sort((a, b) => sign * (a.value - b.value) || a.code.localeCompare(b.code));
  const top: Ranking["top"] = [];
  for (const [i, r] of have.slice(0, n).entries()) {
    const before = top.at(-1);
    top.push({ rang: before?.value === r.value ? before.rang : i + 1, ...r });
  }
  const last = top.at(-1);
  const tied = last ? have.slice(top.length).filter((r) => r.value === last.value).length : 0;
  return { areas: rows.length, without: rows.length - have.length, top, tied };
}

/** What to say about a tie at the cut-off. */
export function tieNote(r: Ranking): string | undefined {
  const last = r.top.at(-1);
  return last && r.tied ? `Nog ${r.tied} met dezelfde waarde als rang ${last.rang} (${last.value}) staan niet in de lijst.` : undefined;
}
