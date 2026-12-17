/** Agenda, debates, stenograms (verslagen) and toezeggingen. */
import { Clock, Effect, Schema } from "effect";
import { inputError, SourceUnavailable, ToolInputError, UpstreamError } from "../../../core/errors.ts";
import { intDefault, optBool, optOneOf, optStr, str } from "../../../core/schema.ts";
import { defineTool, type ToolDef } from "../../../core/tool.ts";
import { LICENTIE } from "../debatdirect.ts";
import { type ParsedVerslag, parsedVerslag, vergaderingById, vergaderingen as findVergaderingen } from "../documents.ts";
import { speechVideo, type TranscriptVideo } from "../transcript-video.ts";
import { actorLabel } from "../analysis.ts";
import type { Activiteit, Actor, Toezegging, Vergadering } from "../model.ts";
import { dateRange, isGuid, list, lower, ND, trim, TTL, type Tk } from "../odata.ts";
import { idIn, personIds } from "../persons.ts";
import { addDays, day, nlDate, today } from "../../../lib/dates.ts";
import { and, lit } from "../../../lib/odata.ts";
import { COMMITTEE, dateField, member, since, top, until } from "../schemas.ts";
import { rankVerslagen, type Speech, type VerslagCandidate } from "../xml.ts";

const ACTIVITEIT_NR = /^\d{4}A\d+$/i;
const WORDS = /\s+/;
const MAX_AGENDA = 1000;
/**
 * The Kamer agenda is fetched on every call (0.2.0 did not cache it). It is stored as a fallback only: when the API
 * fails, a copy at most an hour old stands in, never an old agenda presented as current.
 */
export const AGENDA_STALE_S = 3600;

const agenda = defineTool({
  name: "tk_agenda",
  title: "Kamer agenda",
  description:
    "Kamer activiteiten (debates, stemmingen, commissiedebatten …) in a date range, with nummer (2026A…), tijd, status. " + "Participants: tk_debate.",
  parameters: Schema.Struct({
    since: dateField("First day, YYYY-MM-DD; default today"),
    until: dateField("Last day, YYYY-MM-DD; default since + days - 1"),
    days: intDefault("Days from since when until is absent", 1, { min: 1, max: 366 }),
    committee: optStr(COMMITTEE, { min: 1 }),
    kind: optStr('Part of the Soort, e.g. "stemming", "commissiedebat"', { min: 1 }),
    details: optBool("Add agendapunten"),
    all: optBool("Every activiteit instead of top"),
    top: top(100, MAX_AGENDA),
  }),
  readOnly: true,
  handler(o) {
    return Effect.gen(function* () {
      const van = o.since ?? today();
      const tot = o.until ?? addDays(van, o.days - 1);
      const c = o.committee;
      const { rows, count: n } = yield* list<Activiteit>(
        "Activiteit",
        {
          $filter: and(
            ND,
            `Datum ge ${nlDate(van)}`,
            `Datum lt ${nlDate(addDays(tot, 1))}`,
            c && `(Voortouwafkorting eq ${lit(c)} or contains(tolower(Voortouwnaam),${lower(c)}))`,
            o.kind && `contains(tolower(Soort),${lower(o.kind)})`,
          ),
          $count: "true",
          // Aanvangstijd nulls sort first; Nummer keeps the order stable
          $orderby: "Datum,Aanvangstijd,Nummer",
          $select: "Nummer,Soort,Onderwerp,Datum,Aanvangstijd,Eindtijd,Locatie,Status,Besloten,Voortouwafkorting",
          $expand: o.details ? `Agendapunt($filter=${ND};$orderby=Volgorde;$select=Onderwerp)` : undefined,
        },
        o.all ? MAX_AGENDA : o.top,
        { ttl: 0, staleSeconds: AGENDA_STALE_S },
      );
      return {
        van,
        tot,
        totaal: n ?? rows.length,
        getoond: rows.length,
        items: rows.map((a) => {
          const row = {
            nummer: a.Nummer ?? null,
            datum: day(a.Datum),
            tijd: a.Aanvangstijd ? `${a.Aanvangstijd.slice(11, 16)}–${a.Eindtijd?.slice(11, 16) ?? ""}` : null,
            soort: a.Soort ?? null,
            onderwerp: trim(a.Onderwerp),
            locatie: a.Locatie ?? null,
            status: a.Status ?? null,
            besloten: a.Besloten ?? false,
            voortouw: a.Voortouwafkorting ?? null,
          };
          return o.details ? { ...row, agendapunten: (a.Agendapunt ?? []).map((p) => trim(p.Onderwerp)) } : row;
        }),
      };
    });
  },
});

const debate = defineTool({
  name: "tk_debate",
  title: "One debate: participants, ministers, zaken",
  description: "A debate by number (2026A00692) or onderwerp word: deelnemers, spreektijd, bewindspersonen, zaken; the number " + "tk_transcript needs.",
  parameters: Schema.Struct({
    query: str("Activiteit number (2026A00692) or onderwerp word", { min: 1 }),
    since,
    until,
    top: top(5, 5),
  }),
  readOnly: true,
  positional: ["query"],
  handler({ query, since: s, until: u, top: n }) {
    return Effect.gen(function* () {
      const q = query.trim();
      const byNr = ACTIVITEIT_NR.test(q);
      const { rows, count: c } = yield* list<Activiteit>(
        "Activiteit",
        {
          $filter: and(ND, byNr ? `Nummer eq ${lit(q.toUpperCase())}` : `contains(tolower(Onderwerp),${lower(q)})`, ...(byNr ? [] : dateRange("Datum", s, u))),
          $orderby: "Datum desc",
          $count: "true",
          $select: "Nummer,Soort,Onderwerp,Datum,Status,Voortouwnaam",
          $expand:
            `ActiviteitActor($filter=${ND};$orderby=Volgorde;$select=ActorNaam,ActorFractie,Relatie,Functie,Spreektijd),` +
            `Agendapunt($filter=${ND};$orderby=Volgorde;$select=Onderwerp),Zaak($filter=${ND};$select=Nummer,Soort,Onderwerp)`,
        },
        byNr ? 1 : n,
      );
      if (!rows.length) return yield* inputError(`no activiteit matches "${query}"`, "Try a shorter word, or find the date with tk_agenda.");
      return { totaal: c ?? rows.length, items: rows.map(debateRow) };
    });
  },
});

/** An activiteit's actors per role: deelnemers with fractie and spreektijd, bewindspersonen with functie, afgemeld. */
function debateActors(actors: readonly Actor[]): { deelnemers: string[]; bewindspersonen: string[]; afgemeld: string[] } {
  const out = { deelnemers: [] as string[], bewindspersonen: [] as string[], afgemeld: [] as string[] };
  for (const x of actors) {
    if (x.Relatie === "Deelnemer") out.deelnemers.push(`${actorLabel(x)}${x.Spreektijd ? ` ${x.Spreektijd}` : ""}`);
    else if (x.Relatie === "Bewindspersoon c.a.") out.bewindspersonen.push(`${x.ActorNaam}${x.Functie ? `, ${x.Functie}` : ""}`);
    else if (x.Relatie === "Afgemeld") out.afgemeld.push(x.ActorNaam ?? "?");
  }
  return out;
}

function debateRow(a: Activiteit): Record<string, unknown> {
  return {
    nummer: a.Nummer ?? null,
    soort: a.Soort ?? null,
    onderwerp: trim(a.Onderwerp),
    datum: day(a.Datum),
    status: a.Status ?? null,
    voortouw: a.Voortouwnaam ?? null,
    ...debateActors(a.ActiviteitActor ?? []),
    agendapunten: (a.Agendapunt ?? []).map((p) => trim(p.Onderwerp)),
    zaken: (a.Zaak ?? []).map((z) => `${z.Nummer} ${z.Soort}: ${trim(z.Onderwerp)}`),
  };
}

function speakerKey(x: Speech): string {
  return `${x.spreker}${x.fractie ? ` (${x.fractie})` : x.functie ? `, ${x.functie}` : ""}`;
}

/** A speech as shown without video: begin/eind only feed the video links. */
function plainSpeech(s: Speech): Omit<Speech, "begin" | "eind"> {
  return { spreker: s.spreker, fractie: s.fractie, functie: s.functie, voorzitter: s.voorzitter, tijd: s.tijd, tekst: s.tekst };
}

/** Speeches within a character budget: the speech that crosses it is cut. */
function budget(speeches: readonly Speech[], max: number): { shown: Speech[]; tekens: number; afgekapt: boolean } {
  const shown: Speech[] = [];
  let used = 0;
  let tekens = 0;
  for (const s of speeches) tekens += s.tekst.length;
  for (const s of speeches) {
    if (used >= max) break;
    const room = max - used;
    if (s.tekst.length > room) {
      shown.push({ ...s, tekst: `${s.tekst.slice(0, room)} […]` });
      used = max;
      break;
    }
    shown.push(s);
    used += s.tekst.length;
  }
  return { shown, tekens, afgekapt: used < tekens };
}

const transcript = defineTool({
  name: "tk_transcript",
  title: "Stenogram (what was said in a debate)",
  description: "What was said in a debate (stenogram), per speech, with woordenPerSpreker. No activity: lists vergaderingen with " + "a verslag.",
  parameters: Schema.Struct({
    activity: optStr("Activiteit number (2026A05563) or Vergadering GUID", { min: 1 }),
    speaker: optStr('Speaker name part or fractie, e.g. "SGP"', { min: 1 }),
    query: optStr("Word in the speeches (listing: in the title)", { min: 1 }),
    since: dateField("Listing: YYYY-MM-DD; default 7 days ago"),
    until: dateField("Listing: YYYY-MM-DD, inclusive"),
    maxChars: intDefault("Max characters of speech text in total", 20_000, { min: 100, max: 500_000 }),
    video: optBool("Add Debat Direct watch and clip links per speech"),
    top: top(25, 250, "Listing: vergaderingen to return"),
  }),
  readOnly: true,
  positional: ["activity"],
  handler({ activity, speaker, query, since: s0, until: u, maxChars: max, video, top: n }) {
    if (!activity) return listVerslagen(s0 ?? addDays(today(), -7), u, query, n);
    return transcriptOf(activity, { speaker, query, max, video: Boolean(video) });
  },
});

interface TranscriptOptions {
  speaker: string | undefined;
  query: string | undefined;
  max: number;
  video: boolean;
}

/** The first verslag (best-ranked) that contains the activiteit, cut to the speeches asked for. */
function transcriptOf(activity: string, o: TranscriptOptions): Tk<Record<string, unknown>> {
  return Effect.gen(function* () {
    const { parlisid, cands, titel } = yield* verslagCandidates(activity);
    // sequential on purpose: stop at the first (best-ranked) verslag that contains the activiteit. When the best
    // version of a vergadering lacks it, its older versions (a day can have a dozen Tussenpublicaties, each a
    // multi-MB download) won't have it either: skip to the next vergadering.
    const zonder = new Set<string>();
    for (const c of cands) {
      const vg = c.vergadering.Id ?? "";
      if (zonder.has(vg)) continue;
      const v = yield* parsedVerslag(c, parlisid);
      if (!v.found) {
        zonder.add(vg);
        continue;
      }
      const { speeches, woordenPerSpreker } = selectSpeeches(v.speeches, o.speaker, o.query);
      const b = budget(speeches, o.max);
      const out: Record<string, unknown> = {
        vergadering: trim(c.vergadering.Titel),
        activiteit: parlisid ?? null,
        onderwerp: titel,
        verslag: `${c.Soort}/${c.Status}`,
        bijdragen: speeches.length,
        getoond: b.shown.length,
        tekens: b.tekens,
        afgekapt: b.afgekapt,
        woordenPerSpreker,
        speeches: b.shown.map(plainSpeech),
      };
      return o.video ? yield* withVideo(out, v, b.shown) : out;
    }
    return yield* inputError(
      parlisid ? `no published verslag contains ${parlisid} yet` : "no verslag found",
      "Verslagen appear within hours (Tussenpublicatie) to weeks (Eindpublicatie) after a debate; list available ones with tk_transcript without activity.",
    );
  });
}

/**
 * The result plus Debat Direct links: per speech (van, tot, pagina, hls) and the debates they fall in. Debat Direct is
 * an experimental API: when it fails the transcript still comes back, with `video.fout` saying why.
 */
function withVideo(out: Record<string, unknown>, v: ParsedVerslag, shown: readonly Speech[]): Tk<Record<string, unknown>> {
  return speechVideo(v, shown).pipe(
    Effect.map((sv: TranscriptVideo) => ({
      ...out,
      speeches: shown.map((s, i) => ({ ...plainSpeech(s), ...sv.links[i] })),
      video: { debatten: sv.debatten, licentie: LICENTIE },
    })),
    Effect.catchIf(
      (err) => err instanceof UpstreamError || err instanceof ToolInputError || err instanceof SourceUnavailable,
      (err) => Effect.map(videoFailure(err), (fout) => ({ ...out, video: { fout, licentie: LICENTIE } })),
    ),
  );
}

/** Why there is no video; Debat Direct's breaker open (repeated failures) is said as clientMessage says it. */
function videoFailure(err: UpstreamError | ToolInputError | SourceUnavailable): Effect.Effect<string> {
  if (!(err instanceof SourceUnavailable)) return Effect.succeed(err.message);
  return Effect.map(Clock.currentTimeMillis, (now) => {
    const secs = Math.max(1, Math.ceil((err.until - now) / 1000));
    return `Debat Direct (experimental API) unavailable: cut off after repeated failures, retry in ${secs} s`;
  });
}

/** Vergaderingen that have a verslag, newest first, with the verslag versions (Soort/Status). */
function listVerslagen(s: string, u: string | undefined, query: string | undefined, n: number): Tk<Record<string, unknown>[]> {
  return Effect.map(
    list<Vergadering>(
      "Vergadering",
      {
        $filter: and(ND, ...dateRange("Datum", s, u), query && `contains(tolower(Titel),${lower(query)})`, "Verslag/any(v: v/Verwijderd eq false)"),
        $orderby: "Datum desc",
        $select: "Id,Titel,Soort,Datum",
        $expand: `Verslag($filter=${ND};$select=Soort,Status)`,
      },
      n,
    ),
    ({ rows }) =>
      rows.map((v) => {
        const versions = new Set<string>();
        for (const x of v.Verslag ?? []) versions.add(`${x.Soort}/${x.Status}`);
        return { vergadering: v.Id ?? null, datum: day(v.Datum), soort: v.Soort ?? null, titel: trim(v.Titel), verslagen: [...versions] };
      }),
  );
}

/** Verslagen to search, best first: for an activiteit those of its day (same-title vergadering, then plenair). */
function verslagCandidates(activity: string): Tk<{ parlisid?: string; cands: VerslagCandidate[]; titel: string | null }> {
  return Effect.gen(function* () {
    const q = activity.trim();
    if (isGuid(q)) return { cands: rankVerslagen(yield* vergaderingById(q)), titel: null };
    if (!ACTIVITEIT_NR.test(q))
      return yield* inputError(
        `"${activity}" is not an activiteit number or vergadering GUID`,
        "Use 2026A05563 (from tk_debate) or omit activity to list vergaderingen.",
      );
    const parlisid = q.toUpperCase();
    const { rows } = yield* list<Activiteit>(
      "Activiteit",
      { $filter: and(ND, `Nummer eq ${lit(parlisid)}`), $select: "Datum,Onderwerp,Soort" },
      1,
      TTL.activiteit,
    );
    const a = rows[0];
    if (!a) return yield* inputError(`activiteit ${q} not found`, "Find activiteit numbers with tk_debate or tk_agenda.");
    const titel = trim(a.Onderwerp);
    const d0 = day(a.Datum) ?? today();
    const vergaderingen = yield* findVergaderingen(and(ND, ...dateRange("Datum", d0, d0)));
    // likely match first: a commissie vergadering with the same title, then the plenary of that day
    const t = (titel ?? "").toLowerCase();
    const keyed = vergaderingen.map((v) => ({ v, same: (v.Titel ?? "").trim().toLowerCase() === t ? 1 : 0, plenair: v.Soort === "Plenair" ? 1 : 0 }));
    keyed.sort((x, y) => y.same - x.same || y.plenair - x.plenair);
    const cands: VerslagCandidate[] = [];
    for (const k of keyed) for (const c of rankVerslagen([k.v])) cands.push(c);
    return { parlisid, cands, titel };
  });
}

/** Speeches by speaker (name part or fractie) and/or containing a word; words per speaker over the whole verslag. */
function selectSpeeches(
  all: readonly Speech[],
  speaker: string | undefined,
  query: string | undefined,
): { speeches: Speech[]; woordenPerSpreker: Record<string, number> } {
  const sp = speaker?.toLowerCase();
  const zk = query?.toLowerCase();
  const speeches: Speech[] = [];
  const woordenPerSpreker: Record<string, number> = {};
  for (const x of all) {
    if (!x.voorzitter) {
      const k = speakerKey(x);
      woordenPerSpreker[k] = (woordenPerSpreker[k] ?? 0) + x.tekst.split(WORDS).length;
    }
    if (sp && !x.spreker.toLowerCase().includes(sp) && x.fractie?.toLowerCase() !== sp) continue;
    if (zk && !x.tekst.toLowerCase().includes(zk)) continue;
    speeches.push(x);
  }
  return { speeches, woordenPerSpreker };
}

const commitments = defineTool({
  name: "tk_commitments",
  title: "Toezeggingen (ministers' commitments)",
  description: "Ministers' toezeggingen (promises) to the Kamer, newest first, with deadline and fulfilling letter. overdue: open " + "ones past deadline.",
  parameters: Schema.Struct({
    status: optOneOf("Toezegging status", ["Openstaand", "Afgedaan", "Deels Afgedaan", "Vervallen"]),
    overdue: optBool("Only open ones past DatumNakoming"),
    ministry: optStr('Ministry name part, e.g. "financiën"', { min: 1 }),
    member: member("Kamerlid (made to)"),
    since: dateField("Made on/after, YYYY-MM-DD"),
    until: dateField("Made on/before, YYYY-MM-DD"),
    top: top(),
  }),
  readOnly: true,
  handler(o) {
    return Effect.gen(function* () {
      const laat = Boolean(o.overdue);
      const ids = o.member ? yield* personIds(o.member) : undefined;
      const { rows, count: c } = yield* list<Toezegging>(
        "Toezegging",
        {
          $filter: and(
            ND,
            o.ministry && `contains(tolower(Ministerie),${lower(o.ministry)})`,
            o.status && `Status eq ${lit(o.status)}`,
            // DatumNakoming 0001-01-01 means "no date"
            laat && `Status eq 'Openstaand' and DatumNakoming gt 1900-01-01T00:00:00Z and DatumNakoming lt ${nlDate(today())}`,
            ids && `ToegezegdAan/any(t: ${idIn("t/Persoon_Id", ids)})`,
            ...dateRange("Aanmaakdatum", o.since, o.until),
          ),
          $count: "true",
          $orderby: laat ? "DatumNakoming" : "Aanmaakdatum desc",
          $select: "Nummer,Aanmaakdatum,Naam,Functie,Ministerie,Status,DatumNakoming,Tekst",
          // where it was promised, and the letter(s) that fulfilled it
          $expand: `Activiteit($filter=${ND};$select=Nummer,Soort,Onderwerp),KamerbriefNakoming($filter=${ND};$select=DocumentNummer,Onderwerp,Datum)`,
        },
        o.top,
      );
      return {
        totaal: c ?? rows.length,
        getoond: rows.length,
        items: rows.map((t) => ({
          Nummer: t.Nummer ?? null,
          Aanmaakdatum: day(t.Aanmaakdatum),
          Naam: t.Naam ?? null,
          Functie: t.Functie ?? null,
          Ministerie: t.Ministerie ?? null,
          Status: t.Status ?? null,
          DatumNakoming: t.DatumNakoming?.startsWith("0001") ? null : day(t.DatumNakoming),
          Tekst: t.Tekst ?? null,
          toegezegdIn: (t.Activiteit ?? []).map((a) => `${a.Nummer} ${a.Soort}: ${trim(a.Onderwerp)}`),
          nakoming: t.KamerbriefNakoming?.length ? t.KamerbriefNakoming.map((d) => `${d.DocumentNummer} (${day(d.Datum)}) ${trim(d.Onderwerp)}`) : null,
        })),
      };
    });
  },
});

export const agendaTools: ToolDef[] = [agenda, debate, transcript, commitments];
