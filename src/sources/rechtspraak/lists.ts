/**
 * Value lists (waardelijsten): courts, legal areas, procedure types, formal relations. Cached 30 days.
 * Instantie URIs are inconsistent (`owms/terms/Rechtbank_Amsterdam`, `psi.rechtspraak.nl/agam`, one with a space):
 * always resolve user input through the list, never build a URI by hand.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { inputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { BASE, cachedFor, getXml, LIST_TTL, type RechtspraakError } from "./client.ts";
import { today } from "../../lib/dates.ts";
import { pushTo } from "../../lib/multimap.ts";
import { normQuotes } from "../../lib/text.ts";
import { decode } from "../../lib/xml.ts";
import { elements, ENTITY_CASE, firstText } from "../../lib/xml-scan.ts";

export interface Instantie {
  /** URI used as `creator` in searches. */
  id: string;
  naam: string;
  /** ECLI court code (HR, RBAMS, GHARL). */
  afkorting: string | null;
  type: string;
  begin: string | null;
  /** Set for abolished courts (e.g. the 2013 herziening gerechtelijke kaart). */
  eind: string | null;
}

export interface Rechtsgebied {
  id: string;
  naam: string;
  /** Main area of a sub-area; null for the 4 main areas. */
  ouder: string | null;
}

export interface Code {
  id: string;
  naam: string;
}

export function parseInstanties(xml: string): Instantie[] {
  const out: Instantie[] = [];
  for (const { inner } of elements(xml, "Instantie")) {
    out.push({
      id: firstText(inner, "Identifier") ?? "",
      naam: firstText(inner, "Naam") ?? "",
      afkorting: firstText(inner, "Afkorting") ?? null,
      type: firstText(inner, "Type") ?? "",
      begin: firstText(inner, "BeginDate") ?? null,
      eind: firstText(inner, "EndDate") ?? null,
    });
  }
  return out;
}

const RG_TOKEN = /<Rechtsgebied>|<\/Rechtsgebied>|<Identifier>([^<]*)<\/Identifier>\s*<Naam>([^<]*)<\/Naam>/g;

/** Two levels: <Rechtsgebied><Identifier/><Naam/><Rechtsgebied>…</Rechtsgebied>…</Rechtsgebied>. One linear scan. */
export function parseRechtsgebieden(xml: string): Rechtsgebied[] {
  const out: Rechtsgebied[] = [];
  const stack: (Rechtsgebied | null)[] = [];
  for (const m of xml.matchAll(RG_TOKEN)) {
    if (m[0] === "<Rechtsgebied>") stack.push(null);
    else if (m[0] === "</Rechtsgebied>") stack.pop();
    else {
      // nearest named ancestor; the stack is at most 2–3 deep
      let parent: Rechtsgebied | null = null;
      for (let i = stack.length - 2; i >= 0 && !parent; i--) parent = stack[i] ?? null;
      const r: Rechtsgebied = { id: decode(m[1] ?? "", ENTITY_CASE), naam: decode(m[2] ?? "", ENTITY_CASE).trim(), ouder: parent ? parent.naam : null };
      if (stack.length) stack[stack.length - 1] = r;
      out.push(r);
    }
  }
  return out;
}

export function parseCodes(xml: string, tag: string): Code[] {
  const out: Code[] = [];
  for (const { inner } of elements(xml, tag)) out.push({ id: firstText(inner, "Identifier") ?? "", naam: firstText(inner, "Naam") ?? "" });
  return out;
}

type ListEffect<A> = Effect.Effect<A, RechtspraakError, Upstream | Cache>;

/** A value list, cached 30 days under `key`. */
function list<A>(key: string, path: string, parse: (xml: string) => A): ListEffect<A> {
  return cachedFor(key, LIST_TTL, Effect.map(getXml(`${BASE}/Waardelijst/${path}`), parse));
}

export function instanties(): ListEffect<Instantie[]> {
  return list("list:instanties", "Instanties", parseInstanties);
}

export function rechtsgebieden(): ListEffect<Rechtsgebied[]> {
  return list("list:rechtsgebieden", "Rechtsgebieden", parseRechtsgebieden);
}

export function procedures(): ListEffect<Code[]> {
  return list("list:procedures", "Proceduresoorten", (xml) => parseCodes(xml, "Proceduresoort"));
}

export function relaties(): ListEffect<Code[]> {
  return list("list:relaties", "FormeleRelaties", (xml) => parseCodes(xml, "FormeleRelatie"));
}

// ---------- resolving user input ----------

/** Not abolished as of `now` (default: today in Europe/Amsterdam). */
export function actief(i: Instantie, now = today()): boolean {
  return !i.eind || i.eind >= now;
}

const INST_ALIAS: ReadonlyMap<string, string> = new Map(Object.entries({
  hr: "HR",
  "hoge raad der nederlanden": "HR",
  phr: "PHR",
  "parket hr": "PHR",
  "advocaat-generaal": "PHR",
  ag: "PHR",
  rvs: "RVS",
  "raad van state": "RVS",
  abrvs: "RVS",
  crvb: "CRVB",
  cbb: "CBB",
  "college van beroep voor het bedrijfsleven": "CBB",
  "rechtbank den haag": "RBDHA",
  "gerechtshof den haag": "GHDHA",
}));

/** Groups: "rechtbanken" → every current instantie of that type. */
const INST_GROUPS: ReadonlyMap<string, string> = new Map(Object.entries({
  rechtbanken: "Rechtbank",
  rechtbank: "Rechtbank",
  gerechtshoven: "Gerechtshof",
  hoven: "Gerechtshof",
  gerechtshof: "Gerechtshof",
  tuchtcolleges: "TuchtrechtelijkeInstantie",
  tucht: "TuchtrechtelijkeInstantie",
  kantongerechten: "Kantongerecht",
  koninkrijk: "Koninkrijksinstantie",
  caribisch: "Koninkrijksinstantie",
  buitenland: "http://psi.rechtspraak.nl/buitenlandseInstantie",
}));

/** Bare place names → the current court for that place (since the 2013 herziening gerechtelijke kaart). */
const PLAATS: ReadonlyMap<string, string> = new Map(Object.entries({
  amsterdam: "RBAMS",
  rotterdam: "RBROT",
  dordrecht: "RBROT",
  "den haag": "RBDHA",
  "'s-gravenhage": "RBDHA",
  utrecht: "RBMNE",
  amersfoort: "RBMNE",
  lelystad: "RBMNE",
  haarlem: "RBNHO",
  alkmaar: "RBNHO",
  arnhem: "RBGEL",
  nijmegen: "RBGEL",
  zutphen: "RBGEL",
  zwolle: "RBOVE",
  almelo: "RBOVE",
  enschede: "RBOVE",
  groningen: "RBNNE",
  leeuwarden: "RBNNE",
  assen: "RBNNE",
  maastricht: "RBLIM",
  roermond: "RBLIM",
  breda: "RBZWB",
  middelburg: "RBZWB",
  "den bosch": "RBOBR",
  "'s-hertogenbosch": "RBOBR",
  eindhoven: "RBOBR",
  "hof arnhem": "GHARL",
  "hof leeuwarden": "GHARL",
  "hof den haag": "GHDHA",
}));

/**
 * The courts a place had before the 2013 herziening (rechtbanken Amsterdam and Rotterdam went on under their own
 * code; Den Haag was 's-Gravenhage). Rechtbank Oost-Nederland (RBONE) served the eastern ones from January to
 * March 2013.
 */
const PLAATS_VOOR_2013: ReadonlyMap<string, readonly string[]> = new Map(Object.entries({
  dordrecht: ["RBDOR"],
  "den haag": ["RBSGR"],
  "'s-gravenhage": ["RBSGR"],
  "rechtbank den haag": ["RBSGR"],
  "gerechtshof den haag": ["GHSGR"],
  utrecht: ["RBUTR"],
  amersfoort: ["RBUTR"],
  lelystad: ["RBZLY", "RBZWO"],
  haarlem: ["RBHAA"],
  alkmaar: ["RBALK"],
  arnhem: ["RBARN", "RBONE"],
  nijmegen: ["RBARN", "RBONE"],
  zutphen: ["RBZUT", "RBONE"],
  zwolle: ["RBZLY", "RBZWO", "RBONE"],
  almelo: ["RBALM", "RBONE"],
  enschede: ["RBALM", "RBONE"],
  groningen: ["RBGRO"],
  leeuwarden: ["RBLEE"],
  assen: ["RBASS"],
  maastricht: ["RBMAA"],
  roermond: ["RBROE"],
  breda: ["RBBRE"],
  middelburg: ["RBMID"],
  "den bosch": ["RBSHE"],
  "'s-hertogenbosch": ["RBSHE"],
  eindhoven: ["RBSHE"],
  "hof arnhem": ["GHARN"],
  "hof leeuwarden": ["GHLEE"],
  "hof den haag": ["GHSGR"],
}));

/** The court types the 2013 reform replaced: their dates say which of them a period can have rulings of. */
const DATED_TYPES: ReadonlySet<string> = new Set(["Rechtbank", "Gerechtshof"]);

/** False for a rechtbank or hof that was not there at any time in [from, to]. */
export function existed(i: Instantie, period: readonly [string, string] | undefined): boolean {
  if (!period || !DATED_TYPES.has(i.type)) return true;
  const [from, to] = period;
  return !((i.eind !== null && i.eind < from) || (i.begin !== null && i.begin > to));
}

/** The courts that existed in the period; all of them when none did, as no court would mean every court. */
export function existingIn(courts: readonly Instantie[], period: readonly [string, string] | undefined): readonly Instantie[] {
  const kept = courts.filter((i) => existed(i, period));
  return kept.length > 0 ? kept : courts;
}

/** A place whose court of early 2013 covered more than that place. */
export function bringsOostNederland(q: string): boolean {
  return PLAATS_VOOR_2013.get(normQuotes(q))?.includes("RBONE") === true;
}

/** Courts that ended before this left no rulings here (the small rechtbanken of 1966). */
const EERSTE_UITSPRAKEN = "1999-01-01";

/** Abolished, and still there at some point of a period that starts on `from` ("" = no date filter). */
export function abolishedSince(i: Instantie, from: string, now: string): boolean {
  return !actief(i, now) && i.eind !== null && i.eind >= (from > EERSTE_UITSPRAKEN ? from : EERSTE_UITSPRAKEN);
}

/** Tie-break for partial name matches: highest courts first, Kantongerecht/Ambtenarengerecht last. */
const TYPE_RANK = new Map(
  ["TypeHr", "TypeRvS", "TypeCRvB", "TypeCBb", "Parket", "Rechtbank", "Gerechtshof", "Koninkrijksinstantie", "TuchtrechtelijkeInstantie", "Kantongerecht", "AndereGerechtelijkeInstantie"].map(
    (t, i) => [t, i + 1] as const,
  ),
);

const ECLI_PREFIX = /^ECLI:NL:/;
const AFTER_CODE = /:.*$/;

/** Lookup tables over the court list, built once per call (O(n)). */
export interface InstantieIndex {
  list: Instantie[];
  byId: Map<string, Instantie>;
  byAfkorting: Map<string, Instantie[]>;
  byNaam: Map<string, Instantie[]>;
  /** normQuotes(naam), parallel to `list`. */
  names: string[];
  today: string;
}

export function indexInstanties(list: Instantie[], now = today()): InstantieIndex {
  const byId = new Map<string, Instantie>();
  const byAfkorting = new Map<string, Instantie[]>();
  const byNaam = new Map<string, Instantie[]>();
  const names = new Array<string>(list.length);
  for (let i = 0; i < list.length; i++) {
    const inst = list[i] as Instantie;
    const n = normQuotes(inst.naam);
    names[i] = n;
    byId.set(inst.id, inst);
    if (inst.afkorting) pushTo(byAfkorting, inst.afkorting.toUpperCase(), inst);
    pushTo(byNaam, n, inst);
  }
  return { list, byId, byAfkorting, byNaam, names, today: now };
}

function preferActive(candidates: Instantie[], now: string): Instantie {
  for (const c of candidates) if (actief(c, now)) return c;
  return candidates[0] as Instantie;
}

function label(i: Instantie): string {
  return `${i.naam} (${i.afkorting ?? "-"})`;
}

/** Every current court of a group's type (rechtbanken → the current rechtbanken), and those of the period. */
function groupMembers(idx: InstantieIndex, type: string, from: string | undefined): Instantie[] {
  const out: Instantie[] = [];
  for (const i of idx.list) if (i.type === type && (actief(i, idx.today) || (from !== undefined && abolishedSince(i, from, idx.today)))) out.push(i);
  return out;
}

/** The courts a place (not a code or a full name) had before 2013, when the period reaches back to them. */
function predecessors(idx: InstantieIndex, n: string, from: string | undefined): Instantie[] {
  if (from === undefined) return [];
  const all = (PLAATS_VOOR_2013.get(n) ?? []).flatMap((code) => idx.byAfkorting.get(code) ?? []);
  return all.filter((i) => abolishedSince(i, from, idx.today));
}

/** ECLI court code for an alias (Raad van State), a place (Utrecht), an ECLI (ECLI:NL:RBAMS:2024:1) or a code. */
function courtCode(q: string, n: string): string {
  return INST_ALIAS.get(n) ?? PLAATS.get(n) ?? q.trim().toUpperCase().replace(ECLI_PREFIX, "").replace(AFTER_CODE, "");
}

/** A URI, a court code (see courtCode) or an exact name; a code or name shared by several courts prefers a current one. */
function directMatch(idx: InstantieIndex, q: string, n: string): Instantie | undefined {
  const byUri = idx.byId.get(q.trim());
  if (byUri) return byUri;
  const byCode = idx.byAfkorting.get(courtCode(q, n));
  if (byCode) return preferActive(byCode, idx.today);
  const exact = idx.byNaam.get(n);
  return exact ? preferActive(exact, idx.today) : undefined;
}

/** Courts whose normalised name contains every word of `n`. */
function partialMatches(idx: InstantieIndex, n: string): Instantie[] {
  const words = n.split(" ");
  const out: Instantie[] = [];
  for (let i = 0; i < idx.list.length; i++) {
    const name = idx.names[i] as string;
    // `words` is the caller's few words: a small constant per court
    if (words.every((w) => name.includes(w))) out.push(idx.list[i] as Instantie);
  }
  return out;
}

/** Lower is better: current before historical, then court type (Rechtbank before Kantongerecht/Ambtenarengerecht…). */
export function courtRank(i: Instantie, now: string): number {
  return (actief(i, now) ? 0 : 100) + (TYPE_RANK.get(i.type) ?? 50);
}

/** The one best-tier partial match; none or a tie is a ToolInputError (the tie lists candidates). */
function bestPartial(idx: InstantieIndex, q: string, n: string): Instantie {
  const part = partialMatches(idx, n);
  if (!part.length)
    throw inputError(`unknown court "${q}"`, `Look it up with rechtspraak_values (list: "courts", filter: "${q.split(" ")[0]}"), or use the ECLI court code (HR, RBAMS, GHARL).`);
  const ranked = part.map((i) => ({ i, rank: courtRank(i, idx.today) })).sort((a, b) => a.rank - b.rank);
  const best = ranked[0]?.rank;
  if (ranked.length === 1 || ranked[1]?.rank !== best) return (ranked[0] as { i: Instantie }).i;
  throw inputError(
    `ambiguous court "${q}"`,
    `Candidates: ${ranked
      .slice(0, 12)
      .map((r) => label(r.i))
      .join(", ")}${ranked.length > 12 ? ", …" : ""}. Pass the code in brackets.`,
  );
}

/**
 * User input → courts: a group (rechtbanken, gerechtshoven, tucht, …), a URI, an ECLI court code or an ECLI, an
 * alias (Raad van State), a place (Utrecht → Rechtbank Midden-Nederland), an exact name, or words of a name. With
 * `from` (start of the decision period, "" = none given) a group or a place also gets the courts abolished since.
 */
export function matchInstantie(idx: InstantieIndex, q: string, from?: string): Instantie[] {
  const n = normQuotes(q);
  if (!n) throw inputError("empty court name");
  const group = INST_GROUPS.get(n);
  if (group) return groupMembers(idx, group, from);
  const direct = directMatch(idx, q, n);
  return [direct ?? bestPartial(idx, q, n), ...predecessors(idx, n, from)];
}

const NO_SPACE = / /g;

export function matchRechtsgebied(list: Rechtsgebied[], q: string): Rechtsgebied {
  const n = normQuotes(q);
  const compact = n.replace(NO_SPACE, "");
  const byId: Rechtsgebied[] = [];
  const exact: Rechtsgebied[] = [];
  const part: Rechtsgebied[] = [];
  for (const r of list) {
    if (r.id === q || normQuotes(r.id.split("#")[1] ?? "") === n) byId.push(r);
    const name = normQuotes(r.naam);
    if (name === n || name.replace(NO_SPACE, "") === compact) exact.push(r);
    if (name.includes(n)) part.push(r);
  }
  if (byId.length === 1) return byId[0] as Rechtsgebied;
  if (exact.length === 1) return exact[0] as Rechtsgebied;
  const pool = exact.length ? exact : part;
  if (pool.length === 1) return pool[0] as Rechtsgebied;
  if (!pool.length)
    throw inputError(
      `unknown legal area "${q}": there are only ${list.length} coarse areas`,
      "See rechtspraak_values (list: \"areas\"). For a topic like huurrecht use the area (verbintenissenrecht or civiel recht) plus summaryRegex: \"huur\".",
    );
  throw inputError(
    `ambiguous legal area "${q}"`,
    `Candidates: ${pool.map((r) => `${r.naam}${r.ouder ? ` (${r.ouder}: ${r.id.split("#")[1]})` : ""}`).join(", ")}. Pass the id suffix, e.g. bestuursrecht_mededingingsrecht.`,
  );
}
