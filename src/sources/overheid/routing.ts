/**
 * Routing a data need over the curated registry (bronnen.ts): keyword scoring, closed-data flags, which registry
 * source a catalog hit belongs to, and next-step advice that names tools (overheid_*, or the sibling sources'
 * cbs_*, politie_*, tk_*, rechtspraak_* tools).
 */
import type { Config, SourceEnvName } from "../../core/config.ts";
import { everyRequired, keyInfos, keyNeeded, keyState, missingKeys, missingOneOf, oneOfMet, shownTools, sourceUsable, usableTools, type KeyedSource, type KeyNeed, type KeyState } from "../../core/keys.ts";
import { BRON_BY_ID, BRON_INDEX, BRONNEN, NIET_OPEN, OVERSTROMING, type Bron, type KaartOnderwerp } from "./bronnen.ts";
import type { Toegang } from "./access.ts";
import type { Hit } from "./catalog.ts";
import { MAP_ITSELF, topicOnly } from "./kaartzoek.ts";
import type { PdokHit } from "./pdok-match.ts";
import { phraseText, sameWord, terms, tokMatch, YEAR } from "./text.ts";

export interface Match {
  bron: Bron;
  score: number;
  op: string[];
  /** The first map topic of the source that the question names. */
  kaart?: KaartOnderwerp;
  /** For the map source: the question's words that can be searched for, without the place. */
  zoek?: readonly string[];
}

/** A match with what orders equal scores and weighs catalog points; none of this is in the answer. */
export interface Routed extends Match {
  /** Points from words that are not general (`PLACE_WORDS`, `DECISION_WORDS`): the first tie-break, and what lets catalog hits add fully. */
  eigen: number;
  /** `eigen` from the words that are not of a map topic the question names: two of them put the map below this source. */
  buiten: number;
  /** The best single phrase or word: the second tie-break. */
  sterkste: number;
  /** Where the question first names something not general, as an offset in its phrase text (Infinity when nowhere): the third tie-break. */
  positie: number;
}

// Words that also occur in questions for other sources. Both groups only lose a tie, so "omgevingsvergunning voor
// laadpalen" is about the charging points. The words that say where or who give a source at most MAX_PLACE_SCORE
// together: "gebouwen op dit adres in de gemeente" names a place, not three topics.
const PLACE_WORDS = new Set(
  (
    "gemeente gemeenten provincie provincies wijk wijken buurt buurten inwoner inwoners inhabitant inhabitants resident residents " +
    "adres adressen address addresses postcode buurtcode pand panden gebouw gebouwen building buildings"
  ).split(" "),
);
const MAX_PLACE_SCORE = 2;
// Decisions and references say what is asked for, so they add up in full: "besluit over de omgevingsvergunning" is twice
// about publications.
const DECISION_WORDS = new Set(
  (
    "vergunning vergunningen omgevingsvergunning omgevingsvergunningen bouwvergunning bouwvergunningen permit permits " +
    "besluit besluiten regeling regelingen publicatie publicaties artikel artikelen nevenfuncties"
  ).split(" "),
);

/** A word of the question and the forms it matches as: itself first, then the parts of a hyphenated word. */
interface Word {
  word: string;
  parts: string[];
}

/** "woo-besluiten" also matches as "woo" and "besluiten", and stays one word. */
function toWord(word: string): Word {
  const parts = word.includes("-") ? [word, ...word.split("-").filter((p) => p.length > 1)] : [word];
  return { word, parts };
}

/** The question as matched against keywords: phrase text and tokens to see whether a keyword occurs, words to score. */
interface Question {
  text: string;
  tokens: ReadonlySet<string>;
  words: readonly Word[];
}

function hasKeyword(q: Pick<Question, "text" | "tokens">, k: string): boolean {
  return k.includes(" ") ? q.text.includes(` ${k} `) : q.tokens.has(k);
}

/** The source's keywords that do not count for this question. */
function switchedOff(b: Bron, q: Question): ReadonlySet<string> {
  const has = (k: string) => hasKeyword(q, k);
  const rules = (b.tellenNiet ?? []).filter((r) => !r.behalve?.some(has) && (r.bij?.some(has) || (r.zonder && !r.zonder.some(has))));
  return new Set(rules.flatMap((r) => r.trefwoorden));
}

/** What counts once in a source's score: a phrase of the question, or one word of it with its best keyword. */
interface Counted {
  keyword: string;
  score: number;
  /** Says where or who (`PLACE_WORDS`): capped. */
  place: boolean;
  /** Its points in `eigen`: none for a place or decision word. */
  eigen: number;
  /** Offset in the phrase text. */
  at: number;
  /** The words of the question it took. */
  woorden: readonly string[];
  /** Its points in `buiten`: a decision word weighs the same in singular and plural ("besluiten"). */
  buiten: number;
}

/** A source's keywords that count for this question. `loose` match by prefix and stem too, `whole` only as written. */
interface Keywords {
  loose: readonly string[];
  whole: readonly string[];
}

function sameAsAny(word: string, others: ReadonlySet<string>): boolean {
  return [...others].some((o) => sameWord(word, o));
}

/** The one keyword a word counts with: 2 exact, 1 stem. A source with more spellings of it does not score higher. */
function bestKeyword(q: Question, { word, parts }: Word, keywords: Keywords): Counted | undefined {
  let best: Counted | undefined;
  for (const part of parts) {
    const exact = keywords.loose.includes(part) || keywords.whole.includes(part);
    const keyword = exact ? part : keywords.loose.find((k) => tokMatch(part, k) === 1);
    if (!keyword) continue;
    const score = exact ? 2 : 1;
    if (score <= (best?.score ?? 0)) continue;
    const place = PLACE_WORDS.has(part);
    const decision = DECISION_WORDS.has(part);
    const buiten = decision ? 2 : score;
    best = { keyword, score, place, eigen: place || decision ? 0 : score, at: q.text.indexOf(` ${word} `), woorden: [word], buiten };
  }
  return best;
}

/** Counts a hit, unless its keyword is another spelling of one already counted: then the higher of the two stays. */
function addHit(hits: Counted[], hit: Counted): void {
  const i = hits.findIndex((h) => sameWord(h.keyword, hit.keyword));
  const seen = hits[i];
  if (!seen) hits.push(hit);
  else if (hit.score > seen.score) hits[i] = hit;
}

function wordHits(q: Question, words: readonly Word[], keywords: Keywords): Counted[] {
  const hits: Counted[] = [];
  for (const w of words) {
    const hit = bestKeyword(q, w, keywords);
    if (hit) addHit(hits, hit);
  }
  return hits;
}

/**
 * The phrases of the question, longest first. A phrase takes its words, so they do not count again beside it, and one
 * that shares a word with a phrase already taken, or lies inside it (its words may all be stopwords), is skipped. It is
 * worth 3, or what its words would give apart when that is more ("court rulings": 2 + 2), so a phrase never lowers a
 * source. A phrase of stopwords only ("open data") says that data is asked for, not what about: it weighs as one word,
 * and gives way to a source the subject names. It still says more than a place or decision word does.
 */
function phraseHits(q: Question, phrases: readonly string[], keywords: Keywords): { hits: Counted[]; taken: ReadonlySet<string> } {
  const hits: Counted[] = [];
  const taken = new Set<string>();
  const found = phrases.filter((k) => hasKeyword(q, k)).sort((a, b) => b.split(" ").length - a.split(" ").length);
  for (const keyword of found) {
    const inPhrase = new Set(keyword.split(" "));
    const content = q.words.filter((w) => inPhrase.has(w.word));
    if (content.some((w) => sameAsAny(w.word, taken)) || hits.some((h) => ` ${h.keyword} `.includes(` ${keyword} `))) continue;
    for (const w of content) taken.add(w.word);
    const apart = wordHits(q, content, keywords).reduce((sum, h) => sum + h.score, 0);
    const score = content.length ? Math.max(3, apart) : 2;
    hits.push({ keyword, score, place: false, eigen: content.length ? score : 1, at: q.text.indexOf(` ${keyword} `), woorden: content.map((w) => w.word), buiten: score });
  }
  return { hits, taken };
}

/** The phrases and words that count for this source, each word of the question at most once. */
function countedHits(b: Bron, q: Question, off: ReadonlySet<string>): Counted[] {
  const loose = b.trefwoorden.filter((k) => !off.has(k));
  const whole = (b.heleWoorden ?? []).filter((k) => !off.has(k));
  const single: Keywords = { loose: loose.filter((k) => !k.includes(" ")), whole: whole.filter((k) => !k.includes(" ")) };
  const phrases = [...loose, ...whole].filter((k) => k.includes(" "));
  const { hits, taken } = phraseHits(q, phrases, single);
  const rest = q.words.filter((w) => !sameAsAny(w.word, taken));
  return [...hits, ...wordHits(q, rest, single)];
}

/**
 * The map topic the question names, matched against the question itself and not against `op`, which holds one keyword
 * per word. Table order is narrow to broad: more words of a wider topic must not beat a narrower one.
 */
function mapTopic(b: Bron, q: Question, off: ReadonlySet<string>): KaartOnderwerp | undefined {
  return b.onderwerpen?.find((o) => isNamed(o, q, off));
}

const MAP_ENTRY = "kaartlagen";
/** Say that a map is meant, once one of its topics is named: "volgens de landelijke kaart" is no other subject. */
const MAP_ITSELF_TOO = ["kaart", "kaarten", "map", "maps"];

function isNamed(o: KaartOnderwerp, q: Question, off: ReadonlySet<string>): boolean {
  return o.woorden.some((k) => !off.has(k) && hasKeyword(q, k));
}

/** The words of the question that are about the map: its topics' keywords and what goes with them. */
function mapWords(q: Question): ReadonlySet<string> {
  const entry = BRON_BY_ID.get(MAP_ENTRY);
  if (!entry) return new Set();
  const off = switchedOff(entry, q);
  const named = (entry.onderwerpen ?? []).filter((o) => isNamed(o, q, off));
  const own = (entry.heleWoorden ?? []).filter((k) => !off.has(k));
  const found = [...own, ...named.flatMap((o) => o.samen ?? [])].filter((k) => hasKeyword(q, k));
  return new Set(found.length ? [...found.flatMap((k) => k.split(" ")), ...MAP_ITSELF_TOO] : []);
}

/**
 * Points from what the question says beside the map. Words that say where do not count, decision words do: "besluit
 * over de geluidbelasting" is about a publication. A phrase counts when one of its words is not the map's.
 */
function ownPoints(hits: readonly Counted[], taken: ReadonlySet<string>): number {
  return hits.filter((h) => !h.place && h.woorden.some((w) => !taken.has(w))).reduce((sum, h) => sum + h.buiten, 0);
}

/**
 * A map word alone does not make a question about a map: the sources with two points of their own from other words go
 * directly before it. What shares its words with the map stays after it.
 */
function mapBelow(ms: readonly Routed[]): Routed[] {
  const at = ms.findIndex((m) => m.bron.id === MAP_ENTRY);
  const map = ms[at];
  if (!map) return [...ms];
  const after = ms.slice(at + 1);
  return [...ms.slice(0, at), ...after.filter((m) => m.buiten >= 2), map, ...after.filter((m) => m.buiten < 2)];
}

/** One source against the question; undefined when an exclusion word occurs or nothing matches. */
function scoreBron(b: Bron, q: Question, taken: ReadonlySet<string>): Routed | undefined {
  if (b.uitsluiten?.some((k) => hasKeyword(q, k))) return undefined;
  const off = switchedOff(b, q);
  const hits = countedHits(b, q, off);
  if (!hits.length) return undefined;
  const match: Routed = { bron: b, score: 0, op: [], eigen: 0, buiten: 0, sterkste: 0, positie: Infinity };
  let place = 0;
  for (const h of hits) {
    match.op.push(h.keyword);
    match.score += h.score;
    match.sterkste = Math.max(match.sterkste, h.score);
    if (h.place) place += h.score;
    if (!h.eigen) continue;
    match.eigen += h.eigen;
    match.positie = Math.min(match.positie, h.at);
  }
  match.score -= Math.max(0, place - MAX_PLACE_SCORE);
  if (b.id !== MAP_ENTRY) match.buiten = ownPoints(hits, taken);
  const kaart = mapTopic(b, q, off);
  if (kaart) match.kaart = kaart;
  return match;
}

/**
 * Highest score first. Equal scores: more points from words that are not general, then the higher best single match (a
 * phrase over loose words), then what the question names first ("moties over X" asks for moties). The sort is stable, so
 * what is still equal keeps the registry order.
 */
function compareMatches(a: Routed, b: Routed): number {
  return b.score - a.score || b.eigen - a.eigen || b.sterkste - a.sterkste || (a.positie === b.positie ? 0 : a.positie - b.positie);
}

/**
 * Score registry sources against the question's words. Multi-word keywords match as phrases.
 * Nested loops over sources × keywords × question words: all three are small constants (~35 sources, a few dozen to some hundreds of keywords,
 * a sentence's words), independent of data size. So are the hits of one source: at most the words of the sentence.
 */
export function route(q: string, ws: readonly string[] = terms(q)): Routed[] {
  const words = [...new Set(ws)].map(toWord);
  const question: Question = { text: phraseText(q), tokens: new Set(words.flatMap((w) => w.parts)), words };
  const taken = mapWords(question);
  const out: Routed[] = [];
  for (const b of BRONNEN) {
    const m = scoreBron(b, question, taken);
    if (!m) continue;
    if (b.id === MAP_ENTRY) m.zoek = topicOnly(q);
    out.push(m);
  }
  return mapBelow(out.sort(compareMatches));
}

/** Explanations for closed data (BRP, microdata, individual income) the question asks about. */
export function nietOpen(q: string): string[] {
  const asked = { text: phraseText(q), tokens: new Set(terms(q)) };
  return NIET_OPEN.filter((n) => n.trefwoorden.some((k) => hasKeyword(asked, k))).map((n) => n.uitleg);
}

// catalog organisation / bronhouder label → registry id (first registry entry wins, as before)
const BY_ORG = new Map<string, string>();
const BY_AUTHORITY = new Map<string, string>();
for (const b of BRONNEN) {
  if (b.catalogusOrg && !BY_ORG.has(b.catalogusOrg)) BY_ORG.set(b.catalogusOrg, b.id);
  if (b.catalogusBron && !BY_AUTHORITY.has(b.catalogusBron)) BY_AUTHORITY.set(b.catalogusBron, b.id);
}

const PDOK = /pdok\.nl/;
const BAG_BRK = /api\.pdok\.nl\/(kadaster\/(bag|brk-kadastrale-kaart)|bzk\/locatieserver)/;

/** Sibling sources and PDOK, recognised by the access route; first match wins. */
const BY_ACCESS: readonly [test: (t: Toegang) => boolean, bron: string][] = [
  [(t) => t.type === "politie-odata", "politie"],
  [(t) => t.type === "cbs-odata", "cbs"],
  [(t) => Boolean(t.skill?.startsWith("tweede-kamer")), "tweede-kamer"],
  [(t) => t.type === "rechtspraak", "rechtspraak"],
  [(t) => t.type === "luchtmeetnet", "luchtmeetnet"],
  [(t) => t.type === "tenderned", "tenderned"],
  [(t) => t.type === "bekendmakingen", "officiele-publicaties"],
  [(t) => t.type === "raad", "ori"],
  [(t) => t.type === "rijksfin", "rijksfinancien"],
  [(t) => Boolean(t.skill?.startsWith("bodem:")), "bodem"],
  [(t) => BAG_BRK.test(t.endpoint ?? ""), "bag-brk"],
  [(t) => PDOK.test(t.endpoint ?? ""), "pdok"],
];

/** By catalog organisation or bronhouder label; when both name a source, the one listed first in the registry. */
function byCatalog(h: Pick<Hit, "organisatie" | "bron">): string | undefined {
  const byOrg = h.organisatie ? BY_ORG.get(h.organisatie) : undefined;
  const byBron = h.bron ? BY_AUTHORITY.get(h.bron) : undefined;
  if (byOrg && byBron) return (BRON_INDEX.get(byOrg) ?? 0) <= (BRON_INDEX.get(byBron) ?? 0) ? byOrg : byBron;
  return byOrg ?? byBron;
}

/** Which registry source does a catalog hit belong to (by organisation or classification)? */
export function bronVoor(h: Pick<Hit, "toegang" | "organisatie" | "bron">): string | undefined {
  for (const [test, bron] of BY_ACCESS) if (test(h.toegang)) return bron;
  if (h.organisatie === "nationaalgeoregister-nl") return undefined; // NGR lists every geo publisher, not just PDOK
  return byCatalog(h);
}

export type HitView = Hit & { bronId: string | null };

export function hitView(h: Hit): HitView {
  return { ...h, bronId: bronVoor(h) ?? null };
}

const STATE_NL: Readonly<Record<Exclude<KeyState, "not set">, string>> = { set: "ingesteld", proxy: "ingesteld via een proxy" };

/** What the registry says about a key, or the state here of each key that a shown tool of a covered source needs. */
function sleutelText(b: Bron, config: Config): string {
  const keys = b.keyed ? keyInfos(b.keyed, everyRequired({ ...b.keyed, tools: shownTools(config, b.keyed) })) : [];
  if (!keys.length) return b.api.sleutel;
  return keys
    .map((k) => {
      const state = keyState(config, k.name);
      return `${k.name}: ${state === "not set" ? `hier niet ingesteld; aanvragen: ${k.request}` : STATE_NL[state]}`;
    })
    .join(" · ");
}

/**
 * Set when the source has keys and none of its tools can be called: they are hidden then, so no text may send the agent
 * to them. English, as every refusal for a missing key.
 */
function lockedText(b: Bron, config: Config): string | undefined {
  const keyed = b.keyed;
  if (!keyed || sourceUsable(config, keyed)) return undefined;
  const { names, need } = missingHere(config, keyed);
  const { message, hint } = keyNeeded(config, keyInfos(keyed, names), b.naam, need);
  return `${message} ${hint}`;
}

/** The keys that the shown tools of a locked source lack (not those of a hidden raw tool), and how these relate. */
function missingHere(config: Config, keyed: KeyedSource): { names: SourceEnvName[]; need: KeyNeed } {
  const tools = shownTools(config, keyed);
  const lacks = tools.map((t) => ({ all: missingKeys(config, keyed, t), oneOf: oneOfMet(config, t) ? [] : missingOneOf(config, t) }));
  const names = [...new Set([...missingKeys(config, keyed), ...lacks.flatMap((l) => [...l.all, ...l.oneOf])])];
  if (lacks.every((l) => l.all.length === names.length)) return { names, need: "all" };
  const enough = lacks.every((l) => l.all.length === 0 && l.oneOf.length === names.length);
  return { names, need: enough ? "one" : "per tool" };
}

/**
 * The skill as far as it can be used here: none without a usable tool; with some tools hidden, the usable names instead
 * of the glob and only the examples that start with one of them.
 */
function skillHere(b: Bron, config: Config): Bron["skill"] {
  const { skill, keyed } = b;
  if (!skill || !keyed) return skill;
  const usable = usableTools(config, keyed);
  if (!usable.length) return undefined;
  if (usable.length === shownTools(config, keyed).length) return skill;
  const names = usable.map((t) => t.name);
  const voorbeelden = skill.voorbeelden.filter((v) => names.some((name) => new RegExp(`^${name}\\b`).test(v)));
  return { naam: skill.naam, tools: names.join(", "), voorbeelden };
}

/** The row of the full list. */
export function bronRow(b: Bron, config: Config): Record<string, unknown> {
  const tools = skillHere(b, config)?.tools ?? null;
  return { id: b.id, naam: b.naam, skill: b.skill?.naam ?? null, tools, api: b.api.type, sleutel: sleutelText(b, config), wat: b.wat };
}

/** Compact view of a registry source. Same key set for every source (null when absent). */
export function bronView(b: Bron, config: Config, extra: { score: number; op: string[] } | undefined = undefined): Record<string, unknown> {
  const locked = lockedText(b, config);
  const skill = skillHere(b, config);
  // `let` often says which tools to use: the refusal goes first
  const letOp = [locked, b.let].filter(Boolean).join(" ");
  return {
    id: b.id,
    naam: b.naam,
    ...(extra ? { score: extra.score, op: extra.op } : {}),
    wat: b.wat,
    skill: b.skill?.naam ?? null,
    tools: skill?.tools ?? null,
    voorbeelden: skill?.voorbeelden.length ? skill.voorbeelden : null,
    api: { type: b.api.type, basis: b.api.basis, docs: b.api.docs ?? null, sleutel: sleutelText(b, config), voorbeeld: b.api.voorbeeld ?? null },
    geverifieerd: b.geverifieerd,
    let: letOp || null,
  };
}

/** RIVM publishes on the StatLine "derden" host, so a hit's access route says cbs: the bronhouder label tells them apart. */
const RIVM_LABEL = "Rijksinstituut voor Volksgezondheid en Milieu";

/**
 * The source a catalog hit votes for. An RIVM table counts for rivm only when the question already names one of its
 * topics: the rivm tools cover a few table families, not everything RIVM publishes.
 */
function votedFor(d: HitView, rivmAsked: boolean): string | null {
  return rivmAsked && d.bron === RIVM_LABEL && d.bronId === "cbs" ? "rivm" : d.bronId;
}

// one exact keyword: without a ceiling eight loose catalog hits outweigh the words of the question
const MAX_VOTE_SCORE = 2;

/**
 * A source's score with its catalog points. They add fully only to a source with an exact word, or two stems, of its own:
 * any other is lifted to the ceiling at most, or a stem or "gemeenten" plus the catalog would outrank an exact word of the
 * topic. It is never lowered.
 */
function lifted(score: number, eigen: number, points: number): number {
  return eigen >= 2 ? score + points : Math.max(score, Math.min(MAX_VOTE_SCORE, score + points));
}

/** The first four, with the map in the last place when it came lower: its ready call must stay. */
function topFour(ms: readonly Routed[]): Routed[] {
  const map = ms.slice(4).find((m) => m.bron.id === MAP_ENTRY);
  return map ? [...ms.slice(0, 3), map] : ms.slice(0, 4);
}

/** Registry matches plus votes from catalog hits (e.g. CBS tables for a question without CBS keywords), top 4. */
export function rank(ms: readonly Routed[], datasets: readonly HitView[]): Routed[] {
  const votes = new Map<string, number>();
  const rivmAsked = ms.some((m) => m.bron.id === "rivm");
  for (const d of datasets) {
    const id = votedFor(d, rivmAsked);
    if (id) votes.set(id, (votes.get(id) ?? 0) + 1);
  }
  const scored = new Map<string, Routed>();
  for (const m of ms) scored.set(m.bron.id, { ...m });
  for (const [id, v] of votes) {
    const points = Math.min(v * 0.5, MAX_VOTE_SCORE);
    const m = scored.get(id);
    if (m) m.score = lifted(m.score, m.eigen, points);
    else {
      const bron = BRON_BY_ID.get(id);
      if (bron) scored.set(id, { bron, score: points, op: [`${v} catalogus-treffers`], eigen: 0, buiten: 0, sterkste: 0, positie: Infinity });
    }
  }
  return topFour(mapBelow([...scored.values()].sort((a, b) => b.score - a.score)));
}

/** Registry sources with a sibling skill that is not the main way in (PDOK, Eerste Kamer). */
const SKILL_NOT_PRIMARY = new Set(["pdok", "eerste-kamer"]);
const QUERYABLE_TYPES = new Set(["socrata", "arcgis", "ogc-api", "wfs", "download"]);

/** The `point` call of the map topic the question names, for a source that has such topics. */
function mapTopicTip(m: Match | undefined): string | undefined {
  if (!m?.kaart) return undefined;
  const { naam, dataset, layer } = m.kaart;
  return `Kaartlaag (WMS) ${naam}, voor één plek: overheid_query {dataset: "${dataset}",${layer ? ` layer: "${layer}",` : ""} point: "<adres of lat,lon>"}`;
}

/** The catalog is Dutch: how it calls what has no ready topic. */
const CATALOG_WORD: Readonly<Record<string, string>> = Object.fromEntries(
  OVERSTROMING.map((k) => [k, "overstromingsdiepte"]),
);

/** The topic words to search the catalog with; for a question that only says "map layer", its other words. */
function searchWords(m: Match, ws: readonly string[]): string {
  const topic = m.op.filter((k) => !MAP_ITSELF.has(k)).map((k) => CATALOG_WORD[k] ?? k);
  const words = topic.length ? topic : (m.zoek ?? ws).filter((w) => !MAP_ITSELF.has(w));
  return [...new Set(words)].join(" ") || "<onderwerp>";
}

/** A map question without a ready topic: find the map in the catalog first. */
function mapSearchTip(m: Match, ws: readonly string[]): string | undefined {
  if (!m.bron.onderwerpen) return undefined;
  const words = searchWords(m, ws);
  return `Kaartlaag (WMS), zoek eerst de kaart met alleen onderwerpwoorden (geen adres): overheid_search_datasets {query: "${words}", formats: ["WMS"]} → dan overheid_query met dataset en point`;
}

/** The example of the tool that the question's words are about, or the first one. */
function exampleFor({ bron, op }: Match, voorbeelden: readonly string[], ws: readonly string[]): string | undefined {
  const tokens = new Set(ws.flatMap((w) => toWord(w).parts));
  const about = bron.skill?.voorbeeldBij?.find((r) => r.trefwoorden.some((k) => op.includes(k)) && (r.bij?.some((k) => tokens.has(k)) ?? true));
  return (about && voorbeelden.find((v) => v.startsWith(`${about.tool}:`))) ?? voorbeelden[0];
}

/** The top source: its covering sibling skill with a filled-in example call, or its API (not for data.overheid itself). */
function topTip(top: Match | undefined, ws: readonly string[], config: Config): string | undefined {
  if (!top) return undefined;
  const { bron } = top;
  const locked = lockedText(bron, config);
  if (locked) return locked;
  const skill = skillHere(bron, config);
  if (skill && !SKILL_NOT_PRIMARY.has(bron.id)) {
    const words = ws.filter((t) => !YEAR.test(t)).join(" ") || "<woorden>";
    const example = exampleFor(top, skill.voorbeelden, ws)?.replace("<woorden>", words);
    return `Gedekt door skill ${skill.naam} (tools ${skill.tools})${example ? `: ${example}` : ""}`;
  }
  const map = mapTopicTip(top) ?? mapSearchTip(top, ws);
  if (map) return map;
  if (bron.id === "dataoverheid") return undefined;
  return `Bron: ${bron.naam} — ${bron.api.type} ${bron.api.basis} (sleutel: ${sleutelText(bron, config)})`;
}

/** Sibling skills of the first (up to 3) catalog hits that are tables (StatLine and the like). */
function tableSkills(datasets: readonly HitView[]): Set<string> {
  const tables = new Set<string>();
  for (const d of datasets) {
    if (tables.size >= 3) break;
    if (d.toegang.skill && d.toegang.tabel) tables.add(d.toegang.skill);
  }
  return tables;
}

/** The best PDOK API for the question, and whether the catalog search was narrowed to a named bronhouder. */
export interface PdokAdvice {
  hit: PdokHit;
  bronhouder: boolean;
}

function pdokTip({ hit }: PdokAdvice): string {
  return `Landelijke PDOK-API "${hit.titel}": overheid_query {dataset: "${hit.endpoint}", schema: true} → bij meer collecties noemt de foutmelding ze: overheid_query {dataset: "${hit.endpoint}", layer: "<collectie>", limit: 25}`;
}

/**
 * Before the top source's tip when that source is weak or PDOK itself. A KNMI source stays first unless the API covers
 * every word: a measured value at a place is KNMI's, where the PDOK set is a static map. Weak is under 2: not even one
 * exact word.
 */
function pdokFirst({ hit }: PdokAdvice, top: Match | undefined): boolean {
  if (!top) return true;
  if (top.bron.id.startsWith("knmi") && !hit.volledig) return false;
  return top.score < 2 || top.bron.id === "pdok";
}

/**
 * The top source's tip, directly followed by the ready map call when a map topic ranks below it (catalog hits lift
 * other sources); with a PDOK API, its tip before or after.
 */
function sourceTips(ms: readonly Match[], ws: readonly string[], config: Config, pdok: PdokAdvice | undefined): string[] {
  const [top, ...rest] = ms;
  const own = topTip(top, ws, config);
  const below = mapTopicTip(rest.find((m) => m.bron.onderwerpen));
  const tips = [own, below].filter((t) => t !== undefined);
  if (pdok) tips.splice(pdokFirst(pdok, top) ? 0 : tips.length, 0, pdokTip(pdok));
  return tips;
}

/** The catalog hits with a WMS map layer and no rows to query (`mapHits`). */
export type MapHits = ReadonlySet<string>;

/**
 * How to go on with the catalog hits: query the first queryable one, else look at the first one's details.
 * `query` false: a PDOK API is the thing to query, not one province's copy from the catalog.
 */
function datasetTip(datasets: readonly HitView[], query: boolean, maps: MapHits): string | undefined {
  const q = datasets.find((d) => QUERYABLE_TYPES.has(d.toegang.type) && !maps.has(d.naam));
  if (q && !query) return undefined;
  if (q)
    return `Bevragen (${q.toegang.type}): overheid_query {dataset: "${q.naam}", schema: true} → overheid_query {dataset: "${q.naam}", filter: ["veld=waarde"], limit: 25}`;
  if (datasets.length) return `Details + endpoints van een dataset: overheid_dataset {id: "${datasets[0]?.naam}"}`;
  return undefined;
}

/** The first hit that is only a map and has no ready call in `tips` yet: one value at one place. */
function mapTip(datasets: readonly HitView[], maps: MapHits, tips: readonly string[]): string | undefined {
  const m = datasets.find((d) => maps.has(d.naam) && !tips.some((t) => t.includes(`dataset: "${d.naam}",`)));
  return m && `Kaartlaag (WMS), alleen voor één plek: overheid_query {dataset: "${m.naam}", point: "<adres of lat,lon>"}`;
}

/** The catalog's own next steps. Tables of a sibling source come first and leave out the query tip; a map tip is last. */
function catalogTips(datasets: readonly HitView[], query: boolean, maps: MapHits, before: readonly string[]): string[] {
  const tables = tableSkills(datasets);
  const tips = [...tables].map((t) => `Catalogus-tabel: ${t}`);
  const next = tables.size ? undefined : datasetTip(datasets, query, maps);
  const map = mapTip(datasets, maps, before);
  return [...tips, ...(next ? [next] : []), ...(map ? [map] : [])];
}

/** Next steps, as tool calls. */
export function advise(ms: readonly Match[], datasets: readonly HitView[], vrij: readonly string[], ws: readonly string[], config: Config, pdok?: PdokAdvice, maps: MapHits = new Set()): string[] {
  const tips = sourceTips(ms, ws, config, pdok);
  tips.push(...catalogTips(datasets, !pdok || pdok.bronhouder, maps, tips));
  if (!datasets.length) tips.push(`Niets in de catalogus: probeer synoniemen, overheid_search_datasets met theme/org/author, of ${pdok ? "de PDOK-API en bronnen" : "de bronnen"} hierboven direct.`);
  for (const x of vrij) tips.push(`Niet open: ${x}`);
  return tips;
}
