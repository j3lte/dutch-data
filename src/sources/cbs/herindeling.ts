/**
 * Gemeentelijke herindelingen from the RegioS code descriptions of 03759ned: "Gemeentelijke herindeling per
 * 24-03-2022, ontvangen van: - Amsterdam (GM0363), - Weesp (GM0457)" or "Ontstaan per 01-01-2023, ontvangen van: …".
 * Sources that file older data under today's gemeente (BRON) sum these predecessors for a population in today's
 * borders. Grenswijzigingen (a few hectares) are left out.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { qs } from "../../lib/odata.ts";
import { cbsJson, SOURCE_ID, V4 } from "./http.ts";
import type { MetaError, MetaServices } from "./meta.ts";

/** Whole gemeenten that became this gemeente on `datum` (YYYY-MM-DD), the gemeente itself included. */
export interface Herindeling {
  datum: string;
  codes: string[];
}

const HEADER = /^(Gemeentelijke herindeling|Ontstaan) per (\d{2})-(\d{2})-(\d{4}), ontvangen van:/;
const OTHER_HEADER = /^\S.* per \d{2}-\d{2}-\d{4}/;
const MEMBER = /^- .*\((GM\d{4})\)/;
const TTL_S = 30 * 24 * 3600;

/** The herindelingen in a RegioS description, in its order (newest first). */
export function herindelingen(code: string, description: string): Herindeling[] {
  const out: Herindeling[] = [];
  let cur: Herindeling | undefined;
  for (const raw of description.split(/\r?\n/)) {
    const line = raw.trim();
    const h = HEADER.exec(line);
    if (h) {
      cur = { datum: `${h[4]}-${h[3]}-${h[2]}`, codes: h[1] === "Ontstaan" ? [] : [code] };
      out.push(cur);
      continue;
    }
    if (OTHER_HEADER.test(line)) cur = undefined;
    const m = MEMBER.exec(line);
    if (cur && m?.[1] && !cur.codes.includes(m[1])) cur.codes.push(m[1]);
  }
  return out;
}

/** A gemeente's herindelingen from 03759ned (one filtered code request, cached for 30 days). */
export const herindelingenOf = Effect.fn("cbs.herindelingenOf")(function* (code: string): Effect.fn.Return<Herindeling[], MetaError, MetaServices> {
  const url = `${V4}/CBS/03759ned/RegioSCodes${qs({ $filter: `Identifier eq '${code}'`, $select: "Identifier,Description" })}`;
  const load = Effect.map(cbsJson<{ value?: { Description?: string | null }[] }>(url), (r) => herindelingen(code, r.value?.[0]?.Description ?? ""));
  return yield* Effect.flatMap(Cache, (c) => c.cached({ source: SOURCE_ID, key: `herindeling:${code}`, ttlSeconds: TTL_S }, load));
});

/** Codes per batched request: 400 × ~9 characters stays far below the ~8 000-character URL limit. */
const BATCH = 400;

/**
 * The herindelingen of many gemeenten at once: one `Identifier in (…)` RegioSCodes request per 400 codes, cached for
 * 30 days under the sorted code list. Codes 03759ned doesn't know are simply absent.
 */
export const herindelingenMany = Effect.fn("cbs.herindelingenMany")(function* (codes: readonly string[]): Effect.fn.Return<Map<string, Herindeling[]>, MetaError, MetaServices> {
  const sorted = [...new Set(codes)].sort();
  const out = new Map<string, Herindeling[]>();
  const chunks: string[][] = [];
  for (let i = 0; i < sorted.length; i += BATCH) chunks.push(sorted.slice(i, i + BATCH));
  const parts = yield* Effect.forEach(chunks, herindelingBatch, { concurrency: 2 });
  for (const part of parts) for (const [c, h] of part) if (h.length) out.set(c, h);
  return out;
});

function herindelingBatch(codes: readonly string[]): Effect.Effect<[string, Herindeling[]][], MetaError, MetaServices> {
  const url = `${V4}/CBS/03759ned/RegioSCodes${qs({ $filter: `Identifier in (${codes.map((c) => `'${c}'`).join(",")})`, $select: "Identifier,Description" })}`;
  const load = Effect.map(cbsJson<{ value?: { Identifier?: string; Description?: string | null }[] }>(url), (r) =>
    (r.value ?? []).map((x): [string, Herindeling[]] => [String(x.Identifier ?? "").trim(), herindelingen(String(x.Identifier ?? "").trim(), x.Description ?? "")]),
  );
  return Effect.flatMap(Cache, (c) => c.cached({ source: SOURCE_ID, key: `herindelingen:${codes.join(",")}`, ttlSeconds: TTL_S }, load));
}
