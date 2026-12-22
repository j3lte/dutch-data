/** Motions, votes and vote analyses. Every narrowing is pushed to the server; analyses are one pass + Map joins. */
import { Clock, Effect, Schema } from "effect";
import { fromPure, inputError } from "../../../core/errors.ts";
import { oneOfDefault, optBool, optOneOf, optStr, optStrList, str, strDefault } from "../../../core/schema.ts";
import { defineTool, type ToolDef } from "../../../core/tool.ts";
import {
  agreementMatrix,
  countBy,
  dissenters,
  finalBesluit,
  fractiePositions,
  fractieStanden,
  matrixTable,
  mergeHoofdelijk,
  motionRows,
  mistakeNote,
  mistakes,
  successRows,
  tally,
  zaakSummary,
  type ActorCount,
  type DerivedVotes,
  type MatrixBesluit,
  type Positie,
} from "../analysis.ts";
import { joinNotes, periodNote } from "../fractie-history.ts";
import { orResolved, presentNames } from "../fracties.ts";
import { isDocumentNummer, isZaakNummer, kamerstukClause, parseKamerstuk } from "../documents.ts";
import type { Activiteit, Besluit, Zaak } from "../model.ts";
import { BESLUIT_ORDER, count, dateRange, groupBy, list, listChunked, lower, ND, trim, TTL, votesTtl, type ListResult, type Tk, type TkFn } from "../odata.ts";
import { idIn, personIds } from "../persons.ts";
import { addDays, day, dayAt, nlDate, today } from "../../../lib/dates.ts";
import { share } from "../../../lib/numbers.ts";
import { and, lit } from "../../../lib/odata.ts";
import { dateField, member, ONDERWERP, OUTCOMES, party, since, top, until } from "../schemas.ts";

/** Fractie-level vote rows only (handopsteken); hoofdelijk rows have Persoon_Id set. */
const FRACTIE_STEM = `${ND} and Persoon_Id eq null`;
const STEM_DATUM = "Besluit/Agendapunt/Activiteit/Datum";
const BESLUIT_DATUM = "Agendapunt/Activiteit/Datum";
/** The vote day of a Besluit (single-valued chain, depth 2 below the Besluit). */
const X_BESLUIT_DATUM = "Agendapunt($select=Id;$expand=Activiteit($select=Datum))";
/** tk_votes reads every besluit of the range (for perUitslag/perSoort): a year has ~5 000–7 000. */
const MAX_VOTE_BESLUITEN = 5000;
/** tk_agreement_matrix reads handopsteken besluiten only (~4 500–5 700 a year) with ≈17 small rows each. */
const MAX_MATRIX_BESLUITEN = 8000;
/**
 * Besluit lists always cut months in halves (1-15, 16-end): how busy a month is cannot be known before fetching it,
 * and fixed boundaries keep the cache key of a settled chunk the same from one call to the next. No date field is
 * selected, so the edge chunks keep their exact bounds.
 */
const BUSY_MONTH_CHUNKS = { concurrency: 4, cache: true, halves: true } as const;

/** A zaak's vote besluiten in vote order (a zaak can be voted on, aangehouden, voted again). */
function xStemmen(perPersoon = false): string {
  return (
    `Besluit($filter=${ND} and startswith(Soort,'Stemmen');$orderby=${BESLUIT_ORDER};` +
    `$select=Id,Soort,BesluitTekst,Tekst;$expand=${X_BESLUIT_DATUM},` +
    `Stemming($filter=${ND};$select=Soort,Naam,FractieNaam,FractieGrootte,Vergissing${perPersoon ? ",Persoon_Id" : ""}))`
  );
}
const X_ZAAK_BASE =
  `ZaakActor($filter=${ND};$select=Naam,FractieNaam,Rol),` +
  `Kamerstukdossier($filter=${ND};$select=Nummer,Toevoeging),Document($filter=${ND};$select=Nummer,Soort,Ondernummer)`;

/** Today (Amsterdam) from Effect's Clock, the one clock cache TTLs and the tests share. */
const todayNow = Effect.map(Clock.currentTimeMillis, dayAt);

const outcomeField = optOneOf("Vote outcome", OUTCOMES);

/** Refuse a download of more besluiten than a tool should page through; one cheap $count request decides. */
const assertBesluitCount = Effect.fn("tk.assertBesluitCount")(function* (filter: string, max: number, s: string, u: string, hint: string): TkFn<void> {
  const n = yield* count("Besluit", filter, votesTtl(u, yield* todayNow));
  if (n > max) return yield* inputError(`${n} besluiten from ${s} to ${u}: more than this tool reads at once (max ${max})`, hint);
});

const handRaiseOnly = optBool("Skip hoofdelijke stemmingen");

/**
 * The hoofdelijke Besluiten of a range with their member votes, cached per range. Shared by the fractie positions
 * (hoofdelijkAlsFractie) and tk_dissenters: one request with the union of both $select lists. ~50 besluiten a year,
 * ≤ 150 rows each.
 */
const hoofdelijkBesluiten = Effect.fn("tk.hoofdelijkBesluiten")(function* (s: string, u?: string): TkFn<Besluit[]> {
  const t = yield* todayNow;
  const { rows } = yield* list<Besluit>(
    "Besluit",
    {
      $filter: and(ND, "Tekst eq 'Hoofdelijk'", ...dateRange(BESLUIT_DATUM, s, u)),
      $select: "Id,Soort",
      $orderby: "Id",
      $expand: `Zaak($filter=${ND};$select=Nummer,Onderwerp),Stemming($filter=${ND};$select=Naam,FractieNaam,Soort,Vergissing)`,
    },
    Number.POSITIVE_INFINITY,
    votesTtl(u ?? t, t),
  );
  return rows;
});

/** Hoofdelijke stemmingen have one row per member and no fractie rows: turn each into fractie positions. */
function hoofdelijkAlsFractie(s: string, u?: string): Tk<DerivedVotes> {
  return Effect.map(hoofdelijkBesluiten(s, u), fractiePositions);
}

/**
 * The outcome filter of the query matches any besluit a zaak ever had (the server cannot compare besluiten). The rows
 * come with all their vote besluiten, so the ones another vote decided are dropped here. "uitstellen" never decides.
 */
function decidedAs(rows: readonly Zaak[], wanted: string | undefined): Zaak[] {
  if (!wanted || wanted === "uitstellen") return [...rows];
  // vote order as fetched, finalBesluit wants newest first
  return rows.filter((z) => finalBesluit([...(z.Besluit ?? [])].reverse())?.Soort === `Stemmen - ${wanted}`);
}

/** tk_motions requests in all to fill a page that the outcome filter thinned. */
const MAX_OUTCOME_PAGES = 3;

interface Decided {
  rows: Zaak[];
  /** Rows read from the server (the next $skip), dropped and repeated ones included. */
  seen: number;
  /** Zaken another vote decided. */
  dropped: number;
  totaal: number;
}

/** `first` page narrowed to the deciding outcome, filled up from the next pages while rows are short. */
const decidedPage = Effect.fn("tk.decidedPage")(function* (
  first: ListResult<Zaak>,
  o: { outcome?: string | undefined; top: number },
  next: (skip: number) => Tk<ListResult<Zaak>>,
): TkFn<Decided> {
  const totaal = first.count ?? first.rows.length;
  const nummers = new Set<Zaak["Nummer"]>();
  const rows: Zaak[] = [];
  let seen = 0;
  let dropped = 0;
  // a motie filed between two requests shifts the rows: one already seen comes again
  function take(page: readonly Zaak[]): void {
    const fresh = page.filter((z) => !nummers.has(z.Nummer));
    for (const z of fresh) nummers.add(z.Nummer);
    const decided = decidedAs(fresh, o.outcome);
    rows.push(...decided);
    seen += page.length;
    dropped += fresh.length - decided.length;
  }
  take(first.rows);
  for (let page = 1; page < MAX_OUTCOME_PAGES && rows.length < o.top && seen < totaal; page++) {
    const more = yield* next(seen);
    if (!more.rows.length) break;
    take(more.rows);
  }
  return { rows, seen, dropped, totaal };
});

/** What the outcome filter did not check: rows dropped or never read, a totaal that still counts "ever". */
function outcomeNote(wanted: string | undefined, d: Decided, top: number): string | undefined {
  if (!wanted) return undefined;
  if (wanted === "uitstellen") return "uitstellen = ooit uitgesteld; een latere stemming kan beslist hebben";
  const { dropped } = d;
  if (!dropped && d.totaal <= d.rows.length) return undefined;
  const unseen = d.rows.length < top && d.seen < d.totaal ? `; ${d.seen} van ${d.totaal} bekeken, verhoog top of vernauw de periode` : "";
  return `totaal telt ooit "${wanted}" gestemd${dropped ? `; ${dropped} weggelaten omdat een andere stemming besliste` : ""}${unseen}`;
}

const motions = defineTool({
  name: "tk_motions",
  title: "Moties / amendementen with outcome",
  description: "Moties (or other zaak kinds) newest first, by period, indiener, onderwerp word and outcome; one row each, last vote " + "(earlier: `eerder`). One vote: tk_vote.",
  parameters: Schema.Struct({
    kind: strDefault('Zaak.Soort, exact, e.g. "Amendement"', "Motie", { min: 1 }),
    since,
    until,
    party: party("Eerste indiener's fractie afkorting (as in tk_parties)"),
    member: member("Indiener or medeindiener"),
    query: optStr(ONDERWERP, { min: 1 }),
    outcome: outcomeField,
    top: top(),
  }),
  readOnly: true,
  handler: Effect.fn("tk.tk_motions")(function* (o) {
    const ids = o.member ? yield* personIds(o.member) : undefined;
    const load = (party: string | undefined, skip?: number) => motionZaken(o, party, ids, skip);
    const noteFor = (party: string) => periodNote([party], [], o);
    // the note needs its own requests: they run beside the moties
    const [first, early] = yield* Effect.all([load(o.party), o.party ? noteFor(o.party) : Effect.succeed(undefined)], { concurrency: 2 });
    const { value, party } = o.party
      ? yield* orResolved(first, { space: "actor", party: o.party, empty: (r) => r.rows.length === 0, rerun: (name) => load(name) })
      : { value: first, party: undefined };
    const fractie = party === o.party ? early : party && (yield* noteFor(party));
    const decided = yield* decidedPage(value, o, (skip) => load(party, skip));
    const items = decided.rows.slice(0, o.top);
    const let_op = joinNotes(outcomeNote(o.outcome, decided, o.top), fractie);
    return { totaal: decided.totaal, getoond: items.length, let_op, items: motionRows(items.map((z) => zaakSummary(z))) };
  }),
});

interface MotionQuery {
  kind: string;
  since?: string | undefined;
  until?: string | undefined;
  member?: string | undefined;
  query?: string | undefined;
  outcome?: string | undefined;
  top: number;
}

/** The zaken of one kind for a first indiener's fractie name (or any), with their votes. */
function motionZaken(o: MotionQuery, party: string | undefined, ids: readonly string[] | undefined, skip?: number): Tk<ListResult<Zaak>> {
  return list<Zaak>(
    "Zaak",
    {
      $filter: and(
        ND,
        `Soort eq ${lit(o.kind)}`,
        ...dateRange("Datum", o.since, o.until),
        party && `ZaakActor/any(a: a/Verwijderd eq false and a/Rol eq 'Indiener' and a/FractieNaam eq ${lit(party)})`,
        ids && `ZaakActor/any(a: a/Verwijderd eq false and (a/Rol eq 'Indiener' or a/Rol eq 'Medeindiener') and ${idIn("a/Persoon_Id", ids)})`,
        o.query && `contains(tolower(Onderwerp),${lower(o.query)})`,
        o.outcome && `Besluit/any(b: b/Verwijderd eq false and b/Soort eq ${lit(`Stemmen - ${o.outcome}`)})`,
      ),
      $orderby: "Datum desc,Nummer desc",
      $count: "true",
      $skip: skip ? String(skip) : undefined,
      $select: "Id,Nummer,Soort,Onderwerp,Datum",
      $expand: `${X_ZAAK_BASE},${xStemmen()}`,
    },
    o.top,
    o.query ? TTL.titleSearch : 0,
  );
}

/** Zaak filter for a vote reference: 2026Z…, 2026D… or a kamerstuk. */
export function voteFilter(q: string): string {
  if (isZaakNummer(q)) return `Nummer eq ${lit(q.toUpperCase())}`;
  if (isDocumentNummer(q)) return `Document/any(d: d/Verwijderd eq false and d/Nummer eq ${lit(q.toUpperCase())})`;
  const ks = parseKamerstuk(q);
  if (ks) return `${kamerstukClause(ks)} and Document/any(d: d/Ondernummer eq ${ks.volgnummer} and d/Verwijderd eq false)`;
  throw inputError(`can't parse vote reference "${q}"`, 'Use a zaak number (2026Z26558), document number (2026D61434) or kamerstuk ("37020-XIV nr 87").');
}

const vote = defineTool({
  name: "tk_vote",
  title: "One vote in detail",
  description: "Every vote on one motie/amendement/wetsvoorstel, oldest first: uitslag, seats and fracties per side; hoofdelijk: " + "each member's vote.",
  parameters: Schema.Struct({
    reference: str('Zaak (2026Z26558), document (2026D61434) or kamerstuk ("37020-XIV nr 87")', { min: 1 }),
  }),
  readOnly: true,
  positional: ["reference"],
  handler: Effect.fn("tk.tk_vote")(function* ({ reference }) {
    const filter = yield* fromPure(() => and(ND, voteFilter(reference.trim())));
    const { rows } = yield* list<Zaak>(
      "Zaak",
      { $filter: filter, $orderby: "Nummer", $select: "Id,Nummer,Soort,Onderwerp,Datum", $expand: `${X_ZAAK_BASE},${xStemmen(true)}` },
      10,
    );
    if (!rows.length) return yield* inputError(`no zaak found for "${reference}"`, "Check the number with tk_search or tk_case.");
    return rows.map((z) => zaakSummary(z, true));
  }),
});

const MAX_VOTE_ITEMS = 1000;

/**
 * The day range of tk_votes. Without since/date: the most recent executed vote session, on or before `until` when
 * given (1 tiny call). Since without until: up to today.
 */
const voteRange = Effect.fn("tk.voteRange")(function* (since: string | undefined, until: string | undefined): TkFn<{ s: string; u: string }> {
  if (!since) {
    const { rows } = yield* list<Activiteit>(
      "Activiteit",
      {
        $filter: and(ND, "Soort eq 'Stemmingen'", "Status eq 'Uitgevoerd'", until && `Datum lt ${nlDate(addDays(until, 1))}`),
        $orderby: "Datum desc",
        $select: "Datum",
      },
      1,
      TTL.lastVoteDay,
    );
    const d = day(rows[0]?.Datum) ?? until ?? today();
    return { s: d, u: d };
  }
  const u = until ?? today();
  if (since > u) return yield* inputError(`since ${since} is after until ${u}`, "Give since ≤ until.");
  return { s: since, u };
});

interface VoteNarrowing {
  kind?: string | undefined;
  outcome?: string | undefined;
  party?: string | undefined;
  vote?: string | undefined;
}

/**
 * Server-side narrowing, so only matching besluiten are transferred. For a hoofdelijke stemming the vote lambda
 * matches when any member voted so: a superset, narrowed to the fractie's majority in voteItems.
 */
function voteNarrowing(o: VoteNarrowing): string {
  return and(
    o.kind && `Zaak/any(z: z/Verwijderd eq false and z/Soort eq ${lit(o.kind)})`,
    o.outcome && `Soort eq ${lit(`Stemmen - ${o.outcome}`)}`,
    o.vote && o.party && `Stemming/any(x: x/Verwijderd eq false and x/FractieNaam eq ${lit(o.party)} and x/Soort eq ${lit(o.vote)})`,
  );
}

type VoteItem = Record<string, unknown> & { zaak: string | null; soort: string | null; uitslag: string | null };

/**
 * One row per besluit, sorted by zaak; with party its position (hoofdelijk: majority), with vote only matching ones.
 * `vergissing` (who declared a mistake) is a column only when a row has one, so the rows stay a table.
 */
function voteItems(rows: readonly Besluit[], party: string | undefined, vote: string | undefined): VoteItem[] {
  const items: VoteItem[] = [];
  let marked = false;
  for (const b of rows) {
    const standen = fractieStanden(b);
    const own: Positie | null = party ? (standen.get(party)?.positie ?? null) : null;
    if (vote && own !== vote) continue;
    const z = b.Zaak?.[0];
    const t = tally(b, false, standen);
    const head = { zaak: z?.Nummer ?? null, soort: z?.Soort ?? null, onderwerp: trim(z?.Onderwerp), uitslag: t.besluit, voor: t.voor, tegen: t.tegen };
    const soort = t.stemmingsSoort === "Met handopsteken" ? null : t.stemmingsSoort;
    const item = party
      ? { ...head, [party]: own, stemmingsSoort: soort }
      : { ...head, voorFracties: t.voorFracties, tegenFracties: t.tegenFracties, stemmingsSoort: soort };
    marked ||= Boolean(t.vergissing?.length);
    items.push({ ...item, vergissing: t.vergissing?.join(", ") ?? null });
  }
  // the column only when a kept row has one, so the rows stay a table
  if (!marked) for (const i of items) delete i.vergissing;
  return items.sort((a, b) => String(a.zaak).localeCompare(String(b.zaak)));
}

const votes = defineTool({
  name: "tk_votes",
  title: "Everything voted on a day / period",
  description:
    "Everything voted on in a period (default: the last vote day), narrowed by kind, outcome or one fractie's vote. " + `Max ${MAX_VOTE_BESLUITEN} besluiten.`,
  parameters: Schema.Struct({
    date: dateField("Vote day, YYYY-MM-DD"),
    since,
    until,
    party: party("Fractie whose vote to show"),
    vote: optOneOf("Only where party voted so", ["Voor", "Tegen", "Niet deelgenomen"]),
    kind: optStr('Zaak.Soort, e.g. "Motie"', { min: 1 }),
    outcome: outcomeField,
    all: optBool("Every item instead of top"),
    top: top(100, MAX_VOTE_ITEMS),
  }),
  readOnly: true,
  positional: ["date"],
  handler: Effect.fn("tk.tk_votes")(function* (o) {
    if (o.vote && !o.party) return yield* inputError("vote needs party", 'Give the fractie whose vote to filter on, e.g. party "SGP", vote "Tegen".');
    const { s, u } = yield* voteRange(o.since ?? o.date, o.until ?? o.date);
    const load = (party: string | undefined) => voteItemsOf({ ...o, party }, s, u);
    const first = yield* load(o.party);
    const party = o.party;
    // no item has this fractie's position: the name may be one the votes do not use
    const { value: items, party: asked } = party
      ? yield* orResolved(first, { space: "actor", party, empty: (r) => r.every((i) => (i[party] ?? null) === null), rerun: load })
      : { value: first, party: undefined };
    const fractie = asked ? yield* periodNote([asked], [], { since: s, until: u }) : undefined;
    const limit = o.all ? MAX_VOTE_ITEMS : o.top;
    const shown = items.length > limit ? items.slice(0, limit) : items;
    return {
      van: s,
      tot: u,
      besluiten: items.length,
      getoond: shown.length,
      perUitslag: countBy(items, (i) => i.uitslag),
      perSoort: countBy(items, (i) => i.soort),
      let_op: joinNotes(shown.length < items.length ? "items afgekapt; gebruik all of vernauw met kind/outcome/vote" : undefined, fractie),
      items: shown,
    };
  }),
});

/** The besluiten of a range as vote items, narrowed on the server by `o` (kind, outcome, party + vote). */
const voteItemsOf = Effect.fn("tk.voteItemsOf")(function* (o: VoteNarrowing, s: string, u: string): TkFn<VoteItem[]> {
  const narrow = voteNarrowing(o);
  function filterFor(a: string, b: string): string {
    return and(ND, "startswith(Soort,'Stemmen')", narrow, ...dateRange(BESLUIT_DATUM, a, b));
  }
  yield* assertBesluitCount(
    filterFor(s, u),
    MAX_VOTE_BESLUITEN,
    s,
    u,
    "Use a shorter period (a year has ~5 000–7 000 besluiten), or narrow with kind, outcome or party + vote; for a fractie's totals over a long period use tk_voting_behaviour.",
  );
  const rows = yield* listChunked<Besluit>(
    "Besluit",
    {
      $select: "Id,Soort,Tekst",
      $orderby: "Id",
      $expand: `Zaak($filter=${ND};$select=Nummer,Soort,Onderwerp),Stemming($filter=${ND};$select=Soort,FractieNaam,FractieGrootte,Vergissing)`,
    },
    filterFor,
    s,
    u,
    BUSY_MONTH_CHUNKS,
  );
  return voteItems(rows, o.party, o.vote);
});

const votingBehaviour = defineTool({
  name: "tk_voting_behaviour",
  title: "A fractie's vote counts / agreement with another",
  description: "One fractie's Voor/Tegen/Niet deelgenomen counts in a period; with compareWith, % voted the same. All fracties: " + "tk_agreement_matrix.",
  parameters: Schema.Struct({
    party: str("Fractie name used at the vote, e.g. PVV", { min: 1 }),
    since: dateField("YYYY-MM-DD; default 90 days ago"),
    until,
    compareWith: optStr("Second fractie, e.g. VVD", { min: 1 }),
    handRaiseOnly,
  }),
  readOnly: true,
  positional: ["party"],
  handler: Effect.fn("tk.tk_voting_behaviour")(function* ({ party: f, since: s0, until: u, compareWith: v, handRaiseOnly: onlyHand }) {
    const t = yield* todayNow;
    const s = s0 ?? addDays(t, -90);
    const run = (party: string, other: string | undefined) => behaviourOf({ party, compareWith: other, since: s, until: u, today: t, onlyHand: Boolean(onlyHand) });
    // the name used at the vote may differ from what was typed: resolve only when it found no votes, and the
    // comparison fractie only when the two share no vote
    const mine = yield* orResolved(yield* run(f, v), { space: "actor", party: f, empty: noVotes, rerun: (name) => run(name, v) });
    const theirs = v ? yield* orResolved(mine.value, { space: "actor", party: v, empty: noJointVotes, rerun: (name) => run(mine.party, name) }) : undefined;
    const result = theirs?.value ?? mine.value;
    const fractie = yield* periodNote([mine.party, theirs?.party], [], { since: s, until: u });
    return { ...result, let_op: joinNotes(result.let_op, fractie) };
  }),
});

interface BehaviourQuery {
  party: string;
  compareWith: string | undefined;
  since: string;
  until: string | undefined;
  today: string;
  onlyHand: boolean;
}

interface Behaviour {
  fractie: string;
  since: string;
  until: string | null;
  stemmen: Record<string, number>;
  vergelijk: { met: string; gezamenlijkeStemmingen: number; gelijk: number; percentageGelijk: number | null } | undefined;
  hoofdelijk: unknown;
  let_op: string | undefined;
}

function noVotes(r: Behaviour): boolean {
  return Object.keys(r.stemmen).length === 0;
}

function noJointVotes(r: Behaviour): boolean {
  return r.vergelijk !== undefined && r.vergelijk.gezamenlijkeStemmingen === 0;
}

/** One fractie's vote counts (and agreement with `compareWith`) under the names as given. */
const behaviourOf = Effect.fn("tk.behaviourOf")(function* (q: BehaviourQuery): TkFn<Behaviour> {
  const { party: f, compareWith: v, since: s, until: u, today: t } = q;
  const base = and(FRACTIE_STEM, `FractieNaam eq ${lit(f)}`, ...dateRange(STEM_DATUM, s, u));
  function other(extra: string): string {
    return `Besluit/Stemming/any(s: s/Verwijderd eq false and s/Persoon_Id eq null and s/FractieNaam eq ${lit(v ?? "")} and ${extra})`;
  }
  const [{ rows: g }, both, same, hd, theirMistakes] = yield* Effect.all(
    [
      groupBy<{ Soort?: string; Vergissing?: boolean | null; n: number }>("Stemming", "Soort,Vergissing", { filter: base, ttlSeconds: votesTtl(u, t) }),
      v ? count("Stemming", and(base, "Soort ne 'Niet deelgenomen'", other("s/Soort ne 'Niet deelgenomen'")), votesTtl(u, t)) : Effect.succeed(0),
      v ? count("Stemming", and(base, "Soort ne 'Niet deelgenomen'", other("s/Soort eq $it/Soort")), votesTtl(u, t)) : Effect.succeed(0),
      q.onlyHand ? Effect.succeed(null) : hoofdelijkAlsFractie(s, u),
      theirMistakeRows(q),
    ],
    { concurrency: 4 },
  );
  const stemmen: Record<string, number> = {};
  let vergist = theirMistakes + (hd ? mistakes(hd.besluiten, v ? [f, v] : [f]) : 0);
  for (const r of g) {
    if (r.Soort) stemmen[r.Soort] = (stemmen[r.Soort] ?? 0) + r.n;
    if (r.Vergissing) vergist += r.n;
  }
  const h = hd ? mergeHoofdelijk(hd.besluiten, f, v, stemmen) : { gezamenlijk: 0, gelijk: 0 };
  return {
    fractie: f,
    since: s,
    until: u ?? null,
    stemmen,
    vergelijk: v
      ? { met: v, gezamenlijkeStemmingen: both + h.gezamenlijk, gelijk: same + h.gelijk, percentageGelijk: share(same + h.gelijk, both + h.gezamenlijk) }
      : undefined,
    hoofdelijk: hd
      ? { stemmingen: hd.besluiten.length, meegeteld: "als meerderheid van de aanwezige fractieleden", gesplitst: gesplitstFor(hd.gesplitst, f) }
      : "uitgesloten",
    let_op: Object.keys(stemmen).length ? mistakeNote(vergist) : "geen stemmen gevonden: controleer de afkorting (tk_parties, hoofdlettergevoelig) of de periode",
  };
});

/** compareWith's declared mistakes on fractie rows: its vote rows are not read otherwise. */
function theirMistakeRows({ party, compareWith: v, since: s, until: u, today: t }: BehaviourQuery): Tk<number> {
  if (!v || v.toLowerCase() === party.toLowerCase()) return Effect.succeed(0);
  const filter = and(FRACTIE_STEM, `FractieNaam eq ${lit(v)}`, ...dateRange(STEM_DATUM, s, u), "Vergissing eq true");
  return count("Stemming", filter, votesTtl(u, t));
}

/** The split count of a fractie, however its name is cased (the counts above match case-insensitively too). */
function gesplitstFor(gesplitst: Readonly<Record<string, number>>, fractie: string): number {
  const key = fractie.toLowerCase();
  for (const [name, n] of Object.entries(gesplitst)) if (name.toLowerCase() === key) return n;
  return 0;
}

/** The fractie names the besluiten carry, one pass. */
function namesIn(besluiten: readonly MatrixBesluit[]): Set<string> {
  const names = new Set<string>();
  for (const b of besluiten) for (const r of b.Stemming ?? []) if (r.FractieNaam) names.add(r.FractieNaam);
  return names;
}

const matrix = defineTool({
  name: "tk_agreement_matrix",
  title: "Agreement matrix of all fracties",
  description:
    "Pairwise agreement % of all fracties plus % voted with the result and % niet deelgenomen, over a period. Slow; max " + `${MAX_MATRIX_BESLUITEN} besluiten (~16 months).`,
  parameters: Schema.Struct({
    since: dateField("YYYY-MM-DD; default 90 days ago"),
    until,
    parties: optStrList('Only these fracties, e.g. ["PVV","VVD"]', { item: { min: 1 } }),
    table: optBool("One row per fractie"),
    handRaiseOnly,
  }),
  readOnly: true,
  handler: Effect.fn("tk.tk_agreement_matrix")(function* ({ since: s0, until: u0, parties: only, table, handRaiseOnly: onlyHand }) {
    const t = yield* todayNow;
    const s = s0 ?? addDays(t, -90);
    const u = u0 ?? t;
    function filterFor(a: string, b: string): string {
      return and(ND, "Tekst eq 'Met handopsteken'", ...dateRange(BESLUIT_DATUM, a, b));
    }
    yield* assertBesluitCount(
      filterFor(s, u),
      MAX_MATRIX_BESLUITEN,
      s,
      u,
      "Use a shorter period (a year has ~4 500–5 700 handopsteken besluiten) or compare two fracties with tk_voting_behaviour.",
    );
    // hoofdelijk runs in parallel with the chunked handopsteken pages
    const [rows, hd] = yield* Effect.all(
      [
        listChunked<MatrixBesluit>(
          "Besluit",
          { $select: "Soort", $orderby: "Id", $expand: `Stemming($filter=${FRACTIE_STEM};$select=FractieNaam,Soort,Vergissing)` },
          filterFor,
          s,
          u,
          { ...BUSY_MONTH_CHUNKS, concurrency: 6 },
        ),
        onlyHand ? Effect.succeed(null) : hoofdelijkAlsFractie(s, u),
      ],
      { concurrency: "unbounded" },
    );
    const all: MatrixBesluit[] = hd ? rows.concat(hd.besluiten) : rows;
    const names = only?.length ? yield* presentNames(only, namesIn(all)) : undefined;
    const m = agreementMatrix(all, names ? new Set(names) : undefined);
    const hoofdelijk = hd
      ? { stemmingen: hd.besluiten.length, meegeteld: "als meerderheid van de aanwezige fractieleden", gesplitstUitgesloten: hd.gesplitst }
      : "uitgesloten";
    const let_op = joinNotes(mistakeNote(mistakes(all, names)), yield* periodNote(names ?? [], m.fracties, { since: s, until: u }));
    if (table) return { van: s, tot: u, stemmingen: m.stemmingen, hoofdelijk, let_op, tabel: matrixTable(m) };
    return {
      van: s,
      tot: u,
      stemmingen: m.stemmingen,
      hoofdelijk,
      let_op,
      metUitslagMee: m.metUitslagMee,
      deelname: m.deelname,
      overeenstemming: m.overeenstemming,
    };
  }),
});

const dissent = defineTool({
  name: "tk_dissenters",
  title: "Members voting against their fractie",
  description: "Kamerleden who voted against their fractie's majority. Only hoofdelijke stemmingen (~50 a year) record member " + "votes.",
  parameters: Schema.Struct({ since: dateField("YYYY-MM-DD; default 365 days ago"), until }),
  readOnly: true,
  handler: Effect.fn("tk.tk_dissenters")(function* ({ since: s0, until: u }) {
    const s = s0 ?? addDays(today(), -365);
    const rows = yield* hoofdelijkBesluiten(s, u);
    const items = dissenters(rows);
    const fracties = new Set(items.flatMap((i) => i.afwijkers.map((a) => a.fractie)));
    const let_op = yield* periodNote([], [...fracties], { since: s, until: u });
    return { since: s, until: u ?? null, hoofdelijkeStemmingen: rows.length, metAfwijkers: items.length, let_op, items };
  }),
});

const success = defineTool({
  name: "tk_success_rate",
  title: "Adoption rate per fractie / member",
  description: "Moties or amendementen per fractie (or lid) as eerste indiener in a period: aangenomen, verworpen, pctAangenomen.",
  parameters: Schema.Struct({
    kind: strDefault("Zaak.Soort: Motie or Amendement", "Motie", { min: 1 }),
    since: dateField("YYYY-MM-DD; default 365 days ago"),
    until,
    per: oneOfDefault("Group per fractie or member", ["fractie", "lid"], "fractie"),
    top: top(25, 250, "Rows for per=lid (per fractie: all)"),
  }),
  readOnly: true,
  handler: Effect.fn("tk.tk_success_rate")(function* ({ kind, since: s0, until: u, per, top: n }) {
    const t = yield* todayNow;
    const s = s0 ?? addDays(t, -365);
    const perLid = per === "lid";
    const props = perLid ? "Naam,FractieNaam" : "FractieNaam";
    function base(extra?: string): string {
      return and(ND, "Rol eq 'Indiener'", "Zaak/Verwijderd eq false", `Zaak/Soort eq ${lit(kind)}`, ...dateRange("Zaak/Datum", s, u), extra);
    }
    function uit(x: string): string {
      return `Zaak/Besluit/any(b: b/Verwijderd eq false and b/Soort eq 'Stemmen - ${x}')`;
    }
    // The filter is on Zaak/Datum: a vote taken after `until` on a zaak started inside the range still shows up,
    // within votesTtl(until) (up to a day).
    const [tot, aan, ver] = yield* Effect.forEach(
      [base(), base(uit("aangenomen")), base(uit("verworpen"))],
      (filter) => groupBy<ActorCount>("ZaakActor", props, { filter, ttlSeconds: votesTtl(u, t) }),
      { concurrency: "unbounded" },
    );
    const items = successRows(tot?.rows ?? [], aan?.rows ?? [], ver?.rows ?? [], perLid);
    const afgekapt = Boolean(tot?.afgekapt || aan?.afgekapt || ver?.afgekapt);
    const fractie = yield* periodNote([], items.map((i) => i.fractie), { since: s, until: u });
    return {
      soort: kind,
      since: s,
      until: u ?? null,
      items: perLid ? items.slice(0, n) : items,
      noot: "pctAangenomen = aangenomen / (aangenomen + verworpen); telt alleen eerste indiener; uitslag = ooit zo gestemd (met beide uitslagen telt in beide)",
      let_op: joinNotes(afgekapt ? "te veel groepen: niet alle indieners zijn meegeteld; kies een kortere periode" : undefined, fractie),
    };
  }),
});

const ranking = defineTool({
  name: "tk_ranking",
  title: "Most active members / fracties",
  description: "Kamerleden or fracties ranked by number of zaken of one kind (schriftelijke vragen, moties, …) in a period.",
  parameters: Schema.Struct({
    kind: strDefault('Zaak.Soort, exact, e.g. "Schriftelijke vragen"', "Motie", { min: 1 }),
    relation: oneOfDefault(
      "ZaakActor.Rol to count",
      ["Indiener", "Medeindiener", "Gericht aan", "Rapporteur", "Voortouwcommissie", "Volgcommissie"],
      "Indiener",
    ),
    since: dateField("YYYY-MM-DD; default 365 days ago"),
    until,
    per: oneOfDefault("Rank members or fracties", ["lid", "fractie"], "lid"),
    party: party("Only members of this fractie"),
    top: top(),
  }),
  readOnly: true,
  handler: Effect.fn("tk.tk_ranking")(function* ({ kind, relation, since: s0, until: u, per, party: f, top: n }) {
    const t = yield* todayNow;
    const s = s0 ?? addDays(t, -365);
    const perFractie = per === "fractie";
    // The filter is on Zaak/Datum: a vote taken after `until` on a zaak started inside the range still shows up,
    // within votesTtl(until) (up to a day).
    const load = (party: string | undefined) =>
      groupBy<ActorCount>("ZaakActor", perFractie ? "FractieNaam" : "Naam,FractieNaam", {
        filter: and(ND, `Rol eq ${lit(relation)}`, "Zaak/Verwijderd eq false", `Zaak/Soort eq ${lit(kind)}`, ...dateRange("Zaak/Datum", s, u), party && `FractieNaam eq ${lit(party)}`),
        orderby: "n desc",
        top: n,
        ttlSeconds: votesTtl(u, t),
      });
    const first = yield* load(f);
    const { value, party } = f
      ? yield* orResolved(first, { space: "actor", party: f, empty: (r) => r.rows.length === 0, rerun: load })
      : { value: first, party: undefined };
    const let_op = yield* periodNote([party], value.rows.map((r) => r.FractieNaam), { since: s, until: u });
    return {
      soort: kind,
      relatie: relation,
      since: s,
      let_op,
      items: value.rows.map((r) =>
        perFractie ? { fractie: r.FractieNaam ?? null, aantal: r.n } : { lid: r.Naam ?? null, fractie: r.FractieNaam ?? null, aantal: r.n },
      ),
    };
  }),
});

export const voteTools: ToolDef[] = [motions, vote, votes, votingBehaviour, matrix, dissent, success, ranking];
