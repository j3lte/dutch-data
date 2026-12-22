/**
 * Pure vote analysis over gegevensmagazijn rows: tallies, fractie positions from hoofdelijke stemmingen, agreement
 * matrix, dissenters, adoption rates. Every function is one pass over its input plus Map lookups.
 *
 * Vote chain: Zaak ⇄ Besluit (Soort `Stemmen - aangenomen|verworpen|aangehouden|uitstellen|…`) → Stemming
 * rows. Met handopsteken: one row per fractie, weight FractieGrootte. Hoofdelijk: one row per member (Persoon_Id
 * set), and no fractie rows at all — a fractie's position there is the majority of its present members
 * (fractieStanden, the one place that decides it).
 */
import type { Actor, Besluit, Kamerstukdossier, Stemming, Zaak } from "./model.ts";
import { trim } from "./odata.ts";
import { day } from "../../lib/dates.ts";
import { share } from "../../lib/numbers.ts";

const STEMMEN_PREFIX = /^Stemmen - /;

export function outcome(besluitSoort?: string | null): string | null {
  return besluitSoort ? besluitSoort.replace(STEMMEN_PREFIX, "") : null;
}

export interface MemberVote {
  naam: string | null;
  fractie: string | null;
  stem: string | null;
}

/** A fractie's position in one besluit: "verdeeld" is an exact tie of its present members (hoofdelijk). */
export type Positie = "Voor" | "Tegen" | "Niet deelgenomen" | "verdeeld";

export interface FractieStand {
  /** Members (hoofdelijk) or seats (handopsteken) voor / tegen / not taking part. */
  voor: number;
  tegen: number;
  afwezig: number;
  positie: Positie;
}

/**
 * Each fractie's position in one besluit, in first-seen order. Handopsteken: its own row(s), weighted by
 * FractieGrootte. Hoofdelijk: the majority of its present members; an exact tie is "verdeeld", no member present is
 * "Niet deelgenomen". Rows selected without Tekst (the hoofdelijk-only queries) pass `hoofdelijk` = true.
 */
export function fractieStanden(b: Besluit, hoofdelijk = b.Tekst === "Hoofdelijk"): Map<string, FractieStand> {
  const per = new Map<string, FractieStand>();
  for (const r of b.Stemming ?? []) {
    if (!r.FractieNaam) continue;
    let s = per.get(r.FractieNaam);
    if (!s) {
      s = { voor: 0, tegen: 0, afwezig: 0, positie: "Niet deelgenomen" };
      per.set(r.FractieNaam, s);
    }
    // a handopsteken row with an unknown size still counts as that fractie's vote
    const w = hoofdelijk ? 1 : r.FractieGrootte || 1;
    if (r.Soort === "Voor") s.voor += w;
    else if (r.Soort === "Tegen") s.tegen += w;
    else s.afwezig += w;
  }
  for (const s of per.values()) {
    if (s.voor + s.tegen === 0) s.positie = "Niet deelgenomen";
    else s.positie = s.voor > s.tegen ? "Voor" : s.tegen > s.voor ? "Tegen" : "verdeeld";
  }
  return per;
}

export interface Verdeeld {
  fractie: string;
  voor: number;
  tegen: number;
}

export interface Tally {
  besluit: string | null;
  /** Day of the vote (its Agendapunt's Activiteit), when selected. */
  datum: string | null;
  stemmingsSoort: string | null;
  /** Seats (handopsteken) or members (hoofdelijk). */
  voor: number | null;
  tegen: number | null;
  /** Fracties by position; for hoofdelijk the majority of their present members (ties in neither list). */
  voorFracties: string[] | null;
  tegenFracties: string[] | null;
  /** Fracties whose members voted both ways, with the counts. */
  verdeeld: Verdeeld[] | null;
  /** Fracties that did not take part at all. */
  nietDeelgenomen: string[] | null;
  /** Hoofdelijk: members who did not take part, "Naam (Fractie)". */
  afwezigeLeden: string[] | null;
  /** Fracties (hoofdelijk: members) that declared their vote a mistake; the official result does not change. */
  vergissing: string[] | null;
  /** Only with perPersoon: per-member votes of a hoofdelijke stemming, else null. */
  leden?: MemberVote[] | null;
}

function orNull<T>(xs: T[]): T[] | null {
  return xs.length ? xs : null;
}

interface RowTotals {
  voor: number;
  tegen: number;
  afwezig: string[];
  vergissing: string[];
}

/** Seats (handopsteken) or members (hoofdelijk) per side, absent members and declared mistakes: one pass. */
function rowTotals(st: readonly Stemming[], hoofdelijk: boolean): RowTotals {
  const t: RowTotals = { voor: 0, tegen: 0, afwezig: [], vergissing: [] };
  for (const r of st) {
    const w = hoofdelijk ? 1 : (r.FractieGrootte ?? 0);
    if (r.Soort === "Voor") t.voor += w;
    else if (r.Soort === "Tegen") t.tegen += w;
    else if (hoofdelijk && r.Soort === "Niet deelgenomen") t.afwezig.push(actorLabel(r));
    if (r.Vergissing) t.vergissing.push(hoofdelijk ? actorLabel(r) : (r.FractieNaam ?? r.Naam ?? "?"));
  }
  return t;
}

interface Sides {
  voor: string[];
  tegen: string[];
  niet: string[];
  verdeeld: Verdeeld[];
}

/** The list a fractie lands in per position; a tie ("verdeeld") is on neither side. */
const SIDE: Record<Positie, keyof Omit<Sides, "verdeeld"> | null> = { Voor: "voor", Tegen: "tegen", "Niet deelgenomen": "niet", verdeeld: null };

function sides(standen: ReadonlyMap<string, FractieStand>): Sides {
  const out: Sides = { voor: [], tegen: [], niet: [], verdeeld: [] };
  for (const [f, s] of standen) {
    const side = SIDE[s.positie];
    if (side) out[side].push(f);
    if (s.voor && s.tegen) out.verdeeld.push({ fractie: f, voor: s.voor, tegen: s.tegen });
  }
  return out;
}

/**
 * Summarise one Besluit's Stemming rows: one pass for seats and members, one for the fractie positions. A caller that
 * already has `fractieStanden(b)` passes it in, so the positions are computed once.
 */
export function tally(b: Besluit, perPersoon = false, standen: ReadonlyMap<string, FractieStand> = fractieStanden(b)): Tally {
  const st = b.Stemming ?? [];
  const hoofdelijk = b.Tekst === "Hoofdelijk";
  const res: Tally = {
    besluit: outcome(b.Soort),
    datum: day(b.Agendapunt?.Activiteit?.Datum),
    stemmingsSoort: b.Tekst ?? null,
    voor: null,
    tegen: null,
    voorFracties: null,
    tegenFracties: null,
    verdeeld: null,
    nietDeelgenomen: null,
    afwezigeLeden: null,
    vergissing: null,
  };
  if (perPersoon) res.leden = null;
  if (!st.length) return res;
  const t = rowTotals(st, hoofdelijk);
  const s = sides(standen);
  res.voor = t.voor;
  res.tegen = t.tegen;
  res.voorFracties = s.voor;
  res.tegenFracties = s.tegen;
  res.verdeeld = orNull(s.verdeeld);
  res.nietDeelgenomen = orNull(s.niet);
  res.afwezigeLeden = orNull(t.afwezig);
  res.vergissing = orNull(t.vergissing);
  if (hoofdelijk && perPersoon) res.leden = st.map((r) => ({ naam: r.Naam ?? null, fractie: r.FractieNaam ?? null, stem: r.Soort ?? null }));
  return res;
}

/** Outcomes that only postpone the vote: a later besluit on the same zaak decides it. */
const POSTPONED = new Set(["uitstellen", "Stemmen"]);

/**
 * The besluit that settles a zaak's outcome, from its vote besluiten ordered newest first: the newest that is not a
 * postponement (aangenomen, verworpen, aangehouden, ingetrokken … beat a later "uitstellen"), else the newest.
 */
export function finalBesluit<T extends { Soort?: string | null }>(newestFirst: readonly T[]): T | undefined {
  for (const b of newestFirst) if (!POSTPONED.has(outcome(b.Soort) ?? "")) return b;
  return newestFirst[0];
}

/** Kamerstuk citation: `Nummer[-Toevoeging][ nr. Ondernummer]` (Ondernummer -1 = outside a dossier). */
export function kamerstuk(ks?: Kamerstukdossier | null, volg?: number | null): string | null {
  if (!ks) return null;
  return `${ks.Nummer}${ks.Toevoeging ? `-${ks.Toevoeging}` : ""}${volg && volg > 0 ? ` nr. ${volg}` : ""}`;
}

export interface ZaakSummary {
  nummer: string | null;
  soort: string | null;
  datum: string | null;
  onderwerp: string | null;
  kamerstuk: string | null;
  document: string | null;
  indieners: string[];
  medeindieners: string[] | null;
  stemmingen: Tally[];
}

/** "Naam (Fractie)", or just the name for actors without a fractie (ministers, commissies). */
export function actorLabel(a: Pick<Actor, "Naam" | "FractieNaam">): string {
  const n = a.Naam ?? "?";
  return a.FractieNaam ? `${n} (${a.FractieNaam})` : n;
}

export function zaakSummary(z: Zaak, perPersoon = false): ZaakSummary {
  const docs = z.Document ?? [];
  // the zaak's own document (Motie → Motie), not a bijlage; one pass over this zaak's documents
  let hoofdDoc = docs[0];
  for (const d of docs) {
    if (d.Soort === z.Soort) {
      hoofdDoc = d;
      break;
    }
  }
  const indieners: string[] = [];
  const mede: string[] = [];
  for (const a of z.ZaakActor ?? []) {
    if (a.Rol === "Indiener") indieners.push(actorLabel(a));
    else if (a.Rol === "Medeindiener") mede.push(actorLabel(a));
  }
  return {
    nummer: z.Nummer ?? null,
    soort: z.Soort ?? null,
    datum: day(z.Datum),
    onderwerp: trim(z.Onderwerp),
    kamerstuk: kamerstuk(z.Kamerstukdossier?.[0], hoofdDoc?.Ondernummer),
    document: hoofdDoc?.Nummer ?? null,
    indieners,
    medeindieners: mede.length ? mede : null,
    stemmingen: (z.Besluit ?? []).map((b) => tally(b, perPersoon)),
  };
}

// ---------- tk_motions rows ----------

function joined(xs: readonly string[] | null | undefined, sep = ", "): string | null {
  return xs?.length ? xs.join(sep) : null;
}

/** The last vote of a zaak as flat cells. */
function voteCells(t: Tally | undefined) {
  return {
    uitslag: t?.besluit ?? null,
    stemDatum: t?.datum ?? null,
    stemmingsSoort: t?.stemmingsSoort ?? null,
    voor: t?.voor ?? null,
    tegen: t?.tegen ?? null,
    voorFracties: joined(t?.voorFracties),
    tegenFracties: joined(t?.tegenFracties),
    verdeeld: joined(t?.verdeeld?.map((v) => `${v.fractie} ${v.voor} voor/${v.tegen} tegen`)),
    nietDeelgenomen: joined(t?.nietDeelgenomen),
    afwezigeLeden: joined(t?.afwezigeLeden, "; "),
    vergissing: joined(t?.vergissing),
  };
}

/** An earlier vote of a zaak as one phrase: usually a postponement without figures, else all it has. */
function earlierVote(t: Tally): string {
  const { uitslag, stemDatum, ...rest } = voteCells(t);
  const facts = Object.entries(rest).filter(([, v]) => v !== null);
  const head = `${uitslag} ${stemDatum}`;
  return facts.length ? `${head} (${facts.map(([k, v]) => `${k} ${v}`).join("; ")})` : head;
}

/** Columns left out of the table when no row has a value. */
const OPTIONAL_COLUMNS = ["medeindieners", "stemmingsSoort", "eerder", "verdeeld", "nietDeelgenomen", "afwezigeLeden", "vergissing"] as const;

/**
 * Zaak summaries as one flat row each, so a list stays a table: names joined, the last vote in columns, earlier ones
 * under `eerder`. Nothing is dropped but columns that are empty in every row.
 */
export function motionRows(zaken: readonly ZaakSummary[]): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = zaken.map((z) => {
    const { indieners, medeindieners, stemmingen, ...head } = z;
    return {
      ...head,
      indieners: joined(indieners, "; "),
      medeindieners: joined(medeindieners, "; "),
      ...voteCells(stemmingen.at(-1)),
      eerder: joined(stemmingen.slice(0, -1).map(earlierVote), "; "),
    };
  });
  const empty = OPTIONAL_COLUMNS.filter((k) => rows.every((r) => r[k] === null));
  return rows.map((r) => {
    for (const k of empty) delete r[k];
    return r;
  });
}

// ---------- hoofdelijke stemmingen as fractie positions ----------

export interface FractiePosition {
  FractieNaam: string;
  /** "verdeeld" (exact tie) and "Niet deelgenomen" (no member present) are no vote, but count for participation. */
  Soort: Positie;
  /** A member of the fractie declared their vote a mistake. */
  Vergissing?: true;
  /** How many members did. */
  vergissingen?: number;
}

export interface DerivedBesluit {
  Id?: string;
  Soort?: string | null;
  Stemming: FractiePosition[];
}

export interface DerivedVotes {
  besluiten: DerivedBesluit[];
  /** Per fractie: hoofdelijke stemmingen left out because its members split exactly evenly. */
  gesplitst: Record<string, number>;
}

/** Per hoofdelijk Besluit: each fractie's position (majority of present members). Exact ties are also counted. */
export function fractiePositions(rows: readonly Besluit[]): DerivedVotes {
  const gesplitst: Record<string, number> = {};
  const besluiten: DerivedBesluit[] = [];
  for (const b of rows) {
    const Stemming: FractiePosition[] = [];
    const mistaken = new Map<string | null | undefined, number>();
    for (const r of b.Stemming ?? []) if (r.Vergissing) mistaken.set(r.FractieNaam, (mistaken.get(r.FractieNaam) ?? 0) + 1);
    for (const [f, s] of fractieStanden(b, true)) {
      if (s.positie === "verdeeld") gesplitst[f] = (gesplitst[f] ?? 0) + 1;
      const n = mistaken.get(f);
      Stemming.push(n ? { FractieNaam: f, Soort: s.positie, Vergissing: true, vergissingen: n } : { FractieNaam: f, Soort: s.positie });
    }
    besluiten.push({ Id: b.Id, Soort: b.Soort ?? null, Stemming });
  }
  return { besluiten, gesplitst };
}

/** Add hoofdelijke fractie positions to a fractie's vote counts and to a pairwise comparison. */
export function mergeHoofdelijk(
  derived: readonly DerivedBesluit[],
  fractie: string,
  other: string | undefined,
  stemmen: Record<string, number>,
): { gezamenlijk: number; gelijk: number } {
  let gezamenlijk = 0;
  let gelijk = 0;
  // the API matches FractieNaam case-insensitively, so the handopsteken counts do: these must agree
  const mine = fractie.toLowerCase();
  const theirs = other?.toLowerCase();
  for (const b of derived) {
    let a: string | undefined;
    let w: string | undefined;
    // ≤ ~17 derived fractie rows per besluit: a scan is cheaper than building a Map
    for (const r of b.Stemming) {
      if (r.Soort !== "Voor" && r.Soort !== "Tegen") continue;
      const name = r.FractieNaam?.toLowerCase();
      if (name === mine) a = r.Soort;
      else if (theirs && name === theirs) w = r.Soort;
    }
    if (a) stemmen[a] = (stemmen[a] ?? 0) + 1;
    if (a && w) {
      gezamenlijk++;
      if (a === w) gelijk++;
    }
  }
  return { gezamenlijk, gelijk };
}

/** Declared mistakes among the rows of these fracties (all without `only`); names compared without case. */
export function mistakes(rows: readonly MatrixBesluit[], only?: Iterable<string>): number {
  const wanted = only && new Set([...only].map((n) => n.toLowerCase()));
  let n = 0;
  for (const b of rows)
    for (const r of b.Stemming ?? []) if (r.Vergissing && (!wanted || wanted.has(r.FractieNaam?.toLowerCase() ?? ""))) n += r.vergissingen ?? 1;
  return n;
}

/** The note on declared mistakes; nothing when there are none. */
export function mistakeNote(n: number): string | undefined {
  return n ? `${n} ${n === 1 ? "vergissing" : "vergissingen"} gemeld; geteld zoals gestemd, de uitslag verandert niet` : undefined;
}

// ---------- agreement matrix ----------

export interface MatrixVote {
  FractieNaam?: string | null;
  Soort?: string | null;
  Vergissing?: boolean | null;
  /** Set on a position derived from a hoofdelijke stemming: its members with a vergissing. */
  vergissingen?: number;
}

export interface MatrixBesluit {
  Soort?: string | null;
  Stemming?: readonly MatrixVote[];
}

/** Besluiten a fractie had a row in (it existed and could vote) and how many of them it did not take part in. */
export interface Deelname {
  mogelijk: number;
  nietDeelgenomen: number;
  nietDeelgenomenPct: number | null;
}

export interface AgreementMatrix {
  stemmingen: number;
  /** Fracties, most counted votes first (fracties with no counted votes last). */
  fracties: string[];
  metUitslagMee: Record<string, number | null>;
  /** Votes on which each fractie took part and the result was aangenomen/verworpen. */
  aantal: Record<string, number>;
  overeenstemming: Record<string, Record<string, number | null>>;
  deelname: Record<string, Deelname>;
}

/**
 * Pairwise agreement % and "voted with the result" % over fractie-level votes. Per besluit the pair loop is
 * O(F²) with F ≤ ~17 fracties (a small constant); the whole pass is O(besluiten).
 */
/** The side that won a decided vote; other outcomes have no winner. */
const WINNER: Record<string, "Voor" | "Tegen"> = { "Stemmen - aangenomen": "Voor", "Stemmen - verworpen": "Tegen" };

interface FractieVote {
  f: string;
  s: string;
}

/**
 * Voor/Tegen rows of one besluit (optionally only some fracties), into `out` (reused buffer). Every fractie with a
 * row could vote: `took` (reused) gets whether it took part; a split handopsteken fractie has two rows, counted once.
 */
function castVotes(b: MatrixBesluit, only: ReadonlySet<string> | undefined, out: FractieVote[], took: Map<string, boolean>): void {
  out.length = 0;
  took.clear();
  for (const r of b.Stemming ?? []) {
    if (!r.FractieNaam || !r.Soort) continue;
    if (only && !only.has(r.FractieNaam)) continue;
    const deel = r.Soort !== "Niet deelgenomen";
    took.set(r.FractieNaam, deel || (took.get(r.FractieNaam) ?? false));
    // only Voor/Tegen is a vote: any other Soort (verdeeld, an unknown value) stays out of agreement
    if (r.Soort === "Voor" || r.Soort === "Tegen") out.push({ f: r.FractieNaam, s: r.Soort });
  }
}

/** Per fractie [niet deelgenomen, mogelijk] from one besluit's `took`. */
function countDeelname(part: Map<string, [number, number]>, took: ReadonlyMap<string, boolean>): void {
  for (const [f, deel] of took) {
    const c = counter(part, f);
    c[1]++;
    if (!deel) c[0]++;
  }
}

function counter<K>(m: Map<K, [number, number]>, k: K): [number, number] {
  let c = m.get(k);
  if (!c) {
    c = [0, 0];
    m.set(k, c);
  }
  return c;
}

/** Pairs within one besluit: O(F²) with F ≤ ~17 fracties (a small constant). agree[x][y] with x < y: [same, both]. */
function countPairs(agree: Map<string, Map<string, [number, number]>>, st: readonly FractieVote[]): void {
  for (const x of st) {
    let row = agree.get(x.f);
    for (const y of st) {
      if (x.f >= y.f) continue;
      if (!row) {
        row = new Map();
        agree.set(x.f, row);
      }
      const cell = counter(row, y.f);
      cell[1]++;
      if (x.s === y.s) cell[0]++;
    }
  }
}

export function agreementMatrix(rows: readonly MatrixBesluit[], only?: ReadonlySet<string>): AgreementMatrix {
  // agree.get(x).get(y) with x < y: [same, both voted]
  const agree = new Map<string, Map<string, [number, number]>>();
  const won = new Map<string, [number, number]>();
  const part = new Map<string, [number, number]>();
  const st: FractieVote[] = [];
  const took = new Map<string, boolean>();
  for (const b of rows) {
    const winner = WINNER[b.Soort ?? ""];
    castVotes(b, only, st, took);
    countDeelname(part, took);
    for (const x of st) {
      const w = counter(won, x.f);
      if (!winner) continue;
      w[1]++;
      if (x.s === winner) w[0]++;
    }
    countPairs(agree, st);
  }
  const fracties = [...part.keys()].sort((a, b) => (won.get(b)?.[1] ?? 0) - (won.get(a)?.[1] ?? 0) || a.localeCompare(b));
  function get(a: string, b: string): number | null {
    const [x, y] = a < b ? [a, b] : [b, a];
    const c = agree.get(x)?.get(y);
    return c ? share(c[0], c[1]) : null;
  }
  const metUitslagMee: Record<string, number | null> = {};
  const aantal: Record<string, number> = {};
  const overeenstemming: Record<string, Record<string, number | null>> = {};
  const deelname: Record<string, Deelname> = {};
  for (const a of fracties) {
    const [niet, mogelijk] = part.get(a) ?? [0, 0];
    deelname[a] = { mogelijk, nietDeelgenomen: niet, nietDeelgenomenPct: share(niet, mogelijk) };
    const w = won.get(a) ?? [0, 0];
    metUitslagMee[a] = share(w[0], w[1]);
    aantal[a] = w[1];
    const row: Record<string, number | null> = {};
    for (const b of fracties) if (b !== a) row[b] = get(a, b);
    overeenstemming[a] = row;
  }
  return { stemmingen: rows.length, fracties, metUitslagMee, aantal, overeenstemming, deelname };
}

/** One uniform row per fractie (TOON renders it as a table): with-result %, n, participation, then agreement %. */
export function matrixTable(m: AgreementMatrix): Record<string, string | number | null>[] {
  return m.fracties.map((a) => {
    const row: Record<string, string | number | null> = {
      fractie: a,
      metUitslagMee: m.metUitslagMee[a] ?? null,
      n: m.aantal[a] ?? 0,
      mogelijk: m.deelname[a]?.mogelijk ?? 0,
      nietDeelgenomen: m.deelname[a]?.nietDeelgenomen ?? 0,
      nietDeelgenomenPct: m.deelname[a]?.nietDeelgenomenPct ?? null,
    };
    const agree = m.overeenstemming[a] ?? {};
    for (const b of m.fracties) row[b] = b === a ? 100 : (agree[b] ?? null);
    return row;
  });
}

// ---------- dissenters ----------

export interface Dissent {
  naam: string | null;
  fractie: string;
  stem: string | null;
  fractieMeerderheid: "Voor" | "Tegen";
}

export interface DissentItem {
  zaak: string | null;
  onderwerp: string | null;
  uitslag: string | null;
  afwijkers: Dissent[];
}

/** Members voting against their fractie's majority, per hoofdelijk Besluit (ties have no majority). */
export function dissenters(rows: readonly Besluit[]): DissentItem[] {
  const out: DissentItem[] = [];
  for (const b of rows) {
    const standen = fractieStanden(b, true);
    const afwijkers: Dissent[] = [];
    for (const r of b.Stemming ?? []) {
      if (!r.FractieNaam || (r.Soort !== "Voor" && r.Soort !== "Tegen")) continue;
      const maj = standen.get(r.FractieNaam)?.positie;
      if ((maj === "Voor" || maj === "Tegen") && r.Soort !== maj) afwijkers.push({ naam: r.Naam ?? null, fractie: r.FractieNaam, stem: r.Soort, fractieMeerderheid: maj });
    }
    if (!afwijkers.length) continue;
    const z = b.Zaak?.[0];
    out.push({ zaak: z?.Nummer ?? null, onderwerp: trim(z?.Onderwerp), uitslag: outcome(b.Soort), afwijkers });
  }
  return out;
}

// ---------- adoption rate ----------

export interface ActorCount {
  Naam?: string | null;
  FractieNaam?: string | null;
  n: number;
}

export interface SuccessRow {
  lid?: string | null;
  fractie: string | null;
  ingediend: number;
  aangenomen: number;
  verworpen: number;
  pctAangenomen: number | null;
}

/** Join three groupby results (all / aangenomen / verworpen) on fractie or lid+fractie via Maps. */
export function successRows(tot: readonly ActorCount[], aan: readonly ActorCount[], ver: readonly ActorCount[], perLid: boolean): SuccessRow[] {
  function key(r: ActorCount): string {
    return perLid ? `${r.Naam}|${r.FractieNaam}` : String(r.FractieNaam);
  }
  const ma = new Map<string, number>();
  for (const r of aan) ma.set(key(r), r.n);
  const mv = new Map<string, number>();
  for (const r of ver) mv.set(key(r), r.n);
  const items = tot.map((r) => {
    const a = ma.get(key(r)) ?? 0;
    const v = mv.get(key(r)) ?? 0;
    const row: SuccessRow = { fractie: r.FractieNaam ?? null, ingediend: r.n, aangenomen: a, verworpen: v, pctAangenomen: share(a, a + v) };
    return perLid ? { lid: r.Naam ?? null, ...row } : row;
  });
  return items.sort((a, b) => b.ingediend - a.ingediend);
}

/** Count items per value of `key` (null → "?"). */
export function countBy<T>(items: readonly T[], key: (t: T) => string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) {
    const k = key(i) ?? "?";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}
