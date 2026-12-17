/** Zaken, documents, dossiers, written questions, full-text search and document text. */
import { Clock, Effect, Schema } from "effect";
import { Cache } from "../../../core/cache/cache.ts";
import type { Upstream } from "../../../core/http/upstream.ts";
import { fromPure, inputError, ToolInputError, UpstreamError } from "../../../core/errors.ts";
import { intDefault, oneOfDefault, optBool, optInt, optOneOf, optStr, str } from "../../../core/schema.ts";
import { defineTool, type ToolDef } from "../../../core/tool.ts";
import { actorLabel, finalBesluit, kamerstuk, outcome } from "../analysis.ts";
import { documentText, fetchXmlText, kamerstukRef, resolveDocument, resourceUrl, type DocText } from "../documents.ts";
import type { PdfText } from "../../../core/pdf-text.ts";
import { fileToText, NoPdfTextError } from "../files.ts";
import type { Document, Kamerstukdossier, Zaak } from "../model.ts";
import { clean, dateRange, isGuid, list, lower, ND, SOURCE_ID, trim, truncatedNavs, TTL, type Tk, type TkError } from "../odata.ts";
import { idIn, personIds } from "../persons.ts";
import { day } from "../../../lib/dates.ts";
import { and, lit } from "../../../lib/odata.ts";
import { DOCUMENT_REF, member, ONDERWERP, party, since, top, until } from "../schemas.ts";
import { publicationUrl, sruSearch } from "../sru.ts";
import { motieParts, xmlToText } from "../xml.ts";

const ZAAK_NR = /^\d{4}Z\d+$/i;
const DOC_NR = /^\d{4}D\d+$/i;
const DOSSIER = /^(\d+)(?:-([A-Z0-9]+))?$/i;
const PUBLICATION_ID = /^(kst|h|ah|kv|blg|ag|stb|stcrt)-/i;
const PDF_URL = /\.pdf$/i;
const MOTIE = /^Motie/;
/** tk_attachments with includeText: a brief can carry dozens of bijlagen; read at most this many per call. */
const MAX_BIJLAGE_TEXTS = 10;

/** A tk step that may read a document's own file (PDF/DOCX). */
type TkFile<A> = Effect.Effect<A, TkError, Upstream | Cache | PdfText>;

/** `let_op` for nested $expand lists the server cut at 250 rows (their nextLink is not followed). */
function nestedNote(rows: readonly unknown[]): { let_op?: string } {
  const cut = truncatedNavs(rows);
  return cut.length ? { let_op: `lijst(en) afgekapt op 250 rijen: ${cut.join(", ")}; vraag de rest op met tk_raw` } : {};
}

/** Cut text at `max` chars from `offset`; report what was cut. */
export function textWindow(text: string, max: number, offset = 0): { tekens: number; vanaf?: number; afgekapt: boolean; volgende?: number; tekst: string } {
  const end = offset + max;
  const cut = end < text.length;
  return {
    tekens: text.length,
    ...(offset ? { vanaf: offset } : {}),
    afgekapt: cut,
    ...(cut ? { volgende: end } : {}),
    tekst: text.slice(offset, end),
  };
}

function maxChars(def: number, description = "Max characters returned") {
  return intDefault(description, def, { min: 100, max: 500_000 });
}

const caseTool = defineTool({
  name: "tk_case",
  title: "One zaak with everything around it",
  description: "One zaak by number: soort, status, actors, dossier, documents, besluiten with outcomes, activiteiten. Per-fractie " + "vote: tk_vote.",
  parameters: Schema.Struct({ zaak: str("Zaak number (2026Z26558) or GUID", { min: 1 }) }),
  readOnly: true,
  positional: ["zaak"],
  handler({ zaak }) {
    return Effect.gen(function* () {
      const q = zaak.trim();
      if (!isGuid(q) && !ZAAK_NR.test(q))
        return yield* inputError(`"${zaak}" is not a zaak number`, "Zaak numbers look like 2026Z26558; for 2026D… use tk_document.");
      const { rows } = yield* list<Record<string, unknown>>(
        "Zaak",
        {
          $filter: and(ND, isGuid(q) ? `Id eq ${q}` : `Nummer eq ${lit(q.toUpperCase())}`),
          $select: "Id,Nummer,Soort,Titel,Onderwerp,Status,GestartOp,Afgedaan,Vergaderjaar,Kabinetsappreciatie",
          $expand:
            `ZaakActor($filter=${ND};$select=ActorNaam,ActorFractie,Relatie),Kamerstukdossier($filter=${ND};$select=Nummer,Toevoeging,Titel),` +
            `Document($filter=${ND};$orderby=Datum;$select=DocumentNummer,Soort,Onderwerp,Datum,Volgnummer),` +
            `Besluit($filter=${ND};$select=BesluitSoort,BesluitTekst,StemmingsSoort),` +
            `Activiteit($filter=${ND};$orderby=Datum;$select=Nummer,Soort,Onderwerp,Datum,Status),` +
            `GerelateerdNaar($filter=${ND};$select=Nummer,Soort,Onderwerp),VervangenDoor($filter=${ND};$select=Nummer,Soort,Onderwerp)`,
        },
        1,
      );
      if (!rows[0]) return yield* inputError(`zaak ${zaak} not found`, "Find zaak numbers with tk_search or tk_motions.");
      return { ...(clean(rows[0]) as Record<string, unknown>), ...nestedNote(rows) };
    });
  },
});

function searchDocuments(filter: string, n: number): Tk<Record<string, unknown>> {
  return Effect.map(
    list<Document>(
      "Document",
      {
        $filter: filter,
        $count: "true",
        $orderby: "Datum desc",
        $select: "DocumentNummer,Soort,Onderwerp,Datum,Volgnummer",
        $expand: `Kamerstukdossier($filter=${ND};$select=Nummer,Toevoeging)`,
      },
      n,
    ),
    ({ rows, count: c }) => ({
      totaal: c ?? rows.length,
      getoond: rows.length,
      items: rows.map((d) => ({
        DocumentNummer: d.DocumentNummer ?? null,
        Soort: d.Soort ?? null,
        Onderwerp: d.Onderwerp ?? null,
        datum: day(d.Datum),
        kamerstuk: kamerstuk(d.Kamerstukdossier?.[0], d.Volgnummer),
      })),
    }),
  );
}

function searchZaken(filter: string, n: number): Tk<Record<string, unknown>> {
  return Effect.map(
    list<Zaak>("Zaak", { $filter: filter, $count: "true", $orderby: "GestartOp desc", $select: "Nummer,Soort,Onderwerp,GestartOp,Afgedaan" }, n),
    ({ rows, count: c }) => ({
      totaal: c ?? rows.length,
      getoond: rows.length,
      items: rows.map((z) => ({
        Nummer: z.Nummer ?? null,
        Soort: z.Soort ?? null,
        Onderwerp: z.Onderwerp ?? null,
        Afgedaan: z.Afgedaan ?? null,
        datum: day(z.GestartOp),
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
  handler({ query, target, kind, since: s, until: u, top: n }) {
    return Effect.gen(function* () {
      const inDoc = target === "document";
      const range = yield* fromPure(() => dateRange(inDoc ? "Datum" : "GestartOp", s, u));
      const filter = and(ND, `contains(tolower(Onderwerp),${lower(query)})`, kind && `Soort eq ${lit(kind)}`, ...range);
      return yield* inDoc ? searchDocuments(filter, n) : searchZaken(filter, n);
    });
  },
});

const documentTool = defineTool({
  name: "tk_document",
  title: "Document metadata",
  description: "Metadata of one document: soort, datum, dossier, ondertekenaars, zaken, bijlagen, `resource` (file URL). Text: tk_text.",
  parameters: Schema.Struct({ document: str("Document number (2026D61434) or GUID", { min: 1 }) }),
  readOnly: true,
  positional: ["document"],
  handler({ document }) {
    return Effect.gen(function* () {
      const q = document.trim();
      if (!isGuid(q) && !DOC_NR.test(q))
        return yield* inputError(
          `"${document}" is not a document number`,
          'Document numbers look like 2026D61434. For a kamerstuk ("37020-XIV nr 87") use tk_text.',
        );
      const { rows } = yield* list<Document>(
        "Document",
        {
          $filter: and(ND, isGuid(q) ? `Id eq ${q}` : `DocumentNummer eq ${lit(q.toUpperCase())}`),
          $select: "Id,DocumentNummer,Soort,Titel,Onderwerp,Datum,Vergaderjaar,Volgnummer,Organisatie,ContentType,ContentLength",
          $expand:
            `DocumentActor($filter=${ND};$select=ActorNaam,ActorFractie,Relatie),Kamerstukdossier($filter=${ND};$select=Nummer,Toevoeging,Titel),` +
            `Zaak($filter=${ND};$select=Nummer,Soort,Onderwerp),BijlageDocument($filter=${ND};$select=DocumentNummer,Onderwerp)`,
        },
        1,
      );
      const d = rows[0];
      if (!d) return yield* inputError(`document ${document} not found`, "Find document numbers with tk_search (target document).");
      return { ...(clean(d) as Record<string, unknown>), resource: d.ContentType ? resourceUrl(d) : null };
    });
  },
});

const MAX_DOSSIER_DOCS = 2000;

function uit(z: Zaak): { uitslag: string | null; datum: string | null } {
  const b = finalBesluit(z.Besluit ?? []);
  return { uitslag: outcome(b?.BesluitSoort), datum: day(b?.Agendapunt?.Activiteit?.Datum) };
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
        gestart: day(z.GestartOp),
        uitslag: u.uitslag,
        uitslagDatum: u.datum,
        afgedaan: z.Afgedaan ?? null,
      });
    }
  }
  return { wetsvoorstellen, tel };
}

const dossier = defineTool({
  name: "tk_dossier",
  title: "Kamerstukdossier overview",
  description: "A kamerstukdossier: status, wetsvoorstellen with their deciding vote, moties and amendementen per outcome, documents " + "by volgnummer.",
  parameters: Schema.Struct({
    dossier: str('Dossier number[-toevoeging], e.g. "36600-VII"', { min: 1 }),
    all: optBool(`All documents (max ${MAX_DOSSIER_DOCS})`),
  }),
  readOnly: true,
  positional: ["dossier"],
  handler({ dossier: ref, all }) {
    return Effect.gen(function* () {
      const m = DOSSIER.exec(ref.trim());
      if (!m) return yield* inputError(`can't parse dossier "${ref}"`, 'Use the dossier number with optional toevoeging, e.g. "37097" or "36600-VII".');
      const nr = m[1];
      const toev = m[2] ? m[2].toUpperCase() : null;
      function kf(p: string): string {
        return `${p}Nummer eq ${nr} and ${p}Toevoeging ${toev ? `eq ${lit(toev)}` : "eq null"}`;
      }
      const inDossier = `Kamerstukdossier/any(k: ${kf("k/")})`;
      const [ks, docs, zaken] = yield* Effect.all(
        [
          list<Kamerstukdossier>("Kamerstukdossier", { $filter: and(ND, kf("")), $select: "Nummer,Toevoeging,Titel,Afgesloten,HoogsteVolgnummer,Kamer" }, 1),
          list<Document>(
            "Document",
            { $filter: and(ND, inDossier), $orderby: "Volgnummer", $select: "DocumentNummer,Volgnummer,Soort,Onderwerp,Datum" },
            all ? MAX_DOSSIER_DOCS : 500,
          ),
          list<Zaak>(
            "Zaak",
            {
              $filter: and(
                ND,
                inDossier,
                "(Soort eq 'Wetgeving' or Soort eq 'Initiatiefwetgeving' or Soort eq 'Motie' or Soort eq 'Amendement' or Soort eq 'Begroting')",
              ),
              $select: "Nummer,Soort,Onderwerp,GestartOp,Afgedaan",
              // newest vote first (nested $orderby on the single-valued chain works, live 2026-12-17)
              $expand:
                `Besluit($filter=${ND} and startswith(BesluitSoort,'Stemmen');$orderby=Agendapunt/Activiteit/Datum desc;` +
                "$select=BesluitSoort;$expand=Agendapunt($select=Id;$expand=Activiteit($select=Datum)))",
            },
            Number.POSITIVE_INFINITY,
          ),
        ],
        { concurrency: "unbounded" },
      );
      if (!ks.rows[0]) return yield* inputError(`dossier ${ref} not found`, "Check the number (and toevoeging, e.g. 36600-VII) with tk_search.");
      const { wetsvoorstellen, tel } = dossierZaken(zaken.rows);
      return {
        dossier: ks.rows[0],
        wetsvoorstellen,
        moties: tel.Motie,
        amendementen: tel.Amendement,
        documenten: docs.rows.map((d) => ({
          nr: d.Volgnummer ?? null,
          soort: d.Soort ?? null,
          onderwerp: trim(d.Onderwerp),
          datum: day(d.Datum),
          document: d.DocumentNummer ?? null,
        })),
      };
    });
  },
});

const ANTWOORD = "Antwoord schriftelijke vragen";

interface QuestionFilter {
  open?: boolean;
  party?: string;
  addressedTo?: string;
  since?: string;
  until?: string;
}

function questionClauses(o: QuestionFilter, ids: readonly string[] | undefined): (string | undefined | false)[] {
  const ANTW = `startswith(d/Soort,'${ANTWOORD}')`;
  return [
    ...dateRange("GestartOp", o.since, o.until),
    o.open && `not Document/any(d: d/Verwijderd eq false and ${ANTW})`,
    ids && `ZaakActor/any(a: a/Relatie eq 'Indiener' and ${idIn("a/Persoon_Id", ids)})`,
    o.party && `ZaakActor/any(a: a/Relatie eq 'Indiener' and a/ActorFractie eq ${lit(o.party)})`,
    o.addressedTo &&
      `ZaakActor/any(a: a/Relatie eq 'Gericht aan' and (contains(tolower(a/ActorNaam),${lower(o.addressedTo)}) or contains(tolower(a/Functie),${lower(o.addressedTo)})))`,
  ];
}

const questions = defineTool({
  name: "tk_questions",
  title: "Schriftelijke vragen and answers",
  description: "Schriftelijke vragen newest first, with gericht aan, beantwoord (date or false) and dagenOpen. Who asks most: " + "tk_ranking.",
  parameters: Schema.Struct({
    open: optBool("Only unanswered questions"),
    member: member("Indiener"),
    party: party("Indiener's fractie afkorting"),
    addressedTo: optStr('Minister name or function part, e.g. "financiën"', { min: 1 }),
    since,
    until,
    top: top(),
  }),
  readOnly: true,
  handler(o) {
    return Effect.gen(function* () {
      const ids = o.member ? yield* personIds(o.member) : undefined;
      const clauses = yield* fromPure(() => questionClauses(o, ids));
      const { rows, count: c } = yield* list<Zaak>(
        "Zaak",
        {
          $filter: and(ND, "Soort eq 'Schriftelijke vragen'", ...clauses),
          $count: "true",
          $orderby: "GestartOp desc",
          $select: "Nummer,Onderwerp,GestartOp",
          $expand:
            `ZaakActor($filter=${ND} and Relatie ne 'Voortouwcommissie';$select=ActorNaam,ActorFractie,Relatie,Functie),` +
            `Document($filter=${ND};$select=DocumentNummer,Soort,Datum)`,
        },
        o.top,
      );
      const now = yield* Clock.currentTimeMillis;
      return {
        totaal: c ?? rows.length,
        getoond: rows.length,
        items: rows.map((z) => questionRow(z, now)),
      };
    });
  },
});

/** Answer date (undefined: no answer yet; null: answered, date unknown) and whether uitstel was announced. */
function answerState(docs: readonly Document[]): { antwoord: string | null | undefined; uitstel: boolean } {
  let antwoord: string | null | undefined;
  let uitstel = false;
  for (const d of docs) {
    if (antwoord === undefined && d.Soort?.startsWith(ANTWOORD)) antwoord = day(d.Datum);
    if (d.Soort === "Mededeling (uitstel antwoord)") uitstel = true;
  }
  return { antwoord, uitstel };
}

function questionRow(z: Zaak, now: number): Record<string, unknown> {
  const { antwoord, uitstel } = answerState(z.Document ?? []);
  const indiener: string[] = [];
  const aan: string[] = [];
  for (const a of z.ZaakActor ?? []) {
    if (a.Relatie === "Indiener") indiener.push(actorLabel(a));
    else if (a.Relatie === "Gericht aan") aan.push(a.Functie ?? a.ActorNaam ?? "?");
  }
  return {
    nummer: z.Nummer ?? null,
    datum: day(z.GestartOp),
    onderwerp: trim(z.Onderwerp),
    indiener: indiener.join(", "),
    gerichtAan: aan.join(", "),
    beantwoord: antwoord === undefined ? false : (antwoord ?? true),
    uitstelMededeling: uitstel,
    dagenOpen: antwoord === undefined && z.GestartOp ? Math.floor((now - Date.parse(z.GestartOp)) / 864e5) : null,
  };
}

const fulltext = defineTool({
  name: "tk_fulltext_search",
  title: "Full-text search in parliamentary publications",
  description: "BODY TEXT search in Tweede/Eerste Kamer publications since 1995. Read a hit: tk_text with its `lezen`. Titles " + "only: tk_search.",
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
  handler(o) {
    return Effect.gen(function* () {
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
    });
  },
});

/** Text of an official-publication id found by tk_fulltext_search (kst-, h-tk-, ah-tk-, blg-, stb-, …). */
function publicationText(id: string): TkFile<{ meta: Record<string, unknown>; text: string; bron: string }> {
  return Effect.gen(function* () {
    const p = yield* publicationUrl(id);
    if (!p) return yield* inputError(`publication ${id} not found`, "Use an id from tk_fulltext_search (e.g. kst-37020-XIV-87, h-tk-20262027-34-5).");
    const { lezen: _lezen, xml: _xml, ...meta } = p.meta;
    if (PDF_URL.test(p.url)) {
      const r = yield* fileToText(p.url, "application/pdf");
      return { meta, text: r.text, bron: r.bron };
    }
    const cache = yield* Cache;
    const text = yield* cache.cached({ source: SOURCE_ID, key: `pubtext:${id}`, ttlSeconds: TTL.publication }, Effect.map(fetchXmlText(p.url), xmlToText));
    return { meta, text, bron: "officielebekendmakingen" };
  });
}

function isNoPdfText(e: unknown): e is NoPdfTextError {
  return e instanceof NoPdfTextError;
}

function readPublication(q: string, max: number, offset: number | undefined): TkFile<Record<string, unknown>> {
  return publicationText(q).pipe(
    Effect.map((r): Record<string, unknown> => ({ ...r.meta, bron: r.bron, ...textWindow(r.text, max, offset) })),
    Effect.catchIf(isNoPdfText, (err) => Effect.succeed({ id: q, bron: "pdf", melding: err.message, url: err.url, tekst: null })),
  );
}

function readDocument(q: string, max: number, offset: number | undefined): TkFile<Record<string, unknown>> {
  return Effect.gen(function* () {
    const d = yield* resolveDocument(q);
    const meta = {
      document: d.DocumentNummer ?? null,
      soort: d.Soort ?? null,
      kamerstuk: kamerstukRef(d),
      datum: day(d.Datum),
      onderwerp: trim(d.Onderwerp),
    };
    const bijlagen = (d.BijlageDocument ?? []).map((b) => `${b.DocumentNummer} ${trim(b.Onderwerp) ?? ""}`.trim());
    const extra = bijlagen.length ? { bijlagen } : {};
    const r = yield* Effect.result(documentText(d));
    if (r._tag === "Failure") {
      const err = r.failure;
      if (isNoPdfText(err)) return { ...meta, bron: "pdf", ...extra, melding: `${err.message} ${err.hint}`, url: err.url, tekst: null };
      return yield* Effect.fail(err);
    }
    const t: DocText = r.success;
    const motie = MOTIE.test(d.Soort ?? "") ? motieParts(t.text, t.ondertekenaars) : undefined;
    return { ...meta, bron: t.bron, ...(motie ? { motie } : {}), ...extra, ...textWindow(t.text, max, offset) };
  });
}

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
    document: b.DocumentNummer ?? null,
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
  handler({ reference, includeText, maxChars: max }) {
    return Effect.gen(function* () {
      const d = yield* resolveDocument(reference);
      const bs = d.BijlageDocument ?? [];
      // every bijlage read is a download plus extraction: bound the work per call
      const read = includeText && bs.length > MAX_BIJLAGE_TEXTS ? bs.slice(0, MAX_BIJLAGE_TEXTS) : bs;
      const rest = read === bs ? [] : bs.slice(MAX_BIJLAGE_TEXTS);
      const items = yield* Effect.forEach(read, (b) => bijlageRow(b, includeText, max), { concurrency: 3 });
      const hoofddocument = { document: d.DocumentNummer ?? null, soort: d.Soort ?? null, onderwerp: trim(d.Onderwerp) };
      if (!rest.length) return { hoofddocument, aantal: bs.length, bijlagen: items };
      return {
        hoofddocument,
        aantal: bs.length,
        bijlagen: items,
        nietGelezen: rest.map((b) => `${b.DocumentNummer} ${trim(b.Onderwerp) ?? ""}`.trim()),
        let_op: `tekst van de eerste ${MAX_BIJLAGE_TEXTS} bijlagen; lees de andere met tk_text (reference = het documentnummer)`,
      };
    });
  },
});

export const documentTools: ToolDef[] = [caseTool, search, documentTool, dossier, questions, fulltext, text, attachments];
