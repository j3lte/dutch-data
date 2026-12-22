/** tk_speaking_stats: words spoken per fractie or lid over the debates on a subject, from their stenograms. */
import { Effect, Schema } from "effect";
import { inputError, SourceUnavailable, UpstreamError } from "../../../core/errors.ts";
import { oneOfDefault, optStr } from "../../../core/schema.ts";
import { defineTool, type ToolDef } from "../../../core/tool.ts";
import { addDays, day, today } from "../../../lib/dates.ts";
import { share } from "../../../lib/numbers.ts";
import { and } from "../../../lib/odata.ts";
import { dayVerslagen, vergaderingSoort, verslagWords } from "../documents.ts";
import { joinNotes, periodNote } from "../fractie-history.ts";
import type { Activiteit } from "../model.ts";
import { dateRange, list, lower, ND, trim, type Tk, type TkFn } from "../odata.ts";
import { dateField, ONDERWERP } from "../schemas.ts";
import type { SpeakerWords } from "../xml.ts";

/**
 * Debates read per call: one stenogram each (plenary day 1.6 MB ~1 s, commissie 0.3 MB ~0.3 s, live 2026-12-18),
 * downloaded 6 at a time; debates of one vergadering share its download. Well inside the 180 s deadline.
 */
export const MAX_SPEAKING_DEBATES = 60;
const CONCURRENCY = 6;

/** Activiteit kinds that are debates with a stenogram (plenary ones: every "Plenair debat (…)"). */
const DEBATE_KINDS = "(startswith(Soort,'Plenair debat') or Soort eq 'Commissiedebat' or Soort eq 'Wetgevingsoverleg' or Soort eq 'Notaoverleg')";
const KABINET = /minister|staatssecretaris/i;

export interface DebateWords {
  nummer: string;
  sprekers: readonly SpeakerWords[];
}

type Per = "fractie" | "lid";

interface Group {
  key: string;
  lid: string;
  fractie: string;
  debatten: number;
  woorden: number;
  last: string;
}

/** Fractie of a speaker: the verslag's fractie, "kabinet" for ministers and staatssecretarissen, else "overig". */
function groupOf(s: SpeakerWords): string {
  if (s.fractie) return s.fractie;
  return s.functie && KABINET.test(s.functie) ? "kabinet" : "overig";
}

/**
 * One member across debates: the speaker's VLOS objectid (stable across verslagen), so a fractie switch stays one
 * row and namesakes stay apart; kabinet and overig roles are kept apart from the member. Without an objectid: name
 * and fractie.
 */
function lidKey(s: SpeakerWords, fractie: string): string {
  const role = s.fractie ? "lid" : fractie;
  return s.persoon ? `${s.persoon}\u0000${role}` : `${s.naam}\u0000${fractie}`;
}

/** Rows per fractie or lid, most words first, with the number of debates each spoke in and the share of all words. */
export function speakingRows(debates: readonly DebateWords[], per: Per): { woorden: number; rijen: Record<string, unknown>[] } {
  const by = new Map<string, Group>();
  let total = 0;
  for (const d of debates)
    for (const s of d.sprekers) {
      const fractie = groupOf(s);
      const key = per === "lid" ? lidKey(s, fractie) : fractie;
      let g = by.get(key);
      if (!g) {
        g = { key, lid: s.naam, fractie, debatten: 0, woorden: 0, last: "" };
        by.set(key, g);
      }
      // debates come in date order: a member who switched fractie is shown with the latest one
      g.fractie = fractie;
      if (g.last !== d.nummer) {
        g.debatten++;
        g.last = d.nummer;
      }
      g.woorden += s.woorden;
      total += s.woorden;
    }
  const groups = [...by.values()].sort((a, b) => b.woorden - a.woorden || a.key.localeCompare(b.key));
  return {
    woorden: total,
    rijen: groups.map((g) => {
      const tail = { debatten: g.debatten, woorden: g.woorden, aandeelPct: share(g.woorden, total) };
      return per === "lid" ? { lid: g.lid, fractie: g.fractie, ...tail } : { fractie: g.fractie, ...tail };
    }),
  };
}

/**
 * A debate's speakers from the first verslag of its day that contains it: only the best version per vergadering
 * (older ones won't have it either), plenary vergaderingen for a plenary debate, commissie ones otherwise.
 */
interface Found {
  words: SpeakerWords[];
  /** Read from a Voor- or Tussenpublicatie: uncorrected, and a Tussenpublicatie can still lack the debate's end. */
  voorlopig: boolean;
}

const debateSpeakers = Effect.fn("tk.debateSpeakers")(function* (a: Activiteit): TkFn<Found | null> {
  const nr = a.Nummer ?? "";
  const cands = yield* dayVerslagen(trim(a.Onderwerp), day(a.Datum) ?? today(), vergaderingSoort(a.Soort));
  const done = new Set<string>();
  for (const c of cands) {
    const vg = c.vergadering.Id ?? "";
    if (done.has(vg)) continue;
    done.add(vg);
    const words = yield* verslagWords(c);
    if (Object.hasOwn(words, nr)) return { words: words[nr] ?? [], voorlopig: c.Soort !== "Eindpublicatie" };
  }
  return null;
});

type Outcome = { nr: string; found: Found | null } | { nr: string; err: UpstreamError | SourceUnavailable };

/** One debate; a failed download is kept as its error so the other debates still count. */
function debateOutcome(a: Activiteit): Tk<Outcome> {
  const nr = a.Nummer ?? "?";
  return debateSpeakers(a).pipe(
    Effect.map((found): Outcome => ({ nr, found })),
    Effect.catchIf(
      (e) => e instanceof UpstreamError || e instanceof SourceUnavailable,
      (err) => Effect.succeed<Outcome>({ nr, err }),
    ),
  );
}

const debatesFor = Effect.fn("tk.speakingDebates")(function* (onderwerp: string | undefined, s: string, u: string): TkFn<Activiteit[]> {
  const { rows, count: n } = yield* list<Activiteit>(
    "Activiteit",
    {
      $filter: and(
        ND,
        DEBATE_KINDS,
        "Besloten eq false",
        "Status ne 'Geannuleerd' and Status ne 'Verplaatst'",
        onderwerp && `contains(tolower(Onderwerp),${lower(onderwerp)})`,
        ...dateRange("Datum", s, u),
      ),
      $count: "true",
      $orderby: "Datum,Nummer",
      $select: "Nummer,Soort,Onderwerp,Datum",
    },
    MAX_SPEAKING_DEBATES,
  );
  const total = n ?? rows.length;
  if (total > MAX_SPEAKING_DEBATES)
    return yield* inputError(
      `${total} debates from ${s} to ${u}: more than this tool reads at once (max ${MAX_SPEAKING_DEBATES}, one stenogram each)`,
      "Narrow the period (since/until) or give a more specific onderwerp; split a long period into several calls.",
    );
  return rows;
});

/** Splits the outcomes; fails with the first error when no debate could be read at all. */
interface Settled {
  used: DebateWords[];
  zonder: string[];
  voorlopig: string[];
  fout: string[];
}

function settle(outcomes: readonly Outcome[]): Effect.Effect<Settled, UpstreamError | SourceUnavailable> {
  const used: DebateWords[] = [];
  const zonder: string[] = [];
  const voorlopig: string[] = [];
  const fout: string[] = [];
  let first: UpstreamError | SourceUnavailable | undefined;
  for (const o of outcomes) {
    if ("err" in o) {
      first ??= o.err;
      fout.push(`${o.nr}: ${o.err.message}`);
    } else if (o.found) {
      used.push({ nummer: o.nr, sprekers: o.found.words });
      if (o.found.voorlopig) voorlopig.push(o.nr);
    } else zonder.push(o.nr);
  }
  if (first && !used.length) return Effect.fail(first);
  return Effect.succeed({ used, zonder, voorlopig, fout });
}

const BASE_NOTE =
  "voorzitter en motieteksten niet meegeteld; kabinet = ministers en staatssecretarissen; interrupties tellen voor de interrumpant";

/** Caveats: what is never counted, plus shares over partial data (failed downloads, provisional verslagen). */
function notes(r: Settled): string {
  const out = [BASE_NOTE];
  if (r.fout.length) out.push(`${r.fout.length} ${r.fout.length === 1 ? "debat" : "debatten"} niet gelezen (fout): aandelen gelden voor de gelezen debatten`);
  if (r.voorlopig.length) out.push("voorlopig: uit een Voor- of Tussenpublicatie, ongecorrigeerd en mogelijk onvolledig");
  return out.join("; ");
}

const speaking = defineTool({
  name: "tk_speaking_stats",
  title: "Words spoken per fractie or lid",
  description:
    `Words spoken per fractie or lid in the debates (plenair + commissie) on an onderwerp, from their stenograms: debatten, woorden, aandeelPct. Max ${MAX_SPEAKING_DEBATES} debates.`,
  parameters: Schema.Struct({
    onderwerp: optStr(ONDERWERP, { min: 1 }),
    since: dateField("YYYY-MM-DD; default until - 90 days, without onderwerp - 14"),
    until: dateField("YYYY-MM-DD, inclusive; default today"),
    per: oneOfDefault("Group per fractie or member", ["fractie", "lid"], "fractie"),
  }),
  readOnly: true,
  deadlineSeconds: 180,
  handler: Effect.fn("tk.tk_speaking_stats")(function* (o) {
    const u = o.until ?? today();
    // ~13 debates a week: without onderwerp 90 days would always exceed the cap
    const s = o.since ?? addDays(u, o.onderwerp ? -90 : -14);
    if (s > u) return yield* inputError(`since ${s} is after until ${u}`, "Give since on or before until.");
    const debates = yield* debatesFor(o.onderwerp, s, u);
    const outcomes = yield* Effect.forEach(debates, debateOutcome, { concurrency: CONCURRENCY });
    const settled = yield* settle(outcomes);
    const { used, zonder, voorlopig, fout } = settled;
    const { woorden, rijen } = speakingRows(used, o.per);
    const fractie = yield* periodNote([], rijen.map((r) => String(r.fractie)), { since: s, until: u });
    return {
      onderwerp: o.onderwerp ?? null,
      since: s,
      until: u,
      debatten: debates.length,
      gebruikt: used.length,
      zonderVerslag: zonder,
      voorlopig,
      ...(fout.length ? { fout } : {}),
      woorden,
      rijen,
      let_op: joinNotes(notes(settled), fractie),
    };
  }),
});

export const speakingTools: ToolDef[] = [speaking];
