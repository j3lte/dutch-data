/** rechtspraak_chain: walk a ruling's formal relations (appeal, cassation, conclusie) breadth-first, metadata only. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { CacheStore } from "../../core/cache/store.ts";
import type { ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { uniformRows } from "../../lib/output.ts";
import { CONCURRENCY, type RechtspraakError } from "./client.ts";
import { findDoc, normEcli, type Doc } from "./document.ts";

export interface Chain {
  documenten: Record<string, unknown>[];
  /** The walk hit `max` with rulings left to fetch. */
  gestopt: boolean;
}

/** One ruling of the chain: the metadata to follow and cite it, or `fout` when it is not published. */
export function chainRow(e: string, d: Doc | undefined): Record<string, unknown> {
  if (!d) return { ecli: e, fout: "niet gepubliceerd / niet gevonden" };
  return {
    ecli: e,
    type: d.type,
    instantie: d.instantie,
    datum: d.datum,
    zaaknummers: d.zaaknummers,
    relaties: d.relaties.map(({ ecli, soort, aanleg, gevolg }) => ({ ecli, soort, aanleg, gevolg })),
    samenvatting: d.samenvatting?.slice(0, 300),
  };
}

/** Related ECLIs of `docs` not seen yet, in order and deduplicated; a relation without a usable ECLI is skipped. */
export function nextLevel(docs: readonly (Doc | undefined)[], seen: ReadonlyMap<string, unknown>): string[] {
  const next: string[] = [];
  const queued = new Set<string>();
  for (const d of docs) {
    for (const rel of d?.relaties ?? []) {
      let x: string;
      try {
        x = normEcli(rel.ecli);
      } catch {
        continue;
      }
      if (seen.has(x) || queued.has(x)) continue;
      queued.add(x);
      next.push(x);
    }
  }
  return next;
}

/** Oldest first by datum (YYYY-MM-DD); rows without one first. */
function byDatum(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const da = String(a.datum ?? "");
  const db = String(b.datum ?? "");
  return da === db ? 0 : da < db ? -1 : 1;
}

/** Up to `max` rulings linked to `start` (one metadata request each), oldest first. */
export function appealChain(start: string, max: number): Effect.Effect<Chain, RechtspraakError | ToolInputError, Upstream | Cache | CacheStore> {
  return Effect.gen(function* () {
    const seen = new Map<string, Record<string, unknown>>();
    let frontier = [start];
    let gestopt = false;
    // breadth-first, one level per round; a level's documents are independent and load in parallel
    while (frontier.length) {
      const room = max - seen.size;
      if (room <= 0) {
        gestopt = true;
        break;
      }
      const batch = frontier.slice(0, room);
      if (frontier.length > room) gestopt = true;
      const docs = yield* Effect.forEach(batch, (e) => findDoc(e, true), { concurrency: CONCURRENCY });
      for (let i = 0; i < batch.length; i++) seen.set(batch[i] as string, chainRow(batch[i] as string, docs[i]));
      if (gestopt) break;
      frontier = nextLevel(docs, seen);
    }
    return { documenten: uniformRows([...seen.values()]).sort(byDatum), gestopt };
  });
}
