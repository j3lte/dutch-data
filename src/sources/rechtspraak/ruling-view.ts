/**
 * rechtspraak_ruling output: one ruling as metadata plus its text, a marked part of it or matching fragments, and
 * the bound that keeps many rulings together under the output cap.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { CacheStore } from "../../core/cache/store.ts";
import type { ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { fittingRows, jsonSize } from "../../lib/output.ts";
import type { RechtspraakError } from "./client.ts";
import { findDoc, normEcli, snippets, type Deel, type Doc } from "./document.ts";

const ECLI_SEP = /[\s,]+/;

/** ECLIs from the input list, also comma/space separated within one value (CLI); normalised, duplicates dropped. */
export function eclis(values: readonly string[]): string[] {
  const out = new Set<string>();
  for (const v of values) for (const part of v.split(ECLI_SEP)) if (part) out.add(normEcli(part));
  return [...out];
}

export interface RulingOptions {
  metaOnly: boolean;
  chars: number;
  part?: Deel | undefined;
  re?: RegExp | undefined;
  /** The `let` of a ruling without fragments (a `match` that looks like a regex). */
  noHits?: string | undefined;
}

type View = Record<string, unknown>;

/** `tekst` as fragments (with `re`), cut to `chars` (with a note), or whole. */
function withText(r: View, tekst: string, o: RulingOptions): View {
  r.tekens = tekst.length;
  if (o.re) {
    const frags = snippets(tekst, o.re);
    r.fragmenten = frags;
    if (!frags.length && o.noHits) r.let = o.noHits;
  } else if (o.chars && tekst.length > o.chars) {
    r.tekst = `${tekst.slice(0, o.chars)} …`;
    r.ingekort = `eerste ${o.chars} van ${tekst.length} tekens — chars: 0 voor alles, match: <woorden|zinnen> voor fragmenten, part voor één deel`;
  } else r.tekst = tekst;
  return r;
}

/** Only the section with role `part`; a document without it says which parts it does have. */
function withPart(r: View, part: Deel, delen: Doc["delen"], o: RulingOptions): View {
  r.deel = part;
  const tekst = delen?.[part];
  if (tekst) return withText(r, tekst, o);
  r.tekst = null;
  r.let = `geen <section role="${part}"> in dit document (${delen ? `wel: ${Object.keys(delen).join(", ")}` : "geen gemarkeerde delen"}); gebruik match: <woorden|zinnen> of de volledige tekst`;
  return r;
}

/** One ruling's view from its document; an unknown ECLI is {ecli, fout}, not an error. */
function viewOf(ecli: string, d: Doc | undefined, o: RulingOptions): View {
  if (!d) return { ecli, fout: "niet gevonden" };
  const { tekst, delen, ...rest } = d;
  const r: View = { ...rest };
  if (delen) r.delen = Object.keys(delen); // which section roles exist: pass one as `part`
  if (o.metaOnly) return r;
  if (o.part && tekst) return withPart(r, o.part, delen, o);
  if (tekst) return withText(r, tekst, o);
  r.tekst = null;
  return r;
}

/** One ruling as rechtspraak_ruling shows it; an unknown ECLI is {ecli, fout}, not an error. */
export function rulingView(ecli: string, o: RulingOptions): Effect.Effect<View, RechtspraakError | ToolInputError, Upstream | Cache | CacheStore> {
  return Effect.map(findDoc(ecli, o.metaOnly), (d) => viewOf(ecli, d, o));
}

const CUT_HINT = "vraag minder ECLI's per aanroep, of gebruik part, match of chars";

interface Budget {
  /** Bytes left for this view. */
  room: number;
  /** The view's size before cutting. */
  size: number;
  /** The cap for all views together (for the note). */
  maxBytes: number;
}

/** Bytes of the member `"key":value` in a view's JSON. */
function memberSize(key: string, value: unknown): number {
  return jsonSize(key) + 1 + jsonSize(value);
}

/**
 * Set `v[key]` and return the view's JSON size after it, from its size before: no second pass over the view, which
 * holds a ruling's whole text. A member that is new costs its comma too; one that is replaced costs the difference.
 */
function setMember(v: View, key: string, value: unknown, size: number): number {
  const old = v[key];
  v[key] = value;
  return old === undefined ? size + 1 + memberSize(key, value) : size - memberSize(key, old) + memberSize(key, value);
}

/** Cut a view's text to what is left of the budget, or drop it. Returns the view's size afterwards. */
function cutText(v: View, tekst: string, b: Budget): number {
  const keep = Math.max(0, b.room - (b.size - jsonSize(tekst)) - 200);
  const size = setMember(v, "tekst", keep > 0 ? `${tekst.slice(0, keep)} …` : null, b.size);
  return setMember(
    v,
    "ingekort",
    keep > 0
      ? `uitvoer max ~${b.maxBytes / 1000} KB: eerste ${keep} van ${tekst.length} tekens — ${CUT_HINT}`
      : `tekst weggelaten (uitvoer max ~${b.maxBytes / 1000} KB) — ${CUT_HINT}`,
    size,
  );
}

/** Keep the fragments that fit what is left of the budget; a note when some are dropped. Returns the view's size afterwards. */
function cutFragments(v: View, frags: unknown[], b: Budget): number {
  const others = b.size - jsonSize(frags);
  const keep = b.room > others ? fittingRows(frags, b.room - others - 200) : 0;
  if (keep >= frags.length) return b.size;
  const size = setMember(v, "fragmenten", frags.slice(0, keep), b.size);
  return setMember(v, "ingekort", `uitvoer max ~${b.maxBytes / 1000} KB: ${keep} van ${frags.length} fragmenten — ${CUT_HINT}`, size);
}

/**
 * Keep the combined rulings under `maxBytes` (`chars: 0` × 50 rulings can be megabytes). Rulings are taken in
 * order; once the budget is spent, the text (or fragments) of the next ones is cut, the metadata stays. Each view is
 * measured once (`sizeOf`, JSON bytes); its size after a cut follows from the parts that changed.
 */
export function boundRulings(views: View[], maxBytes: number, sizeOf: (v: View) => number = jsonSize): void {
  let room = maxBytes;
  for (const v of views) {
    const size = sizeOf(v);
    if (size <= room) {
      room -= size;
      continue;
    }
    const b: Budget = { room, size, maxBytes };
    let after = size;
    if (typeof v.tekst === "string") after = cutText(v, v.tekst, b);
    else if (Array.isArray(v.fragmenten)) after = cutFragments(v, v.fragmenten as unknown[], b);
    room = Math.max(0, room - after);
  }
}
