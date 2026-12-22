/**
 * Gemeentelijke herindelingen from the RegioS code descriptions of 03759ned: "Gemeentelijke herindeling per
 * 24-03-2022, ontvangen van: - Amsterdam (GM0363), - Weesp (GM0457)" or "Ontstaan per 01-01-2023, ontvangen van: …".
 * Sources that file older data under today's gemeente (BRON) sum these predecessors for a population in today's
 * borders. Grenswijzigingen (a few hectares) are left out.
 */
import { Effect } from "effect";
import { qs } from "../../lib/odata.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { findTable } from "./catalog.ts";
import { cbsJson, V4, type CbsError } from "./http.ts";
import { cachedMeta, type MetaError, type MetaServices } from "./meta.ts";
import { T_BEV } from "./tables.ts";

/** Whole gemeenten that became this gemeente on `datum` (YYYY-MM-DD), the gemeente itself included. */
export interface Herindeling {
  datum: string;
  codes: string[];
}

const HEADER = /^(Gemeentelijke herindeling|Ontstaan) per (\d{2})-(\d{2})-(\d{4}), ontvangen van:/;
const OTHER_HEADER = /^\S.* per \d{2}-\d{2}-\d{4}/;
const MEMBER = /^- .*\((GM\d{4})\)/;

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

/** Every gemeente's herindelingen from 03759ned, with the table's Modified they were read at. */
interface Herindelingen {
  stamp: string;
  byCode: Record<string, Herindeling[]>;
}

/**
 * One `startswith(Identifier,'GM')` RegioSCodes request for all gemeenten (about 850 codes), kept for the metadata TTL (30 days) while
 * 03759ned's Modified is the catalog's; the gemeenten without a herindeling are left out of `byCode`.
 */
const allHerindelingen = Effect.fn("cbs.allHerindelingen")(function* (): Effect.fn.Return<Herindelingen, MetaError, MetaServices> {
  const table = yield* findTable(T_BEV);
  const url = `${V4}/CBS/${T_BEV}/RegioSCodes${qs({ $filter: "startswith(Identifier,'GM')", $select: "Identifier,Description" })}`;
  const load = Effect.map(cbsJson<{ value?: { Identifier?: string; Description?: string | null }[] }>(url), (r): Herindelingen => {
    const byCode: Record<string, Herindeling[]> = {};
    for (const x of r.value ?? []) {
      const code = String(x.Identifier ?? "").trim();
      const her = herindelingen(code, x.Description ?? "");
      if (code && her.length) byCode[code] = her;
    }
    return { stamp: table.stamp, byCode };
  });
  return yield* cachedMeta<Herindelingen, CbsError, Upstream>(`herindelingen2:${T_BEV}`, (v) => v.stamp === table.stamp, load);
});

/** Every gemeente's herindelingen by code (abolished ones too); a predecessor listed by several was split. */
export const herindelingenByCode = Effect.fn("cbs.herindelingenByCode")(function* (): Effect.fn.Return<Readonly<Record<string, Herindeling[]>>, MetaError, MetaServices> {
  return (yield* allHerindelingen()).byCode;
});

/** A gemeente's herindelingen from 03759ned (the shared all-gemeenten request, cached for 30 days). */
export const herindelingenOf = Effect.fn("cbs.herindelingenOf")(function* (code: string): Effect.fn.Return<Herindeling[], MetaError, MetaServices> {
  return (yield* allHerindelingen()).byCode[code] ?? [];
});

/** The herindelingen of many gemeenten at once, from the same shared request. Codes 03759ned doesn't know are absent. */
export const herindelingenMany = Effect.fn("cbs.herindelingenMany")(function* (codes: readonly string[]): Effect.fn.Return<Map<string, Herindeling[]>, MetaError, MetaServices> {
  const all = (yield* allHerindelingen()).byCode;
  const out = new Map<string, Herindeling[]>();
  for (const c of new Set(codes)) {
    const her = all[c];
    if (her?.length) out.set(c, her);
  }
  return out;
});
