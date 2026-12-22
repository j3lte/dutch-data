/** Zaken, documents, dossiers, written questions, full-text search and document text. */
import { Clock, Effect, Schema } from "effect";
import { Cache } from "../../../core/cache/cache.ts";
import type { Upstream } from "../../../core/http/upstream.ts";
import { fromPure, inputError, ToolInputError, UpstreamError } from "../../../core/errors.ts";
import { intDefault, oneOfDefault, optBool, optInt, optOneOf, optStr, str } from "../../../core/schema.ts";
import { defineTool, type ToolDef } from "../../../core/tool.ts";
import { actorLabel, finalBesluit, kamerstuk, outcome } from "../analysis.ts";
import { documentText, fetchXmlText, kamerstukRef, resolveDocument, resourceUrl, type DocText } from "../documents.ts";
import { NoPdfTextError, type PdfText } from "../../../core/pdf-text.ts";
import { fileToText } from "../files.ts";
import type { Besluit, Document, Kamerstukdossier, Zaak } from "../model.ts";
import { BESLUIT_ORDER, BESLUIT_ORDER_DESC, clean, count, dateRange, isGuid, list, listChunked, lower, ND, PAGE, SOURCE_ID, trim, truncatedNavs, TTL, votesTtl, type ListResult, type Tk, type TkError, type TkFn } from "../odata.ts";
import { DOC_NR, ZAAK_NR } from "../numbers.ts";
import { idIn, personIds } from "../persons.ts";
import { addDays, day, dayAt } from "../../../lib/dates.ts";
import { and, lit } from "../../../lib/odata.ts";
import { DOCUMENT_REF, member, ONDERWERP, party, since, top, until } from "../schemas.ts";
import { ANTWOORD, answerState, INTREKKING, GROUP_BY, questionStats, type GroupBy } from "../question-stats.ts";
import { publicationUrl, sruSearch } from "../sru.ts";
import { toV4Keys, type RowShape } from "../v4-names.ts";
import { motieParts } from "../xml.ts";
import { xmlToText } from "../../../lib/xml-text.ts";
import { textWindow } from "../../../lib/output.ts";

const DOSSIER = /^(\d+)(?:-([A-Z0-9]+))?$/i;
const PUBLICATION_ID = /^(kst|h|ah|kv|blg|ag|stb|stcrt)-/i;
/** Decentral and treaty publications are bekendmakingen's: not in the parliamentary index this tool reads. */
const BEKENDMAKING_ID = /^(gmb|prb|wsb|bgr|trb)-\d/i;
const BEKENDMAKINGEN_HINT = "gmb-, prb-, wsb-, bgr-, trb- (and stcrt-, stb-) ids: bekendmakingen_text.";
const PDF_URL = /\.pdf$/i;
const MOTIE = /^Motie/;
/** tk_attachments with includeText: a brief can carry dozens of bijlagen; read at most this many per call. */
const MAX_BIJLAGE_TEXTS = 10;

/** A tk step that may read a document's own file (PDF/DOCX). */
type TkFile<A> = Effect.Effect<A, TkError, Upstream | Cache | PdfText>;
type TkFileFn<A> = Effect.fn.Return<A, TkError, Upstream | Cache | PdfText>;

/** `let_op` for nested $expand lists the server cut at 250 rows (their nextLink is not followed). */
function nestedNote(rows: readonly unknown[]): { let_op?: string } {
  const cut = truncatedNavs(rows);
  return cut.length ? { let_op: `lijst(en) afgekapt op 250 rijen: ${cut.join(", ")}; vraag de rest op met tk_raw` } : {};
}

function maxChars(def: number, description = "Max characters returned") {
  return intDefault(description, def, { min: 100, max: 500_000 });
}

/**
 * tk_case and tk_document return the upstream rows as they are, so their output keys are upstream names. They stay the
 * v4 names (GestartOp, ActorNaam, DocumentNummer …): `toV4Keys` maps the v5 rows back, per entity.
 */
const ACTOR: RowShape = { entity: "ZaakActor" };
const DOSSIER_NAV: RowShape = { entity: "Kamerstukdossier" };
const DOCUMENT: RowShape = { entity: "Document" };
const ZAAK_REF: RowShape = { entity: "Zaak" };
const CASE_SHAPE: RowShape = {
  entity: "Zaak",
  navs: {
    ZaakActor: ACTOR,
    Kamerstukdossier: DOSSIER_NAV,
    Document: DOCUMENT,
    Besluit: { entity: "Besluit" },
    Activiteit: { entity: "Activiteit" },
    GerelateerdNaar: ZAAK_REF,
    VervangenDoor: ZAAK_REF,
  },
};
const DOCUMENT_SHAPE: RowShape = {
  entity: "Document",
  navs: { DocumentActor: { entity: "DocumentActor" }, Kamerstukdossier: DOSSIER_NAV, Zaak: ZAAK_REF, BijlageDocument: DOCUMENT },
};

/** A zaak's besluiten with the day of their agendapunt, oldest first; one without a day comes last. */
function datedBesluiten(rows: readonly Besluit[]): Record<string, unknown>[] {
  return rows
    .map(({ Agendapunt, ...b }) => ({ ...b, Datum: day(Agendapunt?.Activiteit?.Datum) }))
    .sort((a, b) => (a.Datum ?? "9999").localeCompare(b.Datum ?? "9999"));
}

const caseTool = defineTool({
  name: "tk_case",
  title: "One zaak with everything around it",
  description: "One zaak by number: soort, status, actors, dossier, documents, dated besluiten with outcomes, activiteiten. Per-fractie " + "vote: tk_vote.",
  parameters: Schema.Struct({ zaak: str("Zaak number (2026Z26558) or GUID", { min: 1 }) }),
  readOnly: true,
  positional: ["zaak"],
  handler: Effect.fn("tk.tk_case")(function* ({ zaak }) {
    const q = zaak.trim();
    if (!isGuid(q) && !ZAAK_NR.test(q))
      return yield* inputError(`"${zaak}" is not a zaak number`, "Zaak numbers look like 2026Z26558; for 2026D… use tk_document.");
    const { rows } = yield* list<Record<string, unknown>>(
      "Zaak",
      {
        $filter: and(ND, isGuid(q) ? `Id eq ${q}` : `Nummer eq ${lit(q.toUpperCase())}`),
        $select: "Id,Nummer,Soort,Titel,Onderwerp,Datum,Afgedaan,Vergaderjaar,Kabinetsappreciatie",
        $expand:
          `ZaakActor($filter=${ND};$select=Naam,FractieNaam,Rol),Kamerstukdossier($filter=${ND};$select=Nummer,Toevoeging,Titel),` +
          `Document($filter=${ND};$orderby=Datum;$select=Nummer,Soort,Onderwerp,Datum,Ondernummer),` +
          `Besluit($filter=${ND};$orderby=${BESLUIT_ORDER};$select=Soort,BesluitTekst,Tekst;$expand=Agendapunt($select=Id;$expand=Activiteit($select=Datum))),` +
          `Activiteit($filter=${ND};$orderby=Datum;$select=Nummer,Soort,Onderwerp,Datum,Status),` +
          `GerelateerdNaar($filter=${ND};$select=Nummer,Soort,Onderwerp),VervangenDoor($filter=${ND};$select=Nummer,Soort,Onderwerp)`,
      },
      1,
    );
    if (!rows[0]) return yield* inputError(`zaak ${zaak} not found`, "Find zaak numbers with tk_search or tk_motions.");
    const zaakRow = { ...rows[0], ...(rows[0].Besluit ? { Besluit: datedBesluiten(rows[0].Besluit as Besluit[]) } : {}) };
    return { ...(toV4Keys(clean(zaakRow), CASE_SHAPE) as Record<string, unknown>), ...nestedNote(rows) };
  }),
});

function searchDocuments(filter: string, n: number): Tk<Record<string, unknown>> {
  return Effect.map(
    list<Document>(
      "Document",
      {
        $filter: filter,
        $count: "true",
        $orderby: "Datum desc,Id desc",
        $select: "Nummer,Soort,Onderwerp,Datum,Ondernummer",
        $expand: `Kamerstukdossier($filter=${ND};$select=Nummer,Toevoeging)`,
      },
      n,
      TTL.titleSearch,
    ),
    ({ rows, count: c }) => ({
      totaal: c ?? rows.length,
      getoond: rows.length,
      items: rows.map((d) => ({
        DocumentNummer: d.Nummer ?? null,
        Soort: d.Soort ?? null,
        Onderwerp: d.Onderwerp ?? null,
        datum: day(d.Datum),
        kamerstuk: kamerstuk(d.Kamerstukdossier?.[0], d.Ondernummer),
      })),
    }),
  );
}

function searchZaken(filter: string, n: number): Tk<Record<string, unknown>> {
  return Effect.map(
    list<Zaak>("Zaak", { $filter: filter, $count: "true", $orderby: "Datum desc,Id desc", $select: "Nummer,Soort,Onderwerp,Datum,Afgedaan" }, n, TTL.titleSearch),
    ({ rows, count: c }) => ({
      totaal: c ?? rows.length,
      getoond: rows.length,
      items: rows.map((z) => ({
        Nummer: z.Nummer ?? null,
        Soort: z.Soort ?? null,
        Onderwerp: z.Onderwerp ?? null,
        Afgedaan: z.Afgedaan ?? null,
        datum: day(z.Datum),
      })),
    }),
  );
}

const search = defineTool({
  name: "tk_search",
  title: "Find zaken / documents by title",
  description: "Zaken or documents whose title (onderwerp) contains a word, newest first. Words in the body text: tk_fulltext_search.",
  parameters: Schema.Struct({
    query: str(ONDERWERP, { min: 1 }),
    target: oneOfDefault("What to search", ["zaak", "document"], "zaak"),
    kind: optStr('Exact Soort, e.g. "Brief regering"', { min: 1 }),
    since,
    until,
    top: top(),
  }),
  readOnly: true,
  positional: ["query"],
  handler: Effect.fn("tk.tk_search")(function* ({ query, target, kind, since: s, until: u, top: n }) {
    const inDoc = target === "document";
    const range = yield* fromPure(() => dateRange("Datum", s, u));
    const filter = and(ND, `contains(tolower(Onderwerp),${lower(query)})`, kind && `Soort eq ${lit(kind)}`, ...range);
    return yield* inDoc ? searchDocuments(filter, n) : searchZaken(filter, n);
  }),
});

const documentTool = defineTool({
  name: "tk_document",
  title: "Document metadata",
  description: "Metadata of one document: soort, datum, dossier, ondertekenaars, zaken, bijlagen, `resource` (file URL). Text: tk_text.",
  parameters: Schema.Struct({ document: str("Document number (2026D61434) or GUID", { min: 1 }) }),
  readOnly: true,
  positional: ["document"],
  handler: Effect.fn("tk.tk_document")(function* ({ document }) {
    const q = document.trim();
    if (!isGuid(q) && !DOC_NR.test(q))
      return yield* inputError(
        `"${document}" is not a document number`,
        'Document numbers look like 2026D61434. For a kamerstuk ("37020-XIV nr 87") use tk_text.',
      );
    const { rows } = yield* list<Document>(
      "Document",
      {
        $filter: and(ND, isGuid(q) ? `Id eq ${q}` : `Nummer eq ${lit(q.toUpperCase())}`),
        $select: "Id,Nummer,Soort,Titel,Onderwerp,Datum,Vergaderjaar,Ondernummer,Kamer,ContentType,ContentLength",
        $expand:
          `DocumentActor($filter=${ND};$select=Naam,FractieNaam,Rol),Kamerstukdossier($filter=${ND};$select=Nummer,Toevoeging,Titel),` +
          `Zaak($filter=${ND};$select=Nummer,Soort,Onderwerp),BijlageDocument($filter=${ND};$select=Nummer,Onderwerp)`,
      },
      1,
    );
    const d = rows[0];
    if (!d) return yield* inputError(`document ${document} not found`, "Find document numbers with tk_search (target document).");
    return { ...(toV4Keys(clean(d), DOCUMENT_SHAPE) as Record<string, unknown>), resource: d.ContentType ? resourceUrl(d) : null };
  }),
});

const MAX_DOSSIER_DOCS = 2000;
const DOSSIER_DOCS = 100;
/** Zaken counted per dossier: a bigger one (a begroting with thousands of moties) is cut, with a note. */
const MAX_DOSSIER_ZAKEN = 2000;

function uit(z: Zaak): { uitslag: string | null; datum: string | null } {
  const b = finalBesluit(z.Besluit ?? []);
  return { uitslag: outcome(b?.Soort), datum: day(b?.Agendapunt?.Activiteit?.Datum) };
}

/** Wetsvoorstellen (one row each) and moties/amendementen counted per outcome. */
function dossierZaken(zaken: readonly Zaak[]): {
  wetsvoorstellen: Record<string, unknown>[];
  tel: Record<"Motie" | "Amendement", Record<string, number> | undefined>;
} {
  const wetsvoorstellen: Record<string, unknown>[] = [];
  const tel: Record<"Motie" | "Amendement", Record<string, number> | undefined> = { Motie: undefined, Amendement: undefined };
  for (const z of zaken) {
    if (z.Soort === "Motie" || z.Soort === "Amendement") {
      const t = (tel[z.Soort] ??= { totaal: 0 });
      t.totaal = (t.totaal ?? 0) + 1;
      const k = uit(z).uitslag ?? "geen stemming";
      t[k] = (t[k] ?? 0) + 1;
    } else {
      const u = uit(z);
      wetsvoorstellen.push({
        nummer: z.Nummer ?? null,
        soort: z.Soort ?? null,
        onderwerp: trim(z.Onderwerp),
        gestart: day(z.Datum),
        uitslag: u.uitslag,
        uitslagDatum: u.datum,
        afgedaan: z.Afgedaan ?? null,
      });
    }
  }
  return { wetsvoorstellen, tel };
}

/** A dossier's zaken of some Soorten with the newest vote first (nested $orderby on the single-valued chain works, live 2026-12-17). */
function dossierZaakList(inDossier: string, soorten: string, max: number, orderby?: string): Tk<ListResult<Zaak>> {
  return list<Zaak>(
    "Zaak",
    {
      $filter: and(ND, inDossier, soorten),
      $select: "Nummer,Soort,Onderwerp,Datum,Afgedaan",
      $orderby: orderby,
      $expand:
        `Besluit($filter=${ND} and startswith(Soort,'Stemmen');$orderby=${BESLUIT_ORDER_DESC};` +
        "$select=Soort;$expand=Agendapunt($select=Id;$expand=Activiteit($select=Datum)))",
    },
    max,
  );
}

/** A page of a dossier's documents, newest volgnummer first; documents without one come last, newest first. */
function dossierDocs(inDossier: string, max: number, offset: number | undefined): Tk<ListResult<Document>> {
  return list<Document>(
    "Document",
    {
      $filter: and(ND, inDossier),
      $orderby: "Ondernummer desc,Datum desc,Id",
      $count: "true",
      $skip: offset,
      $select: "Nummer,Ondernummer,Soort,Onderwerp,Datum",
    },
    max,
  );
}

/** Total, how many older ones are left, and the rows. */
function documentPage(docs: ListResult<Document>, offset: number, all: boolean | undefined): Record<string, unknown> {
  const total = docs.count ?? offset + docs.rows.length;
  const meer = Math.max(0, total - offset - docs.rows.length);
  return {
    documentenTotaal: total,
    documentenMeer: meer,
    ...(all && meer ? { let_op: `all geeft max ${MAX_DOSSIER_DOCS} documenten: oudere met offset ${offset + docs.rows.length}` } : {}),
    documenten: docs.rows.map((d) => ({
      nr: d.Ondernummer ?? null,
      soort: d.Soort ?? null,
      onderwerp: trim(d.Onderwerp),
      datum: day(d.Datum),
      document: d.Nummer ?? null,
    })),
  };
}

const dossier = defineTool({
  name: "tk_dossier",
  title: "Kamerstukdossier overview",
  description: "A kamerstukdossier: status, wetsvoorstellen with their deciding vote, moties and amendementen per outcome, documents " + "newest volgnummer first.",
  parameters: Schema.Struct({
    dossier: str('Dossier number[-toevoeging], e.g. "36600-VII"', { min: 1 }),
    all: optBool(`All documents (max ${MAX_DOSSIER_DOCS}) instead of the newest ${DOSSIER_DOCS}`),
    offset: optInt("Skip this many newest documents, to reach older ones", { min: 0 }),
  }),
  readOnly: true,
  positional: ["dossier"],
  handler: Effect.fn("tk.tk_dossier")(function* ({ dossier: ref, all, offset }) {
    const m = DOSSIER.exec(ref.trim());
    if (!m) return yield* inputError(`can't parse dossier "${ref}"`, 'Use the dossier number with optional toevoeging, e.g. "37097" or "36600-VII".');
    const nr = m[1];
    const toev = m[2] ? m[2].toUpperCase() : null;
    function kf(p: string): string {
      return `${p}Nummer eq ${nr} and ${p}Toevoeging ${toev ? `eq ${lit(toev)}` : "eq null"}`;
    }
    const inDossier = `Kamerstukdossier/any(k: ${kf("k/")})`;
    const [ks, docs, wet, bew] = yield* Effect.all(
      [
        list<Kamerstukdossier>("Kamerstukdossier", { $filter: and(ND, kf("")), $select: "Nummer,Toevoeging,Titel,Afgesloten,AantalDocumenten,Kamer" }, 1),
        dossierDocs(inDossier, all ? MAX_DOSSIER_DOCS : DOSSIER_DOCS, offset),
        // wetsvoorstellen and begrotingen: few, always all of them, in the server's order
        dossierZaakList(inDossier, "(Soort eq 'Wetgeving' or Soort eq 'Initiatiefwetgeving' or Soort eq 'Begroting')", Number.POSITIVE_INFINITY, "Nummer"),
        // moties and amendementen can run to thousands: the newest MAX_DOSSIER_ZAKEN, a stable cut
        dossierZaakList(inDossier, "(Soort eq 'Motie' or Soort eq 'Amendement')", MAX_DOSSIER_ZAKEN, "Datum desc,Nummer desc"),
      ],
      { concurrency: "unbounded" },
    );
    if (!ks.rows[0]) return yield* inputError(`dossier ${ref} not found`, "Check the number (and toevoeging, e.g. 36600-VII) with tk_search.");
    const { wetsvoorstellen, tel } = dossierZaken(wet.rows.concat(bew.rows));
    return {
      dossier: toV4Keys(ks.rows[0], DOSSIER_NAV),
      wetsvoorstellen,
      moties: tel.Motie,
      amendementen: tel.Amendement,
      ...(bew.more
        ? {
            opmerking:
              `Dossier heeft meer dan ${MAX_DOSSIER_ZAKEN} moties en amendementen: alleen de nieuwste ${MAX_DOSSIER_ZAKEN} zijn geteld, de aantallen zijn een ondergrens. ` +
              "Beperk met een toevoeging (bijv. 36600-VII) of zoek de moties met tk_motions.",
          }
        : {}),
      ...documentPage(docs, offset ?? 0, all),
    };
  }),
});

interface QuestionFilter {
  open?: boolean;
  party?: string;
  addressedTo?: string;
  since?: string;
  until?: string;
}

/**
 * One lambda for the indiener's person and fractie, so member and party must match the same indiener: with a lambda
 * each, their `Verwijderd` clauses push a query with every filter over the server's 100-node $filter limit.
 */
function indienerClause(party: string | undefined, ids: readonly string[] | undefined): string | undefined {
  if (!party && !ids) return undefined;
  const who = and(ids && idIn("a/Persoon_Id", ids), party && `a/FractieNaam eq ${lit(party)}`);
  return `ZaakActor/any(a: a/Verwijderd eq false and a/Rol eq 'Indiener' and ${who})`;
}

function questionClauses(o: QuestionFilter, ids: readonly string[] | undefined): (string | undefined | false)[] {
  const ANTW = `startswith(d/Soort,'${ANTWOORD}')`;
  return [
    ...dateRange("Datum", o.since, o.until),
    // withdrawn questions are not open either: no answer will come
    o.open && `not Document/any(d: d/Verwijderd eq false and (${ANTW} or d/Soort eq ${lit(INTREKKING)}))`,
    indienerClause(o.party, ids),
    o.addressedTo &&
      `ZaakActor/any(a: a/Verwijderd eq false and a/Rol eq 'Gericht aan' and (contains(tolower(a/Naam),${lower(o.addressedTo)}) or contains(tolower(a/Functie),${lower(o.addressedTo)})))`,
  ];
}

const SCHRIFTELIJK = "Soort eq 'Schriftelijke vragen'";
/**
 * groupBy reads every question of the period: ~2 000–3 100 a year (2019–2025, live 2026-12-18). A page of 250 with
 * its actors and documents takes ~10 s, so the period is split into date chunks paged in parallel, at most
 * MAX_STATS_CHUNKS at a time (the tk throttle's "4-6 parallel GETs"), under the 180 s deadline; more than this many
 * questions is refused before anything is listed.
 */
const MAX_STATS_QUESTIONS = 4000;
const MAX_STATS_CHUNKS = 6;
const STATS_EXPAND =
  `ZaakActor($filter=${ND} and (Rol eq 'Indiener' or Rol eq 'Gericht aan');$select=Naam,FractieNaam,Rol,Functie,Persoon_Id),` +
  `Document($filter=${ND} and (startswith(Soort,'Antwoord') or startswith(Soort,'Mededeling'));$select=Soort,Datum)`;

const STATS_NOTE =
  "dagen = eerste antwoorddocument min GestartOp; open vragen tellen in open en in de mediaan met hun leeftijd: " +
  "mediaanOndergrens true = open vragen kunnen de mediaan nog verhogen; gemDagen alleen beantwoorde; pctBinnen21 en pctMetUitstel " +
  "(mededeling van uitstel) over beantwoorde plus open vragen ouder dan 21 dagen; zonderDagen = zonder datum, buiten de dagen; " +
  "ingetrokken vragen niet meegeteld";
const GROUP_NOTES: Record<GroupBy, string> = {
  gerichtAan:
    "groep = portefeuille uit de functie (minister en staatssecretaris van één ministerie samen; 'minister voor …' eigen rij; " +
    "(vice)minister-president = Algemene Zaken; hernoemde ministeries, zoals Economische Zaken (en Klimaat), zijn aparte rijen); " +
    "een vraag aan meerdere ministeries telt in elk; met addressedTo alleen de ministeries die erop passen",
  fractie: "groep = fractie van de indiener (eerste ondertekenaar), medeindieners niet meegeteld",
  lid: "groep = de indiener (eerste ondertekenaar, per persoon; na een fractiewissel beide fracties), medeindieners niet meegeteld",
};

interface StatsInput extends QuestionFilter {
  groupBy: GroupBy;
  top: number;
}

/** Period of a groupBy call: until (default today) and since (default one year before until). */
function statsPeriod(o: StatsInput, now: number): { s: string; u: string } {
  const u = o.until ?? dayAt(now);
  return { s: o.since ?? addDays(u, -364), u };
}

const questionStatsResult = Effect.fn("tk.questionStatsResult")(function* (o: StatsInput, ids: readonly string[] | undefined): TkFn<Record<string, unknown>> {
  const now = yield* Clock.currentTimeMillis;
  const { s, u } = statsPeriod(o, now);
  const clauses = yield* fromPure(() => questionClauses({ ...o, since: undefined, until: undefined }, ids));
  function filterFor(a: string, b: string): string {
    return and(ND, SCHRIFTELIJK, ...clauses, ...dateRange("Datum", a, b));
  }
  const n = yield* count("Zaak", filterFor(s, u), votesTtl(u, dayAt(now)));
  if (n > MAX_STATS_QUESTIONS)
    return yield* inputError(
      `${n} schriftelijke vragen from ${s} to ${u}: more than groupBy reads at once (max ${MAX_STATS_QUESTIONS})`,
      "Use a shorter period (a year has ~2 000–3 100 questions) or narrow with party, member or addressedTo.",
    );
  const parallel = Math.min(MAX_STATS_CHUNKS, Math.max(1, Math.ceil(n / PAGE)));
  const rows = n
    ? yield* listChunked<Zaak>("Zaak", { $select: "Nummer,Datum", $orderby: "Datum,Id", $expand: STATS_EXPAND }, filterFor, s, u, {
        concurrency: parallel,
        cache: true,
        dateOf: (z) => z.Datum,
        // Questions never settle: an answer can arrive months later and changes the row's answer state, so no 7-day chunks.
        ttlFor: votesTtl,
      })
    : [];
  const st = questionStats(rows, o.groupBy, dayAt(now), { addressedTo: o.addressedTo });
  return {
    van: s,
    tot: u,
    groupBy: o.groupBy,
    vragen: st.vragen,
    ingetrokken: st.ingetrokken,
    groepen: st.groepen.length,
    getoond: Math.min(o.top, st.groepen.length),
    let_op: `${STATS_NOTE}; ${GROUP_NOTES[o.groupBy]}`,
    items: st.groepen.slice(0, o.top),
  };
});

const questions = defineTool({
  name: "tk_questions",
  title: "Schriftelijke vragen and answers",
  description:
    "Schriftelijke vragen newest first, with gericht aan, beantwoord (date, false or 'ingetrokken') and dagenOpen. groupBy: answer times per group " +
    "(default: last year). Who asks most: tk_ranking.",
  parameters: Schema.Struct({
    open: optBool("Only unanswered questions"),
    member: member("Indiener"),
    party: party("Indiener's fractie afkorting"),
    addressedTo: optStr('Minister name or function part, e.g. "financiën"', { min: 1 }),
    groupBy: optOneOf("Stats per group, not rows", GROUP_BY),
    since,
    until,
    top: top(),
  }),
  readOnly: true,
  deadlineSeconds: 180,
  deadlineFor: (o) => (o.groupBy ? 180 : 60),
  handler: Effect.fn("tk.tk_questions")(function* (o) {
    if (o.groupBy && o.open) return yield* inputError("open and groupBy don't combine", "Leave out open: each group row counts its open questions already.");
    const ids = o.member ? yield* personIds(o.member) : undefined;
    if (o.groupBy) return yield* questionStatsResult({ ...o, groupBy: o.groupBy }, ids);
    const clauses = yield* fromPure(() => questionClauses(o, ids));
    const { rows, count: c } = yield* list<Zaak>(
      "Zaak",
      {
        $filter: and(ND, SCHRIFTELIJK, ...clauses),
        $count: "true",
        $orderby: "Datum desc,Id desc",
        $select: "Nummer,Onderwerp,Datum",
        $expand:
          `ZaakActor($filter=${ND} and Rol ne 'Voortouwcommissie';$select=Naam,FractieNaam,Rol,Functie),` +
          `Document($filter=${ND};$select=Nummer,Soort,Datum)`,
      },
      o.top,
    );
    const now = yield* Clock.currentTimeMillis;
    return {
      totaal: c ?? rows.length,
      getoond: rows.length,
      items: rows.map((z) => questionRow(z, now)),
    };
  }),
});

function questionRow(z: Zaak, now: number): Record<string, unknown> {
  const { antwoord, uitstel, ingetrokken } = answerState(z.Document ?? []);
  const unanswered = ingetrokken ? "ingetrokken" : false;
  const indiener: string[] = [];
  const aan: string[] = [];
  for (const a of z.ZaakActor ?? []) {
    if (a.Rol === "Indiener") indiener.push(actorLabel(a));
    else if (a.Rol === "Gericht aan") aan.push(a.Functie ?? a.Naam ?? "?");
  }
  return {
    nummer: z.Nummer ?? null,
    datum: day(z.Datum),
    onderwerp: trim(z.Onderwerp),
    indiener: indiener.join(", "),
    gerichtAan: aan.join(", "),
    beantwoord: antwoord === undefined ? unanswered : (antwoord ?? true),
    uitstelMededeling: uitstel,
    dagenOpen: unanswered === false && antwoord === undefined && z.Datum ? Math.floor((now - Date.parse(z.Datum)) / 864e5) : null,
  };
}

const fulltext = defineTool({
  name: "tk_fulltext_search",
  title: "Full-text search in parliamentary publications",
  description: "BODY TEXT search in Tweede/Eerste Kamer publications since 1995. Read a hit: tk_text with its `lezen`. Titles " + "only: tk_search. Gemeenteblad, Provinciaal blad, Waterschapsblad, Staatscourant: bekendmakingen_search.",
  parameters: Schema.Struct({
    query: optStr('Words and/or "quoted phrases"; all must occur'),
    kind: optOneOf("Publication type; antwoorden = answered Kamervragen, staatsblad = enacted laws", [
      "kamerstuk",
      "handelingen",
      "antwoorden",
      "vragen",
      "agenda",
      "staatsblad",
    ]),
    subrubriek: optStr('Kamerstuk subtype, e.g. "Motie", "Brief"', { min: 1 }),
    chamber: optOneOf("Only this Kamer's publications", ["TK", "EK"]),
    dossier: optStr('Dossier incl. toevoeging, e.g. "37020-XIV"', { min: 1 }),
    since,
    until,
    top: top(25, 250),
    start: optInt("1-based first hit, for paging", { min: 1, max: 9999 }),
    relevance: optBool("Order by relevance, not date"),
    allGovernments: optBool("Also gemeente/provincie, Staatscourant, Staatsblad"),
  }),
  readOnly: true,
  positional: ["query"],
  handler: Effect.fn("tk.tk_fulltext_search")(function* (o) {
    const term = o.query?.trim();
    if (!term && !o.dossier) return yield* inputError("give a query or a dossier", 'E.g. query "mantelzorg" with kind kamerstuk and since 2026-11-01.');
    const r = yield* sruSearch({
      term,
      soort: o.kind,
      subrubriek: o.subrubriek,
      kamer: o.chamber,
      dossier: o.dossier,
      since: o.since,
      until: o.until,
      top: o.top,
      start: o.start,
      relevantie: o.relevance,
      alleOverheden: o.allGovernments,
    });
    return {
      totaal: r.totaal,
      getoond: r.items.length,
      items: r.items.map(({ xml: _xml, ...x }) => x),
    };
  }),
});

/**
 * PDF text as a cacheable value: a scan (no text layer) is a stable fact about the file, stored as `{ scan: true }`.
 * Any other failure (download, a missing reader, a timeout) stays a failure, so it is never stored.
 */
const pdfPublicationText = Effect.fn("tk.pdfPublicationText")(function* (url: string) {
  return yield* fileToText(url, "application/pdf").pipe(
    Effect.catchIf(
      (e): e is NoPdfTextError => e instanceof NoPdfTextError && e.reason === "no-text",
      () => Effect.succeed({ scan: true as const }),
    ),
  );
});

/** Text of an official-publication id found by tk_fulltext_search (kst-, h-tk-, ah-tk-, blg-, stb-, …). */
const publicationText = Effect.fn("tk.publicationText")(function* (id: string): TkFileFn<{ meta: Record<string, unknown>; text: string; bron: string }> {
  const p = yield* publicationUrl(id);
  if (!p) return yield* inputError(`publication ${id} not found`, `Use an id from tk_fulltext_search (e.g. kst-37020-XIV-87, h-tk-20262027-34-5). ${BEKENDMAKINGEN_HINT}`);
  const { lezen: _lezen, xml: _xml, ...meta } = p.meta;
  const cache = yield* Cache;
  if (PDF_URL.test(p.url)) {
    const r = yield* cache.cached({ source: SOURCE_ID, key: `pubpdf:${id}`, ttlSeconds: TTL.publication, staleSeconds: TTL.publicationStale }, pdfPublicationText(p.url));
    if ("scan" in r) return yield* new NoPdfTextError(p.url, "no-text");
    return { meta, text: r.text, bron: r.bron };
  }
  const text = yield* cache.cached({ source: SOURCE_ID, key: `pubtext:${id}`, ttlSeconds: TTL.publication, staleSeconds: TTL.publicationStale }, Effect.map(fetchXmlText(p.url), xmlToText));
  return { meta, text, bron: "officielebekendmakingen" };
});

function isNoPdfText(e: unknown): e is NoPdfTextError {
  return e instanceof NoPdfTextError;
}

function readPublication(q: string, max: number, offset: number | undefined): TkFile<Record<string, unknown>> {
  return publicationText(q).pipe(
    Effect.map((r): Record<string, unknown> => ({ ...r.meta, bron: r.bron, ...textWindow(r.text, max, offset) })),
    Effect.catchIf(isNoPdfText, (err) => Effect.succeed({ id: q, bron: "pdf", melding: err.message, url: err.url, tekst: null })),
  );
}

const readDocument = Effect.fn("tk.readDocument")(function* (q: string, max: number, offset: number | undefined): TkFileFn<Record<string, unknown>> {
  const d = yield* resolveDocument(q);
  const meta = {
    document: d.Nummer ?? null,
    soort: d.Soort ?? null,
    kamerstuk: kamerstukRef(d),
    datum: day(d.Datum),
    onderwerp: trim(d.Onderwerp),
  };
  const bijlagen = (d.BijlageDocument ?? []).map((b) => `${b.Nummer} ${trim(b.Onderwerp) ?? ""}`.trim());
  const extra = bijlagen.length ? { bijlagen } : {};
  const r = yield* Effect.result(documentText(d));
  if (r._tag === "Failure") {
    const err = r.failure;
    if (isNoPdfText(err)) return { ...meta, bron: "pdf", ...extra, melding: `${err.message} ${err.hint}`, url: err.url, tekst: null };
    return yield* Effect.fail(err);
  }
  const t: DocText = r.success;
  const motie = MOTIE.test(d.Soort ?? "") ? motieParts(t.text, t.ondertekenaars ?? [], t.bron === "pdf") : undefined;
  return { ...meta, bron: t.bron, ...(motie ? { motie } : {}), ...extra, ...textWindow(t.text, max, offset) };
});

const text = defineTool({
  name: "tk_text",
  title: "Read a document's text",
  description: "Text of a motie, brief, kamerstuk or rapport; a motie's dictum split out (quote it literally). Cut text: continue " + "at offset = volgende.",
  parameters: Schema.Struct({
    reference: str(`${DOCUMENT_REF}, or tk_fulltext_search id (kst-37020-XIV-87)`, { min: 1 }),
    maxChars: maxChars(20_000),
    offset: optInt("Start at a previous `volgende`", { min: 0 }),
  }),
  readOnly: true,
  positional: ["reference"],
  handler({ reference, maxChars: max, offset }) {
    const q = reference.trim();
    if (BEKENDMAKING_ID.test(q)) return Effect.fail(inputError(`${q} is not a parliamentary document`, BEKENDMAKINGEN_HINT));
    return PUBLICATION_ID.test(q) ? readPublication(q, max, offset) : readDocument(q, max, offset);
  },
});

/** Why a bijlage's text could not be read, as one line (the call itself goes on); a cut-off as clientMessage says it. */
function failureText(e: TkError, now: number): string {
  if (e instanceof ToolInputError) return e.hint ? `${e.message} ${e.hint}` : e.message;
  if (e instanceof UpstreamError) return e.message;
  const secs = Math.max(1, Math.ceil((e.until - now) / 1000));
  return `${e.source} upstream unavailable: cut off after repeated failures, retry in ${secs} s`;
}

function bijlageRow(b: Document, includeText: boolean | undefined, max: number): TkFile<Record<string, unknown>> {
  const base = {
    document: b.Nummer ?? null,
    onderwerp: trim(b.Onderwerp),
    type: b.ContentType ?? null,
    kb: b.ContentLength ? Math.round(b.ContentLength / 1024) : null,
  };
  if (!includeText) return Effect.succeed(base);
  return documentText(b).pipe(
    Effect.map((r) => {
      const cut = r.text.length > max;
      return { ...base, bron: r.bron, tekens: r.text.length, tekst: cut ? `${r.text.slice(0, max)} […]` : r.text, fout: null };
    }),
    Effect.catch((e) => Effect.map(Clock.currentTimeMillis, (now) => ({ ...base, bron: null, tekens: null, tekst: null, fout: failureText(e, now) }))),
  );
}

const attachments = defineTool({
  name: "tk_attachments",
  title: "Bijlagen of a document",
  description: `Bijlagen of a document; includeText reads the first ${MAX_BIJLAGE_TEXTS} (others: tk_text). Unreadable ones get ` + "`fout`.",
  parameters: Schema.Struct({
    reference: str(DOCUMENT_REF, { min: 1 }),
    includeText: optBool("Also extract their text"),
    maxChars: maxChars(8000, "Max characters per bijlage"),
  }),
  readOnly: true,
  positional: ["reference"],
  handler: Effect.fn("tk.tk_attachments")(function* ({ reference, includeText, maxChars: max }) {
    const d = yield* resolveDocument(reference);
    const bs = d.BijlageDocument ?? [];
    // every bijlage read is a download plus extraction: bound the work per call
    const read = includeText && bs.length > MAX_BIJLAGE_TEXTS ? bs.slice(0, MAX_BIJLAGE_TEXTS) : bs;
    const rest = read === bs ? [] : bs.slice(MAX_BIJLAGE_TEXTS);
    const items = yield* Effect.forEach(read, (b) => bijlageRow(b, includeText, max), { concurrency: 3 });
    const hoofddocument = { document: d.Nummer ?? null, soort: d.Soort ?? null, onderwerp: trim(d.Onderwerp) };
    if (!rest.length) return { hoofddocument, aantal: bs.length, bijlagen: items };
    return {
      hoofddocument,
      aantal: bs.length,
      bijlagen: items,
      nietGelezen: rest.map((b) => `${b.Nummer} ${trim(b.Onderwerp) ?? ""}`.trim()),
      let_op: `tekst van de eerste ${MAX_BIJLAGE_TEXTS} bijlagen; lees de andere met tk_text (reference = het documentnummer)`,
    };
  }),
});

export const documentTools: ToolDef[] = [caseTool, search, documentTool, dossier, questions, fulltext, text, attachments];
