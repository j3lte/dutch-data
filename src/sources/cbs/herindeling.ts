/**
 * Gemeentelijke herindelingen from the RegioS code descriptions of 03759ned: "Gemeentelijke herindeling per
 * 24-03-2022, ontvangen van: - Amsterdam (GM0363), - Weesp (GM0457)" or "Ontstaan per 01-01-2023, ontvangen van: …".
 * Sources that file older data under today's gemeente (BRON) sum these predecessors for a population in today's
 * borders. Grenswijzigingen (a few hectares) are left out. A member of a herindeling also needs "Opgeheven per" that
 * date in its own description: CBS lists Weesp under Gooise Meren (2016) for 4 hectare and 0 inwoners. A new code can
 * also come from a "Naamswijziging" alone (De Friese Meren → De Fryske Marren).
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

/** Nine gemeenten of 2007 to 2011 have "Ontstaan per <date>, uit:", four of them without the comma. */
const HEADER = /^(Gemeentelijke herindeling|Ontstaan) per (\d{2})-(\d{2})-(\d{4}),? (?:ontvangen van|uit):/;
const RENAME = /^Naamswijziging per (\d{2})-(\d{2})-(\d{4})/;
const OLD_NAME = /^oude naam: .*\((GM\d{4})\)/;
const NEW_NAME = /^nieuwe naam: .*\((GM\d{4})\)/;
const ABOLISHED = /^Opgeheven per (\d{2})-(\d{2})-(\d{4})/;
const OTHER_HEADER = /^\S.* per \d{2}-\d{2}-\d{4}/;
const MEMBER = /^- .*\((GM\d{4})\)/;

/** The herindelingen and code changes in a RegioS description, in its order (newest first). */
export function herindelingen(code: string, description: string): Herindeling[] {
  const out: Herindeling[] = [];
  let cur: Herindeling | undefined;
  let renamed: string | undefined;
  for (const raw of description.split(/\r?\n/)) {
    const line = raw.trim();
    const old = renamed && OLD_NAME.exec(line)?.[1];
    if (old && old !== code) out.push({ datum: renamed as string, codes: [old] });
    renamed = isoDate(RENAME.exec(line));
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

/** The dd-mm-yyyy of a header match as YYYY-MM-DD. */
function isoDate(m: RegExpExecArray | null): string | undefined {
  return m ? `${m[3]}-${m[2]}-${m[1]}` : undefined;
}

/** `code date` of the gemeente if a line pair says its code ended: abolished, or renamed to another code. */
function endsOf(code: string, description: string): string[] {
  const out: string[] = [];
  let renamed: string | undefined;
  for (const raw of description.split(/\r?\n/)) {
    const line = raw.trim();
    const next = renamed ? NEW_NAME.exec(line)?.[1] : undefined;
    if (next && next !== code) out.push(`${code} ${renamed}`);
    renamed = isoDate(RENAME.exec(line));
    const gone = isoDate(ABOLISHED.exec(line));
    if (gone) out.push(`${code} ${gone}`);
  }
  return out;
}

/** Only the members that ceased to exist on the date; a herindeling left with none is no herindeling of whole gemeenten. */
function whole(code: string, her: readonly Herindeling[], ended: ReadonlySet<string>): Herindeling[] {
  const out: Herindeling[] = [];
  for (const h of her) {
    const codes = h.codes.filter((c) => c === code || ended.has(`${c} ${h.datum}`));
    if (codes.some((c) => c !== code)) out.push({ datum: h.datum, codes });
  }
  return out;
}

/** Every gemeente's herindelingen by code, from all descriptions together. */
function byCodeOf(rows: readonly { Identifier?: string; Description?: string | null }[]): Record<string, Herindeling[]> {
  const list = rows.map((x) => ({ code: String(x.Identifier ?? "").trim(), text: x.Description ?? "" }));
  const ended = new Set(list.flatMap((x) => endsOf(x.code, x.text)));
  const byCode: Record<string, Herindeling[]> = {};
  for (const x of list) {
    const her = whole(x.code, herindelingen(x.code, x.text), ended);
    if (x.code && her.length) byCode[x.code] = her;
  }
  return byCode;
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
  const load = Effect.map(cbsJson<{ value?: { Identifier?: string; Description?: string | null }[] }>(url), (r): Herindelingen => ({ stamp: table.stamp, byCode: byCodeOf(r.value ?? []) }));
  return yield* cachedMeta<Herindelingen, CbsError, Upstream>(`herindelingen4:${T_BEV}`, (v) => v.stamp === table.stamp, load);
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
