/** Debate video on Debat Direct: watch links and clipped HLS URLs (experimental upstream API, see debatdirect.ts). */
import { z } from "zod";
import { ToolInputError } from "../../../errors.ts";
import { day, today } from "../../../lib/dates.ts";
import { and, lit } from "../../../lib/odata.ts";
import { norm } from "../../../lib/text.ts";
import { defineTool, type ToolDef } from "../../types.ts";
import { clipUrl, ddAgenda, ddDebate, ddMs, ddPeople, type DdDebate, type DdPerson, LICENTIE, pageUrl } from "../legacy/debatdirect.ts";
import type { Activiteit } from "../model.ts";
import { isGuid, list, ND, trim, TTL } from "../legacy/odata.ts";
import { dayField, top } from "../legacy/schemas.ts";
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

const ACTIVITEIT_NR = /^\d{4}A\d+$/i;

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
    throw new ToolInputError(`activiteit ${nummer} is ${status}: there is no video`, "A moved meeting is on tk_agenda under its new date, often as a new activiteit.");
  const datum = day(a.Datum);
  if (!datum) throw new ToolInputError(`activiteit ${nummer} has no date yet: there is no video`, "Check its planning with tk_agenda.");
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
export async function tkActivity(nr: string): Promise<TkActivity> {
  const nummer = nr.trim().toUpperCase();
  const { rows } = await list<Activiteit>(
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
  if (!a) throw new ToolInputError(`activiteit ${nummer} not found`, "Find activiteit numbers with tk_debate or tk_agenda.");
  return toActivity(a, nummer);
}

function withDetails(ds: readonly DdDebate[], date: string): Promise<DdDebate[]> {
  return Promise.all(ds.map((d) => ddDebate(d.id, date)));
}

function noVideo(a: TkActivity): ToolInputError {
  const hint = `List that day's filmed debates with tk_video date "${a.datum}".`;
  if (a.besloten) return new ToolInputError(`activiteit ${a.nummer} is besloten (closed): not filmed`, hint);
  return new ToolInputError(
    `no Debat Direct video found for ${a.nummer} on ${a.datum}`,
    `${hint} It may be besloten, not filmed, or not on Debat Direct's agenda yet.`,
  );
}

/**
 * Dossiers are only in a debate's detail: in a known room fetch it for the debates a dossier can decide. Procedural
 * items match on kind and time from the list, and are never a debate's segment, so they need none.
 */
function withDossiers(a: TkActivity, cands: readonly DdDebate[]): Promise<DdDebate[]> {
  if (proceduralKind(a.soort)) return Promise.resolve([...cands]);
  return Promise.all(cands.map((d) => (ddKind(d) ? d : ddDebate(d.id, a.datum))));
}

/**
 * The Debat Direct segment(s) of an activiteit. Without a known room the day's list is matched on title only. The
 * matched segments are fetched for their video URLs (already-fetched details come from the cache).
 */
export async function findSegments(a: TkActivity): Promise<VideoMatch> {
  const room = roomOf(a);
  const cands = inRoom(room, await ddAgenda(a.datum));
  const m = matchSegments(a, room ? await withDossiers(a, cands) : cands);
  if (!m) throw noVideo(a);
  return { ...m, segments: await withDetails(m.segments, a.datum) };
}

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
async function fragments(segs: readonly DdDebate[], speaker: string, n: number): Promise<Record<string, unknown>> {
  const first = segs[0];
  if (!first) return { totaalFragmenten: 0, fragmenten: [] };
  const people = await ddPeople(first.debateDate);
  const needle = speaker.trim().toLowerCase();
  const rows: Record<string, unknown>[] = [];
  for (const seg of segs)
    for (const t of speakerTurns(seg)) {
      const p = people.get(t.personId);
      if (p && turnMatches(p, needle)) rows.push(fragmentRow(seg, t, p));
    }
  return { totaalFragmenten: rows.length, fragmenten: rows.slice(0, n) };
}

async function resolve(activity: string): Promise<{ activiteit: string | null; onderwerp: string | null; match: VideoMatch }> {
  const q = activity.trim();
  if (isGuid(q)) {
    const d = await ddDebate(q);
    return { activiteit: null, onderwerp: d.name, match: { segments: [d], zeker: true, reden: "id" } };
  }
  if (!ACTIVITEIT_NR.test(q))
    throw new ToolInputError(
      `"${activity}" is not an activiteit number or Debat Direct debate id`,
      'Use 2026A00692 (from tk_debate or tk_agenda), or list a day with tk_video date "YYYY-MM-DD".',
    );
  const a = await tkActivity(q);
  return { activiteit: a.nummer, onderwerp: a.onderwerp, match: await findSegments(a) };
}

/** speaker without activity, or query with one, would be ignored without a word: say so instead. */
function checkInputs(activity: string | undefined, speaker: string | undefined, query: string | undefined): void {
  if (speaker && !activity)
    throw new ToolInputError("speaker needs an activity", 'Give the debate: tk_video activity "2026A00692" speaker "keijzer" (list a day first to find it).');
  if (query && activity) throw new ToolInputError("query filters the day listing; it does nothing with an activity", "Drop query, or drop activity to list a day.");
}

async function listDay(date: string, query: string | undefined, n: number): Promise<Record<string, unknown>> {
  const needle = query ? norm(query) : undefined;
  const all = (await ddAgenda(date)).filter((d) => !needle || norm(d.name).includes(needle));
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
  inputSchema: z.object({
    activity: z.string().min(1).optional().describe("Activiteit number (2026A00692) or Debat Direct debate id; omit to list a day"),
    date: dayField().optional().describe("Listing: YYYY-MM-DD; default today"),
    query: z.string().min(1).optional().describe("Listing: word in the debate name"),
    speaker: z.string().min(1).optional().describe('Clips of one speaker\'s turns: name part or fractie, e.g. "SGP"'),
    top: top(50),
  }),
  readOnly: true,
  positional: ["activity"],
  async handler({ activity, date, query, speaker, top: n }) {
    checkInputs(activity, speaker, query);
    if (!activity) return listDay(date ?? today(), query, n);
    const { activiteit, onderwerp, match } = await resolve(activity);
    const out: Record<string, unknown> = { activiteit, onderwerp, zeker: match.zeker, reden: match.reden, segmenten: match.segments.map(segmentRow) };
    if (speaker) Object.assign(out, await fragments(match.segments, speaker, n));
    out.licentie = LICENTIE;
    return out;
  },
});

export const videoTools: ToolDef[] = [video];
