/**
 * Routing a data need over the curated registry (bronnen.ts): keyword scoring, closed-data flags, which registry
 * source a catalog hit belongs to, and next-step advice that names tools (overheid_*, or the sibling sources'
 * cbs_*, politie_*, tk_*, rechtspraak_* tools).
 */
import type { Config, SourceEnvName } from "../../core/config.ts";
import { everyRequired, keyInfos, keyNeeded, keyState, missingKeys, missingOneOf, oneOfMet, shownTools, sourceUsable, usableTools, type KeyedSource, type KeyNeed, type KeyState } from "../../core/keys.ts";
import { BRON_BY_ID, BRON_INDEX, BRONNEN, NIET_OPEN, type Bron } from "./bronnen.ts";
import type { Toegang } from "./access.ts";
import type { Hit } from "./catalog.ts";
import type { PdokHit } from "./pdok-match.ts";
import { phraseText, terms, tokMatch, YEAR } from "./text.ts";

export interface Match {
  bron: Bron;
  score: number;
  op: string[];
}

/** The question's words, plus the parts of hyphenated ones: "woo-besluiten" also counts as "woo" + "besluiten". */
function tokensOf(ws: readonly string[]): Set<string> {
  const tokens = new Set<string>();
  for (const t of ws) {
    tokens.add(t);
    if (t.includes("-")) for (const p of t.split("-")) if (p.length > 1) tokens.add(p);
  }
  return tokens;
}

/** The question as matched against keywords: phrase text for multi-word keywords, tokens for single words. */
interface Question {
  text: string;
  tokens: ReadonlySet<string>;
}

function hasKeyword(q: Question, k: string): boolean {
  return k.includes(" ") ? q.text.includes(` ${k} `) : q.tokens.has(k);
}

/** Score of one keyword: 3 for a phrase, else the best token match (2 exact, 1 partial, 0 none). */
function keywordScore(q: Question, k: string): number {
  if (k.includes(" ")) return q.text.includes(` ${k} `) ? 3 : 0;
  let best = 0;
  for (const t of q.tokens) {
    const m = tokMatch(t, k);
    if (m > best) best = m;
    if (best === 2) break;
  }
  return best;
}

/** Score of one keyword of `heleWoorden`: whole words only, 3 for a phrase, 2 for a word. */
function wholeWordScore(q: Question, k: string): number {
  if (!hasKeyword(q, k)) return 0;
  return k.includes(" ") ? 3 : 2;
}

/** The keywords of one of the source's lists that count for this question. */
function countedKeywords(b: Bron, q: Question, keywords: readonly string[]): readonly string[] {
  const rules = b.tellenNiet?.filter((r) => r.bij.some((k) => hasKeyword(q, k)));
  if (!rules?.length) return keywords;
  const off = new Set(rules.flatMap((r) => r.trefwoorden));
  return keywords.filter((k) => !off.has(k));
}

/** The summed score of one keyword list; the keywords that hit go into `op`. */
function listScore(b: Bron, q: Question, keywords: readonly string[], scoreOf: (q: Question, k: string) => number, op: Set<string>): number {
  let score = 0;
  for (const k of countedKeywords(b, q, keywords)) {
    const m = scoreOf(q, k);
    if (!m) continue;
    score += m;
    op.add(k);
  }
  return score;
}

/** One source against the question; undefined when an exclusion word occurs or nothing matches. */
function scoreBron(b: Bron, q: Question): Match | undefined {
  if (b.uitsluiten?.some((k) => hasKeyword(q, k))) return undefined;
  const op = new Set<string>();
  const score = listScore(b, q, b.trefwoorden, keywordScore, op) + listScore(b, q, b.heleWoorden ?? [], wholeWordScore, op);
  return score ? { bron: b, score, op: [...op] } : undefined;
}

/**
 * Score registry sources against the question's words. Multi-word keywords match as phrases.
 * Nested loops over sources × keywords × question words: all three are small constants (~35 sources, a few dozen keywords,
 * a sentence's words), independent of data size.
 */
export function route(q: string, ws: readonly string[] = terms(q)): Match[] {
  const question: Question = { text: phraseText(q), tokens: tokensOf(ws) };
  const out: Match[] = [];
  for (const b of BRONNEN) {
    const m = scoreBron(b, question);
    if (m) out.push(m);
  }
  return out.sort((a, b) => b.score - a.score);
}

/** Explanations for closed data (BRP, microdata, individual income) the question asks about. */
export function nietOpen(q: string): string[] {
  const text = phraseText(q);
  const ws = new Set(terms(q));
  const out: string[] = [];
  for (const n of NIET_OPEN) {
    if (n.trefwoorden.some((k) => (k.includes(" ") ? text.includes(` ${k} `) : ws.has(k)))) out.push(n.uitleg);
  }
  return out;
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

/** Registry matches plus votes from catalog hits (e.g. CBS tables for a question without CBS keywords), top 4. */
export function rank(ms: readonly Match[], datasets: readonly HitView[]): Match[] {
  const votes = new Map<string, number>();
  const rivmAsked = ms.some((m) => m.bron.id === "rivm");
  for (const d of datasets) {
    const id = votedFor(d, rivmAsked);
    if (id) votes.set(id, (votes.get(id) ?? 0) + 1);
  }
  const scored = new Map<string, Match>();
  for (const m of ms) scored.set(m.bron.id, { ...m });
  for (const [id, v] of votes) {
    const points = Math.min(v * 0.5, MAX_VOTE_SCORE);
    const m = scored.get(id);
    if (m) m.score += points;
    else {
      const bron = BRON_BY_ID.get(id);
      if (bron) scored.set(id, { bron, score: points, op: [`${v} catalogus-treffers`] });
    }
  }
  return [...scored.values()].sort((a, b) => b.score - a.score).slice(0, 4);
}

/** Registry sources with a sibling skill that is not the main way in (PDOK, Eerste Kamer). */
const SKILL_NOT_PRIMARY = new Set(["pdok", "eerste-kamer"]);
const QUERYABLE_TYPES = new Set(["socrata", "arcgis", "ogc-api", "wfs", "download"]);

/** The top source: its covering sibling skill with a filled-in example call, or its API (not for data.overheid itself). */
function topTip(top: Match | undefined, ws: readonly string[], config: Config): string | undefined {
  if (!top) return undefined;
  const { bron } = top;
  const locked = lockedText(bron, config);
  if (locked) return locked;
  const skill = skillHere(bron, config);
  if (skill && !SKILL_NOT_PRIMARY.has(bron.id)) {
    const words = ws.filter((t) => !YEAR.test(t)).join(" ") || "<woorden>";
    const example = skill.voorbeelden[0]?.replace("<woorden>", words);
    return `Gedekt door skill ${skill.naam} (tools ${skill.tools})${example ? `: ${example}` : ""}`;
  }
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
 * every word: a measured value at a place is KNMI's, where the PDOK set is a static map.
 */
function pdokFirst({ hit }: PdokAdvice, top: Match | undefined): boolean {
  if (!top) return true;
  if (top.bron.id.startsWith("knmi") && !hit.volledig) return false;
  return top.score < 2 || top.bron.id === "pdok";
}

/** The top source's tip and, with a PDOK API, its tip before or after. */
function sourceTips(top: Match | undefined, ws: readonly string[], config: Config, pdok: PdokAdvice | undefined): string[] {
  const own = topTip(top, ws, config);
  const tips = own ? [own] : [];
  if (pdok) tips.splice(pdokFirst(pdok, top) ? 0 : tips.length, 0, pdokTip(pdok));
  return tips;
}

/**
 * How to go on with the catalog hits: query the first queryable one, else look at the first one's details.
 * `query` false: a PDOK API is the thing to query, not one province's copy from the catalog.
 */
function datasetTip(datasets: readonly HitView[], query: boolean): string | undefined {
  const q = datasets.find((d) => QUERYABLE_TYPES.has(d.toegang.type));
  if (q && !query) return undefined;
  if (q)
    return `Bevragen (${q.toegang.type}): overheid_query {dataset: "${q.naam}", schema: true} → overheid_query {dataset: "${q.naam}", filter: ["veld=waarde"], limit: 25}`;
  if (datasets.length) return `Details + endpoints van een dataset: overheid_dataset {id: "${datasets[0]?.naam}"}`;
  return undefined;
}

/** Next steps, as tool calls. */
export function advise(ms: readonly Match[], datasets: readonly HitView[], vrij: readonly string[], ws: readonly string[], config: Config, pdok?: PdokAdvice): string[] {
  const tips = sourceTips(ms[0], ws, config, pdok);
  const tables = tableSkills(datasets);
  for (const t of tables) tips.push(`Catalogus-tabel: ${t}`);
  const next = tables.size ? undefined : datasetTip(datasets, !pdok || pdok.bronhouder);
  if (next) tips.push(next);
  if (!datasets.length) tips.push(`Niets in de catalogus: probeer synoniemen, overheid_search_datasets met theme/org/author, of ${pdok ? "de PDOK-API en bronnen" : "de bronnen"} hierboven direct.`);
  for (const x of vrij) tips.push(`Niet open: ${x}`);
  return tips;
}
