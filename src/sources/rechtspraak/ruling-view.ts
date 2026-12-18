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

/** Cut a view's text to what is left of the budget, or drop it. */
function cutText(v: View, tekst: string, b: Budget): void {
  const keep = Math.max(0, b.room - (b.size - jsonSize(tekst)) - 200);
  v.tekst = keep > 0 ? `${tekst.slice(0, keep)} …` : null;
  v.ingekort =
    keep > 0
      ? `uitvoer max ~${b.maxBytes / 1000} KB: eerste ${keep} van ${tekst.length} tekens — ${CUT_HINT}`
      : `tekst weggelaten (uitvoer max ~${b.maxBytes / 1000} KB) — ${CUT_HINT}`;
}

/** Keep the fragments that fit what is left of the budget; a note when some are dropped. */
function cutFragments(v: View, frags: unknown[], b: Budget): void {
  const others = b.size - jsonSize(frags);
  const keep = b.room > others ? fittingRows(frags, b.room - others - 200) : 0;
  if (keep >= frags.length) return;
  v.fragmenten = frags.slice(0, keep);
  v.ingekort = `uitvoer max ~${b.maxBytes / 1000} KB: ${keep} van ${frags.length} fragmenten — ${CUT_HINT}`;
}

/**
 * Keep the combined rulings under `maxBytes` (`chars: 0` × 50 rulings can be megabytes). Rulings are taken in
 * order; once the budget is spent, the text (or fragments) of the next ones is cut, the metadata stays.
 */
export function boundRulings(views: View[], maxBytes: number): void {
  let room = maxBytes;
  for (const v of views) {
    const size = jsonSize(v);
    if (size <= room) {
      room -= size;
      continue;
    }
    if (typeof v.tekst === "string") cutText(v, v.tekst, { room, size, maxBytes });
    else if (Array.isArray(v.fragmenten)) cutFragments(v, v.fragmenten as unknown[], { room, size, maxBytes });
    room = Math.max(0, room - jsonSize(v));
  }
}
