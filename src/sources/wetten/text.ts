/**
 * wetten_text: resolve `wet` to one regeling, its version on the peildatum, and that version's parsed toestand.
 *
 * - Name resolution: Juriconnect id or BWB id → alias list → exact name in the index → live `overheidbwb.afkorting=` →
 *   live title. More than one candidate is an answer listing them, never a guess.
 * - The version for the peildatum always comes from one small live SRU request (identifier + geldigheidsdatum, cached
 *   6 h), never from the index: the SRU does not list future-dated versions, so the index can keep a version past its
 *   end for up to 30 days (its next full rebuild). Only when that request fails does the index's version answer, with a
 *   note that it was not verified live.
 * - `opgehaald_op` is when the SRU was last asked: the moment of its answer (kept with the cached value), or for the
 *   index's version the start of the last build or catch-up. A catch-up counts for every row: it asks what
 *   changed since the run before, and no version is stamped `modified` before it takes effect (1 275 records checked,
 *   2026-12-23).
 * - The toestand (one XML per version, immutable) is read from wetten-index.db when stored, else downloaded (25 MiB,
 *   60 s, not through the response cache: it is parsed and stored instead), checked, parsed and stored. Reads of one
 *   version that come in meanwhile share that one download.
 */
import { Clock, Effect } from "effect";
import { AppConfig } from "../../core/config.ts";
import { inputError, type SourceUnavailable, ToolInputError, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import type { ToolFailure, ToolServices } from "../../core/tool.ts";
import { amsterdamIso, dayAt } from "../../lib/dates.ts";
import { boundText, textWindow } from "../../lib/output.ts";
import { findPassages, foldAligned, queryWords } from "../../lib/passages.ts";
import { norm } from "../../lib/text.ts";
import { aliasFor, bwBoekOf } from "./aliases.ts";
import { indexDb } from "./index-db.ts";
import { checkIndex, type IndexNote } from "./indexer.ts";
import { type ArtikelRef, jciUrl, parseArtikelRef, parseWetInput, versionId, type WetInput } from "./refs.ts";
import { NOTE_LATER } from "./search.ts";
import { liveSearch, liveVersion, SOURCE, THROTTLE, uniqueRegelingen } from "./sru.ts";
import { type Artikel, BIJLAGE_PAD, isToestand, parseToestand, namesBijlage, refOf, targetOf, selectArtikel, statusAt, type Toestand } from "./toestand.ts";
import type { BwbVersion } from "./types.ts";

const REPOSITORY_HOST = "repository.officiele-overheidspublicaties.nl";
const TOESTAND_MAX_BYTES = 25 * 1024 * 1024;
const TOESTAND_TIMEOUT_MS = 60_000;
const CANDIDATES = 10;
const TOC_ARTIKELEN = 40;
const MAX_HITS = 20;
const BW_BOEK_PREFIX = /^([1-8]):/;
const WORD = /[\p{L}\p{N}]+/gu;

export interface TextInput {
  wet: string;
  artikel?: string;
  zoekterm?: string;
  peildatum?: string;
  chars: number;
  offset: number;
}

/** The artikel asked for; a dotted number ("3.4", real in the Omgevingswet: "2.1") carries the colon form to suggest. */
interface RefPlan {
  ref: ArtikelRef;
  suggestion?: string;
  /** Not a notation: still looked up as a label of the law ("Model K 1"), and this is the error when it has none. */
  refused?: string;
}

type Resolved = { bwbId: string } | { candidates: BwbVersion[] };

interface Ctx {
  peildatum: string;
  /** A Juriconnect id's `&z=`: read the version as seen on this day. */
  zicht?: string;
  chars: number;
  notes: string[];
}

// ---------- input ----------

function refPlan(artikel: string): RefPlan | ToolInputError {
  const r = parseArtikelRef(artikel);
  if ("ref" in r) return { ref: r.ref };
  // any other text may be a label of this law ("Model K 1", "Overzicht"), which only the law can tell
  if ("error" in r) return artikel.trim() ? { ref: { artikel: artikel.trim() }, refused: r.error } : inputError(r.error);
  const colon = parseArtikelRef(r.suggestion);
  if (!("ref" in colon)) return inputError(`Onbekend artikelformaat '${artikel}'.`, `Bedoel je '${r.suggestion}'?`);
  // never converted: the dotted number is looked up as written, the colon form only suggested
  return { ref: { ...colon.ref, artikel: colon.ref.artikel.replace(":", ".") }, suggestion: r.suggestion };
}

/** `artikel` wins over the artikel inside a Juriconnect id. */
function planOf(wet: WetInput, artikel: string | undefined): RefPlan | ToolInputError | undefined {
  if (artikel !== undefined) return refPlan(artikel);
  return "jci" in wet && wet.jci.ref ? { ref: wet.jci.ref } : undefined;
}

/**
 * BW boeken number their artikelen without the boek ("Artikel 162" in boek 6), while citations and some Juriconnect ids
 * say "6:162": the boek prefix is dropped for the boek it names. Any other law keeps the number as written.
 */
function localPlan(plan: RefPlan | undefined, bwbId: string): RefPlan | undefined {
  const boek = bwBoekOf(bwbId);
  if (!plan || !boek || !plan.ref.artikel.startsWith(`${boek}:`)) return plan;
  return { ...plan, ref: { ...plan.ref, artikel: plan.ref.artikel.slice(boek.length + 1) } };
}

// ---------- which regeling ----------

/** Fixed aliases; "BW" with an artikel "6:162" is boek 6. */
function aliasOf(name: string, boek: string | undefined, ref: ArtikelRef | undefined): string | undefined {
  if (boek) return aliasFor(`bw boek ${boek}`);
  const direct = aliasFor(name);
  if (direct) return direct;
  const prefix = BW_BOEK_PREFIX.exec(ref?.artikel ?? "");
  return norm(name) === "bw" && prefix ? aliasFor(`bw boek ${prefix[1]}`) : undefined;
}

function isNamed(v: BwbVersion, want: string): boolean {
  return norm(v.titel) === want || norm(v.citeertitel ?? "") === want || norm(v.afkorting ?? "") === want;
}

function oneOrMany(vs: readonly BwbVersion[]): Resolved | undefined {
  const u = uniqueRegelingen(vs);
  if (u.length === 0) return undefined;
  return u.length === 1 && u[0] ? { bwbId: u[0].bwbId } : { candidates: u.slice(0, CANDIDATES) };
}

const fromIndex = Effect.fn("wetten.nameFromIndex")(function* (name: string, peildatum: string) {
  const rows = yield* (yield* indexDb()).search({ query: name, peildatum, max: CANDIDATES });
  const want = norm(name);
  return oneOrMany(rows.filter((v) => isNamed(v, want)));
});

const fromLive = Effect.fn("wetten.nameFromLive")(function* (name: string, peildatum: string): Effect.fn.Return<Resolved, ToolFailure, ToolServices> {
  const byAfkorting = oneOrMany(yield* liveSearch({ afkorting: name, peildatum, max: CANDIDATES }));
  if (byAfkorting) return byAfkorting;
  const byTitle = yield* liveSearch({ query: name, peildatum, max: CANDIDATES });
  const want = norm(name);
  const found = oneOrMany(byTitle.filter((v) => norm(v.titel) === want)) ?? oneOrMany(byTitle);
  if (found) return found;
  return yield* inputError(`Geen regeling gevonden voor '${name}' op ${peildatum}.`, "Zoek eerst met wetten_search en geef de bwb_id als wet.");
});

const resolveWet = Effect.fn("wetten.resolveWet")(function* (wet: WetInput, ref: ArtikelRef | undefined, peildatum: string, note: IndexNote): Effect.fn.Return<Resolved, ToolFailure, ToolServices> {
  if ("bwbId" in wet) return { bwbId: wet.bwbId };
  if ("jci" in wet) return { bwbId: wet.jci.bwbId };
  const alias = aliasOf(wet.name, wet.boek, ref);
  if (alias) return { bwbId: alias };
  const indexed = note === "ready" ? yield* fromIndex(wet.name, peildatum) : undefined;
  return indexed ?? (yield* fromLive(wet.name, peildatum));
});

// ---------- which version, which text ----------

/** A version with the moment its source was last asked (epoch ms); null when the index does not know. */
interface Checked {
  version: BwbVersion | undefined;
  checkedAt: number | null;
}

const indexVersion = Effect.fn("wetten.indexVersion")(function* (bwbId: string, ctx: Ctx, e: UpstreamError | SourceUnavailable): Effect.fn.Return<Checked, UpstreamError | SourceUnavailable, ToolServices> {
  const db = yield* indexDb();
  // the state before the row: a run that ends in between then makes the row look older than it is, never newer
  const index = yield* db.state();
  const version = yield* db.byBwbId(bwbId, ctx.peildatum);
  if (!version) return yield* e;
  // both are the start of a run: never later than the SRU's real answer
  const checkedAt = index.caughtUpAt ?? index.builtAt;
  const from = checkedAt === null ? "" : ` van ${amsterdamIso(checkedAt)}`;
  ctx.notes.push(`versie niet live te controleren (SRU onbereikbaar): versie uit de lokale index${from}, mogelijk verouderd`);
  return { version, checkedAt };
});

/**
 * During an SRU outage the response cache's stale fallback (up to 30 days for this TTL class) answers first, with the
 * runner's stale note; the index version only answers when no stored response exists either.
 */
const checkedVersion = Effect.fn("wetten.checkedVersion")(function* (bwbId: string, ctx: Ctx, zicht: string | undefined): Effect.fn.Return<Checked, ToolFailure, ToolServices> {
  return yield* liveVersion(bwbId, ctx.peildatum, zicht).pipe(
    Effect.map(({ version, checkedAt }): Checked => ({ version, checkedAt })),
    Effect.catchTags({ UpstreamError: (e) => indexVersion(bwbId, ctx, e), SourceUnavailable: (e) => indexVersion(bwbId, ctx, e) }),
  );
});

/** The version as seen on the id's `z`; without one there, the current reading, and whichever differs is said. */
const versionFor = Effect.fn("wetten.versionFor")(function* (bwbId: string, ctx: Ctx): Effect.fn.Return<Checked, ToolFailure, ToolServices> {
  const asked = yield* checkedVersion(bwbId, ctx, ctx.zicht);
  if (ctx.zicht === undefined) return asked;
  const found = asked.version ? asked : yield* checkedVersion(bwbId, ctx, undefined);
  const v = found.version;
  if (v && v.zichtVanaf > ctx.zicht) ctx.notes.push(`de versie zoals zichtbaar op ${ctx.zicht} is niet gevonden: dit is versie ${versionId(v.xmlUrl) ?? v.geldigVanaf}, zichtbaar vanaf ${v.zichtVanaf}`);
  return found;
});

function notToestand(url: string, message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 200, message, url, reason: "status" });
}

const download = Effect.fn("wetten.downloadToestand")(function* (url: string): Effect.fn.Return<string, UpstreamError | SourceUnavailable, Upstream> {
  // the URL comes from an SRU record: only the repository's own host is fetched
  if (URL.parse(url)?.hostname !== REPOSITORY_HOST) return yield* new UpstreamError({ source: SOURCE, status: 0, message: `Onverwachte toestand-URL: ${url}`, url, reason: "refused" });
  const xml = yield* (yield* Upstream).text({ source: SOURCE, url, throttle: THROTTLE, headers: { accept: "application/xml" }, maxBytes: TOESTAND_MAX_BYTES, timeoutMs: TOESTAND_TIMEOUT_MS });
  // a maintenance page or a cut-off body answers 200 too: never parsed, never stored
  if (!isToestand(xml)) return yield* notToestand(url, "De repository gaf geen BWB-toestand terug (onderhoudspagina of afgebroken XML)");
  return xml;
});

const fetchToestand = Effect.fn("wetten.fetchToestand")(function* (v: BwbVersion, peildatum: string): Effect.fn.Return<Toestand, UpstreamError | SourceUnavailable, ToolServices> {
  const t = parseToestand(yield* download(v.xmlUrl), peildatum);
  yield* (yield* indexDb()).putLaw(v, t);
  return t;
});

/**
 * One download, parse and store per version for all calls that need it at once. Ttl 0: only the load is shared, the
 * parsed law is not kept. The key needs no peildatum: it only decides the artikelen's stored status, which every read
 * computes again (`statusAt`).
 */
const sharedToestand = Effect.fn("wetten.sharedToestand")(function* (v: BwbVersion, peildatum: string): Effect.fn.Return<Toestand, UpstreamError | SourceUnavailable, ToolServices> {
  return yield* (yield* Memo).get(`wetten:toestand:${v.xmlUrl}`, 0, fetchToestand(v, peildatum));
});

/**
 * Stored per version. The stored artikel `status` is not trusted for "nog niet in werking": `artikelRow` computes it
 * from `inwerking` and the read's peildatum (`statusAt`), so rows stored by older versions need no rebuild.
 */
const loadToestand = Effect.fn("wetten.loadToestand")(function* (v: BwbVersion, peildatum: string): Effect.fn.Return<Toestand, UpstreamError | SourceUnavailable, ToolServices> {
  const db = yield* indexDb();
  const stored = yield* db.getLaw(v.bwbId, v.xmlUrl);
  if (stored) return stored;
  return yield* sharedToestand(v, peildatum);
});

// ---------- output ----------

/**
 * One stored artikel as a one-artikel Toestand: `oneArtikel` and `regeling` need only that row and the citeertitel.
 * Undefined (read the whole law) when the law or the number is not stored: the number's suggestions come from all of them.
 */
const storedOne = Effect.fn("wetten.storedArtikel")(function* (v: BwbVersion, plan: RefPlan | undefined): Effect.fn.Return<Toestand | undefined, never, ToolServices> {
  // a bijlage's artikel is looked up in the whole law: the row by number alone is the law's own
  if (!plan || plan.ref.bijlage) return undefined;
  const one = yield* (yield* indexDb()).getArtikel(v.bwbId, v.xmlUrl, plan.ref.artikel);
  if (!one) return undefined;
  return one.citeertitel ? { citeertitel: one.citeertitel, artikelen: [one.artikel] } : { artikelen: [one.artikel] };
});

function artikelRow(v: BwbVersion, a: Artikel, tekst: string, offset: number, chars: number, ctx: Ctx): Record<string, unknown> {
  const window = textWindow(tekst, chars, offset);
  return {
    artikel: refOf(a),
    titel: a.kop ?? null,
    pad: a.pad,
    status: statusAt(a, ctx.peildatum),
    in_werking_sinds: a.inWerking ?? null,
    gewijzigd_bij: a.bron ?? null,
    url: jciUrl(v, targetOf(a)),
    ...(offset ? { vanaf: offset } : {}),
    tekst: window.tekst,
    ...(window.afgekapt ? { ingekort: true, volgende: window.volgende } : {}),
  };
}

function refLabel(ref: ArtikelRef): string {
  return `${ref.bijlage ? `${ref.bijlage} artikel ` : ""}${ref.artikel}${ref.lid ? ` lid ${ref.lid}` : ""}${ref.onderdeel ? ` sub ${ref.onderdeel}` : ""}`;
}

function oneArtikel(v: BwbVersion, t: Toestand, plan: RefPlan, offset: number, ctx: Ctx): Record<string, unknown> | ToolInputError {
  const sel = selectArtikel(t, plan.ref);
  if ("artikel" in sel) {
    if (sel.buiten) ctx.notes.push(`Artikel ${plan.ref.artikel} staat in ${sel.buiten}, niet in de wet zelf.`);
    if (offset && offset >= sel.tekst.length) ctx.notes.push(`offset ${offset} ligt voorbij het einde van de tekst (${sel.tekst.length} tekens).`);
    return { artikelen: [artikelRow(v, sel.artikel, sel.tekst, offset, ctx.chars, ctx)] };
  }
  if (plan.refused && !namesBijlage(t, plan.ref)) return inputError(plan.refused);
  if (plan.suggestion) return inputError(`Artikel '${refLabel(plan.ref)}' staat niet in ${v.titel}.`, `Bedoel je '${plan.suggestion}'? Een dubbele punt scheidt hoofdstuk en artikel (3:4).`);
  const near = sel.suggestions.length > 0 ? ` Dichtstbij: ${sel.suggestions.join(", ")}.` : "";
  ctx.notes.push(`Artikel ${refLabel(plan.ref)} niet gevonden in deze versie (${v.geldigVanaf}).${near}`);
  return { artikelen: [], suggesties: sel.suggestions };
}

/** Where a hit's text starts: at the top, or around the first word when that lies past what `chars` shows. */
function hitStart(tekst: string, words: readonly string[], chars: number): number {
  const first = words[0];
  if (first === undefined || tekst.length <= chars) return 0;
  // where all words stand close together, else the first one
  const from = findPassages(tekst, words, 1).passages[0]?.offset ?? 0;
  const at = foldAligned(tekst).indexOf(first, from);
  // never so late that less than `chars` is left
  return at + first.length <= chars ? 0 : Math.min(at - Math.floor(chars / 4), tekst.length - chars);
}

/** Rows for every hit until `chars` is spent across them; what did not fit is counted in a note. */
function hitRows(v: BwbVersion, hits: readonly Artikel[], zoekterm: string, ctx: Ctx): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  let left = ctx.chars;
  const words = queryWords(zoekterm);
  for (const a of hits.slice(0, MAX_HITS)) {
    if (left <= 0) break;
    const start = hitStart(a.tekst, words, left);
    rows.push(artikelRow(v, a, a.tekst, start, left, ctx));
    left -= a.tekst.length - start;
  }
  if (rows.length < hits.length) ctx.notes.push(`${hits.length} artikelen gevonden, ${rows.length} getoond: verfijn de zoekterm of verhoog chars`);
  return rows;
}

/** Without FTS storage (cache disabled) the parsed artikelen are searched in memory: every word, as a prefix. */
function searchInMemory(t: Toestand, zoekterm: string): Artikel[] {
  const words = zoekterm.toLowerCase().match(WORD) ?? [];
  const res = words.map((w) => new RegExp(`(?:^|[^\\p{L}\\p{N}])${w}`, "u"));
  return t.artikelen.filter((a) => {
    const hay = `${a.kop ?? ""} ${a.tekst}`.toLowerCase();
    return res.every((re) => re.test(hay));
  });
}

const matching = Effect.fn("wetten.matchingArtikelen")(function* (v: BwbVersion, t: Toestand, zoekterm: string, indexed: boolean, ctx: Ctx) {
  const db = yield* indexDb();
  const hits = indexed ? yield* db.searchArtikelen(v.bwbId, v.xmlUrl, zoekterm) : searchInMemory(t, zoekterm);
  if (hits.length === 0) ctx.notes.push(`Geen artikelen of bijlagen met alle woorden '${zoekterm}' in deze versie.`);
  return { artikelen: hitRows(v, hits, zoekterm, ctx) };
});

/**
 * The start of the whole text, cut at `chars`. Artikelen are joined only until the text is past the cap (one artikel
 * over at most), so a law of thousands of artikelen is not joined whole to keep a few thousand characters.
 */
export function beginOf(artikelen: readonly Artikel[], chars: number): { text: string; truncated: boolean } {
  const parts: string[] = [];
  let length = 0;
  for (const a of artikelen) {
    const part = `${a.label}\n${a.tekst}`;
    parts.push(part);
    length += part.length + (parts.length > 1 ? 2 : 0);
    if (length > chars) break;
  }
  return boundText(parts.join("\n\n"), chars);
}

function tocRow(a: Artikel): Record<string, unknown> {
  return { artikel: refOf(a), titel: a.kop ?? null, pad: a.pad };
}

/** The first artikelen, then every bijlage with text of its own (read one by its label). */
function contents(t: Toestand, ctx: Ctx): Record<string, unknown> {
  const artikelen = t.artikelen.filter((a) => a.pad !== BIJLAGE_PAD);
  const bijlagen = t.artikelen.filter((a) => a.pad === BIJLAGE_PAD);
  const inhoud = [...artikelen.slice(0, TOC_ARTIKELEN), ...bijlagen.slice(0, TOC_ARTIKELEN)].map(tocRow);
  if (artikelen.length > TOC_ARTIKELEN) ctx.notes.push(`inhoud: de eerste ${TOC_ARTIKELEN} van ${artikelen.length} artikelen; vraag een artikel of gebruik zoekterm`);
  if (bijlagen.length > TOC_ARTIKELEN) ctx.notes.push(`inhoud: de eerste ${TOC_ARTIKELEN} van ${bijlagen.length} bijlagen`);
  const begin = beginOf(t.artikelen, ctx.chars);
  return { artikelen_totaal: artikelen.length, inhoud, begin: begin.text, ...(begin.truncated ? { ingekort: true } : {}) };
}

const body = Effect.fn("wetten.textBody")(function* (v: BwbVersion, t: Toestand, input: TextInput, plan: RefPlan | undefined, indexed: boolean, ctx: Ctx): Effect.fn.Return<Record<string, unknown>, ToolInputError, ToolServices> {
  if (plan) {
    const one = oneArtikel(v, t, plan, input.offset, ctx);
    return one instanceof ToolInputError ? yield* one : one;
  }
  if (input.zoekterm) return yield* matching(v, t, input.zoekterm, indexed, ctx);
  return contents(t, ctx);
});

function opgehaaldOp(checkedAt: number | null): string | null {
  return checkedAt === null ? null : amsterdamIso(checkedAt);
}

function regeling(v: BwbVersion, t: Toestand, peildatum: string, checkedAt: number | null): Record<string, unknown> {
  return {
    bwb_id: v.bwbId,
    regeling: t.citeertitel ?? v.titel,
    type: v.type,
    peildatum,
    versie: versionId(v.xmlUrl) ?? null,
    versie_geldig_vanaf: v.geldigVanaf,
    versie_geldig_tot: v.geldigTot,
    opgehaald_op: opgehaaldOp(checkedAt),
    xml_url: v.xmlUrl,
  };
}

function candidatesAnswer(input: TextInput, vs: readonly BwbVersion[], ctx: Ctx): Record<string, unknown> {
  return {
    wet: input.wet,
    peildatum: ctx.peildatum,
    kandidaten: vs.map((v) => ({ bwb_id: v.bwbId, titel: v.titel, type: v.type, url: jciUrl(v) })),
    let: [`Meerdere regelingen passen bij '${input.wet}': geef de bwb_id van de bedoelde als wet.`],
  };
}

function withNotes(out: Record<string, unknown>, notes: readonly string[]): Record<string, unknown> {
  return notes.length > 0 ? { ...out, let: notes } : out;
}

/** What the call reads. An id's `&z=` belongs to its `&g=`: another peildatum asks for another version. */
function contextOf(wet: WetInput, input: TextInput, today: string): Ctx {
  // a Juriconnect id's &g= names the version it cites: the default when no peildatum is given
  const jci = "jci" in wet ? wet.jci : undefined;
  const peildatum = input.peildatum ?? jci?.peildatum ?? today;
  const ctx: Ctx = { peildatum, chars: input.chars, notes: [] };
  if (jci?.zichtdatum && peildatum === jci.peildatum) ctx.zicht = jci.zichtdatum;
  if (jci?.ongeldig) ctx.notes.push(`${jci.ongeldig.join(" en ")} in de id: geen bestaande datum (YYYY-MM-DD), genegeerd`);
  return ctx;
}

export const readLaw = Effect.fn("wetten.readLaw")(function* (input: TextInput): Effect.fn.Return<Record<string, unknown>, ToolFailure, ToolServices> {
  const today = dayAt(yield* Clock.currentTimeMillis);
  const wet = parseWetInput(input.wet);
  const ctx = contextOf(wet, input, today);
  const plan = planOf(wet, input.artikel);
  if (plan instanceof ToolInputError) return yield* plan;
  // an artikel from the Juriconnect id counts too
  if (plan && input.zoekterm) ctx.notes.push("artikel en zoekterm samen gegeven: artikel gebruikt, zoekterm genegeerd");
  if (!plan && input.offset) ctx.notes.push("offset geldt alleen met artikel: genegeerd");
  const { note, state } = yield* checkIndex();
  if ((yield* AppConfig).cacheDisabled) ctx.notes.push("cache uitgeschakeld (CACHE_DISABLED): tekst live opgehaald en niet bewaard");
  const resolved = yield* resolveWet(wet, plan?.ref, ctx.peildatum, note);
  if ("candidates" in resolved) return candidatesAnswer(input, resolved.candidates, ctx);
  const { version: v, checkedAt } = yield* versionFor(resolved.bwbId, ctx);
  if (v && ctx.peildatum > today) ctx.notes.push(NOTE_LATER);
  if (!v) return withNotes({ bwb_id: resolved.bwbId, peildatum: ctx.peildatum, opgehaald_op: opgehaaldOp(checkedAt), artikelen: [] }, [`Geen versie van ${resolved.bwbId} geldig op ${ctx.peildatum} (nog niet of niet meer in werking).`, ...ctx.notes]);
  const local = localPlan(plan, v.bwbId);
  const t = (yield* storedOne(v, local)) ?? (yield* loadToestand(v, ctx.peildatum));
  const out = yield* body(v, t, input, local, state?.available === true, ctx);
  return withNotes({ ...regeling(v, t, ctx.peildatum, checkedAt), ...out }, ctx.notes);
});
