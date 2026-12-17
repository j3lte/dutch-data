/**
 * Debat Direct links for stenogram speeches (tk_transcript video: true). VLOS markeertijdbegin/-eind are Amsterdam
 * wall clock and match Debat Direct's own speaker events to the second (checked on the Natuur debate, 2026-12-09), so
 * a speech's clip is the room stream cut to exactly [begin, eind]. A speech belongs to the Debat Direct debate in the
 * verslag's room whose time range contains its begin; no title matching is needed.
 */
import { Clock, Effect } from "effect";
import { amsterdamStamp } from "../../lib/dates.ts";
import { clipUrl, ddAgenda, ddDebate, ddMs, type DdDebate, pageUrl } from "./debatdirect.ts";
import { inRoom, roomKey } from "./video-match.ts";
import type { Tk } from "./odata.ts";
import type { Speech } from "./xml.ts";

export interface SpeechVideo {
  van: string | null;
  tot: string | null;
  pagina: string | null;
  hls: string | null;
}

export interface TranscriptVideo {
  /** One entry per speech, in the same order. */
  links: SpeechVideo[];
  /** The Debat Direct debates the speeches fall in, with the whole segment as HLS. */
  debatten: { id: string; naam: string; pagina: string; hls: string | null }[];
}

interface Window {
  d: DdDebate;
  start: number;
  end: number;
}

const NONE: SpeechVideo = { van: null, tot: null, pagina: null, hls: null };
const OFFSET = /[+-]\d{4}$/;

/** A stenogram time with its Amsterdam offset; null when it is not a time, so no URL goes out without an offset. */
function stamp(local: string | null): string | null {
  if (!local) return null;
  const s = amsterdamStamp(local);
  return OFFSET.test(s) && !Number.isNaN(ddMs(s)) ? s : null;
}

/** The room's debates as time windows; a debate still running ends now. */
function windows(agenda: readonly DdDebate[], now: number): Window[] {
  const out: Window[] = [];
  for (const d of agenda) {
    const start = ddMs(d.startedAt ?? "");
    if (Number.isNaN(start)) continue;
    out.push({ d, start, end: d.endedAt ? ddMs(d.endedAt) : now });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** The debate containing a speech's begin; a room has a few dozen debates a day at most, so a scan is fine. */
function containing(ws: readonly Window[], s: Speech): DdDebate | undefined {
  const from = stamp(s.begin);
  if (!from) return undefined;
  const t = ddMs(from);
  for (const w of ws) if (w.start <= t && t < w.end) return w.d;
  return undefined;
}

function link(s: Speech, d: DdDebate | undefined): SpeechVideo {
  const from = stamp(s.begin);
  if (!d || !from) return NONE;
  const to = stamp(s.eind);
  return { van: from.slice(11, 19), tot: to?.slice(11, 19) ?? null, pagina: pageUrl(d, from), hls: clipUrl(d, from, to) };
}

/** Watch and clip links for `speeches` of a verslag held in `zaal` on `datum`. */
export function speechVideo(v: { zaal: string | null; datum: string | null }, speeches: readonly Speech[]): Tk<TranscriptVideo> {
  return Effect.gen(function* () {
    if (!v.zaal || !v.datum) return { links: speeches.map(() => NONE), debatten: [] };
    const datum = v.datum;
    const agenda = yield* ddAgenda(datum);
    const ws = windows(inRoom(roomKey(v.zaal), agenda), yield* Clock.currentTimeMillis);
    const hits = speeches.map((s) => containing(ws, s));
    const ids = new Set<string>();
    for (const d of hits) if (d) ids.add(d.id);
    // only the debates the speeches fall in carry video URLs worth fetching
    const details = new Map<string, DdDebate>();
    for (const d of yield* Effect.forEach([...ids], (id) => ddDebate(id, datum), { concurrency: 4 })) details.set(d.id, d);
    return {
      links: speeches.map((s, i) => link(s, details.get(hits[i]?.id ?? ""))),
      debatten: [...details.values()].map((d) => ({
        id: d.id,
        naam: d.name,
        pagina: pageUrl(d),
        hls: d.startedAt ? clipUrl(d, d.startedAt, d.endedAt) : null,
      })),
    };
  });
}
