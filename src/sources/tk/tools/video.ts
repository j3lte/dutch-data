/** Debate video on Debat Direct: watch links and clipped HLS URLs (experimental upstream API, see debatdirect.ts). */
import { ACTIVITEIT_NR } from "../numbers.ts";
import { Effect, Schema } from "effect";
import { fromPure, inputError, type ToolInputError } from "../../../core/errors.ts";
import { optStr } from "../../../core/schema.ts";
import { defineTool, type ToolDef } from "../../../core/tool.ts";
import { day, today } from "../../../lib/dates.ts";
import { and, lit } from "../../../lib/odata.ts";
import { norm } from "../../../lib/text.ts";
import { clipUrl, ddAgenda, ddDebate, ddMs, ddPeople, type DdDebate, type DdPerson, LICENTIE, pageUrl } from "../debatdirect.ts";
import type { Activiteit } from "../model.ts";
import { isGuid, list, ND, trim, TTL, type Tk, type TkFn } from "../odata.ts";
import { DAY_FIELD, top } from "../schemas.ts";
import {
  ddKind,
  inRoom,
  matchSegments,
  proceduralKind,
  roomOf,
  speakerTurns,
  type TkActivity,
  type Turn,
  turnMatches,
  type VideoMatch,
} from "../video-match.ts";


// ---------- the Kamer side ----------

function dossierNumbers(a: Activiteit): string[] {
  const out = new Set<string>();
  for (const z of a.Zaak ?? []) for (const k of z.Kamerstukdossier ?? []) if (k.Nummer != null) out.add(String(k.Nummer));
  return [...out];
}

/** Statuses that mean the meeting did not and will not take place on its date. */
const NO_MEETING = new Set(["geannuleerd", "verplaatst"]);

/** Cancelled, moved or undated activiteiten have no video: say so instead of matching some other debate. */
function filmable(a: Activiteit, nummer: string): string {
  const status = a.Status?.toLowerCase();
  if (status && NO_MEETING.has(status))
    throw inputError(`activiteit ${nummer} is ${status}: there is no video`, "A moved meeting is on tk_agenda under its new date, often as a new activiteit.");
  const datum = day(a.Datum);
  if (!datum) throw inputError(`activiteit ${nummer} has no date yet: there is no video`, "Check its planning with tk_agenda.");
  return datum;
}

function toActivity(a: Activiteit, nummer: string): TkActivity {
  return {
    nummer,
    onderwerp: trim(a.Onderwerp) ?? "",
    soort: a.Soort ?? "",
    datum: filmable(a, nummer),
    van: a.Aanvangstijd ?? null,
    zaal: a.Reservering?.[0]?.Zaal?.[0]?.Naam ?? null,
    besloten: a.Besloten === true,
    dossiers: dossierNumbers(a),
  };
}

/** An activiteit by number with what the match needs: day, planned start, room, besloten, dossiers (1 call, cached). */
export const tkActivity = Effect.fn("tk.tkActivity")(function* (nr: string): TkFn<TkActivity> {
  const nummer = nr.trim().toUpperCase();
  const { rows } = yield* list<Activiteit>(
    "Activiteit",
    {
      $filter: and(ND, `Nummer eq ${lit(nummer)}`),
      $select: "Nummer,Soort,Onderwerp,Datum,Aanvangstijd,Status,Besloten",
      $expand:
        `Reservering($filter=${ND};$select=Id;$expand=Zaal($select=Naam)),` +
        `Zaak($filter=${ND};$select=Id;$expand=Kamerstukdossier($filter=${ND};$select=Nummer))`,
    },
    1,
    TTL.activiteit,
  );
  const a = rows[0];
  if (!a) return yield* inputError(`activiteit ${nummer} not found`, "Find activiteit numbers with tk_debate or tk_agenda.");
  return yield* fromPure(() => toActivity(a, nummer));
});

function withDetails(ds: readonly DdDebate[], date: string): Tk<DdDebate[]> {
  return Effect.forEach(ds, (d) => ddDebate(d.id, date), { concurrency: 4 });
}

function noVideo(a: TkActivity): ToolInputError {
  const hint = `List that day's filmed debates with tk_video date "${a.datum}".`;
  if (a.besloten) return inputError(`activiteit ${a.nummer} is besloten (closed): not filmed`, hint);
  return inputError(
    `no Debat Direct video found for ${a.nummer} on ${a.datum}`,
    `${hint} It may be besloten, not filmed, or not on Debat Direct's agenda yet.`,
  );
}

/**
 * Dossiers are only in a debate's detail: in a known room fetch it for the debates a dossier can decide. Procedural
 * items match on kind and time from the list, and are never a debate's segment, so they need none. An activiteit
 * without dossiers has nothing to compare them with (the kind comes from the list), so it needs none either.
 */
function withDossiers(a: TkActivity, cands: readonly DdDebate[]): Tk<DdDebate[]> {
  if (proceduralKind(a.soort) || a.dossiers.length === 0) return Effect.succeed([...cands]);
  return Effect.forEach(cands, (d) => (ddKind(d) ? Effect.succeed(d) : ddDebate(d.id, a.datum)), { concurrency: 4 });
}

/**
 * The Debat Direct segment(s) of an activiteit. Without a known room the day's list is matched on title only. The
 * matched segments are fetched for their video URLs (already-fetched details come from the cache).
 */
export const findSegments = Effect.fn("tk.findSegments")(function* (a: TkActivity): TkFn<VideoMatch> {
  const room = roomOf(a);
  const cands = inRoom(room, yield* ddAgenda(a.datum));
  const m = matchSegments(a, room ? yield* withDossiers(a, cands) : cands);
  if (!m) return yield* noVideo(a);
  return { ...m, segments: yield* withDetails(m.segments, a.datum) };
});

// ---------- output ----------

function hhmmss(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return [h, m, seconds % 60].map((x) => String(x).padStart(2, "0")).join(":");
}

function duration(d: DdDebate): string | null {
  if (!d.startedAt || !d.endedAt) return null;
  const s = Math.round((ddMs(d.endedAt) - ddMs(d.startedAt)) / 1000);
  return s >= 0 ? hhmmss(s) : null;
}

function segmentRow(d: DdDebate): Record<string, unknown> {
  return {
    id: d.id,
    naam: d.name,
    zaal: d.locationName,
    van: d.startedAt ?? null,
    tot: d.endedAt ?? null,
    duur: duration(d),
    pagina: pageUrl(d),
    hls: d.startedAt ? clipUrl(d, d.startedAt, d.endedAt) : null,
  };
}

function fragmentRow(seg: DdDebate, t: Turn, p: DdPerson): Record<string, unknown> {
  return { spreker: p.naam, fractie: p.fractie, rol: t.rol, van: t.van, tot: t.tot, pagina: pageUrl(seg, t.van), hls: clipUrl(seg, t.van, t.tot) };
}

/** Turns of the people matching `speaker` over all segments, in order; the first `n` as clips. */
function fragments(segs: readonly DdDebate[], speaker: string, n: number): Tk<Record<string, unknown>> {
  const first = segs[0];
  if (!first) return Effect.succeed({ totaalFragmenten: 0, fragmenten: [] });
  return Effect.map(ddPeople(first.debateDate), (people) => speakerFragments(segs, people, speaker, n));
}

function speakerFragments(segs: readonly DdDebate[], people: ReadonlyMap<string, DdPerson>, speaker: string, n: number): Record<string, unknown> {
  const needle = speaker.trim().toLowerCase();
  const rows: Record<string, unknown>[] = [];
  for (const seg of segs)
    for (const t of speakerTurns(seg)) {
      const p = people.get(t.personId);
      if (p && turnMatches(p, needle)) rows.push(fragmentRow(seg, t, p));
    }
  return { totaalFragmenten: rows.length, fragmenten: rows.slice(0, n) };
}

const resolve = Effect.fn("tk.resolve")(function* (activity: string): TkFn<{ activiteit: string | null; onderwerp: string | null; match: VideoMatch }> {
  const q = activity.trim();
  if (isGuid(q)) {
    const d = yield* ddDebate(q);
    return { activiteit: null, onderwerp: d.name, match: { segments: [d], zeker: true, reden: "id" } };
  }
  if (!ACTIVITEIT_NR.test(q))
    return yield* inputError(
      `"${activity}" is not an activiteit number or Debat Direct debate id`,
      'Use 2026A00692 (from tk_debate or tk_agenda), or list a day with tk_video date "YYYY-MM-DD".',
    );
  const a = yield* tkActivity(q);
  return { activiteit: a.nummer, onderwerp: a.onderwerp, match: yield* findSegments(a) };
});

/** speaker without activity, or query with one, would be ignored without a word: say so instead. */
function checkInputs(activity: string | undefined, speaker: string | undefined, query: string | undefined): Effect.Effect<void, ToolInputError> {
  if (speaker && !activity)
    return Effect.fail(
      inputError("speaker needs an activity", 'Give the debate: tk_video activity "2026A00692" speaker "keijzer" (list a day first to find it).'),
    );
  if (query && activity)
    return Effect.fail(inputError("query filters the day listing; it does nothing with an activity", "Drop query, or drop activity to list a day."));
  return Effect.void;
}

function listDay(date: string, query: string | undefined, n: number): Tk<Record<string, unknown>> {
  return Effect.map(ddAgenda(date), (agenda) => dayListing(agenda, date, query, n));
}

function dayListing(agenda: readonly DdDebate[], date: string, query: string | undefined, n: number): Record<string, unknown> {
  const needle = query ? norm(query) : undefined;
  const all = agenda.filter((d) => !needle || norm(d.name).includes(needle));
  return {
    datum: date,
    totaal: all.length,
    items: all.slice(0, n).map((d) => ({
      id: d.id,
      naam: d.name,
      soort: d.debateType ?? null,
      zaal: d.locationName,
      van: d.startedAt ?? d.startsAt ?? null,
      tot: d.endedAt ?? d.endsAt ?? null,
      pagina: pageUrl(d),
    })),
  };
}

const video = defineTool({
  name: "tk_video",
  title: "Debate video (Debat Direct)",
  description:
    "Watch and clip links for a debate: Debat Direct page and HLS URL (VLC, yt-dlp, ffmpeg). speaker: clips of one " +
    "person's turns. No activity: a day's debates.",
  parameters: Schema.Struct({
    activity: optStr("Activiteit number (2026A00692) or Debat Direct debate id; omit to list a day", { min: 1 }),
    date: optStr("Listing: YYYY-MM-DD; default today", DAY_FIELD),
    query: optStr("Listing: word in the debate name", { min: 1 }),
    speaker: optStr('Clips of one speaker\'s turns: name part or fractie, e.g. "SGP"', { min: 1 }),
    top: top(50),
  }),
  readOnly: true,
  positional: ["activity"],
  handler: Effect.fn("tk.tk_video")(function* ({ activity, date, query, speaker, top: n }) {
    yield* checkInputs(activity, speaker, query);
    if (!activity) return yield* listDay(date ?? today(), query, n);
    const { activiteit, onderwerp, match } = yield* resolve(activity);
    const out: Record<string, unknown> = { activiteit, onderwerp, zeker: match.zeker, reden: match.reden, segmenten: match.segments.map(segmentRow) };
    if (speaker) Object.assign(out, yield* fragments(match.segments, speaker, n));
    out.licentie = LICENTIE;
    return out;
  }),
});

export const videoTools: ToolDef[] = [video];
