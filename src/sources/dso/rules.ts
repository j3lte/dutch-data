/**
 * The articles of one document that apply at a point. The API returns a regeltekst per lid and leaves out the leden that
 * do not apply, so a row says which leden apply and which do not. It also returns a rule whose own locations do not
 * contain the point when a location of one of its activities does, so each lid is in one of three classes: a smaller
 * location of its own, the whole area, or only the activity. The last does not apply here by its own location and is
 * listed apart, never as applicable and never dropped.
 */
import type { Annotations, Location, Norm, RuleAnnotation } from "./annotations.ts";
import { addresses, chapterOf, indexParts, partMatches, searchParts, unitOf, unitTexts, type Part, type SearchResult, type Structure } from "./structure.ts";

export interface RuleRow {
  artikel: string;
  titel: string;
  wId: string;
  /**
   * Own locations that contain the point. When a lid has a smaller one than the whole area, only the smaller ones: the
   * leden in `ledenHeleGebied` apply everywhere.
   */
  geldtOp: string[];
  /** The length of the whole article, the leden that do not apply included. */
  tekens: number;
  /** The leden this row is about; absent for an article without leden. */
  leden?: string[];
  /** Of `leden`, on a row with a smaller location: those that apply in the whole area. */
  ledenHeleGebied?: string[];
  /** Leden the API did not return for this point. */
  ledenNietHier?: string[];
  /** Leden that only an activity ties to the point: they are listed in `alleenActiviteit`. */
  ledenAlleenActiviteit?: string[];
  /** Leden that were returned without a location that contains the point. */
  ledenZonderPlaats?: string[];
  /** What the activities at the point are qualified as. */
  kwalificaties?: string[];
  gereserveerd?: boolean;
  vervallen?: boolean;
}

export interface ActivityRuleRow extends RuleRow {
  /** Where the rule itself applies: not at this point. */
  eigenLocaties: string[];
  /** The activity locations that do contain the point. */
  activiteitOp: string[];
}

export interface ChapterCount {
  hoofdstuk: string;
  /** Without the reserved and lapsed ones. */
  artikelen: number;
  /** Of `artikelen`: those of which not every lid applies. */
  deels?: number;
  gereserveerd?: number;
  vervallen?: number;
}

export type NormRow = Omit<Norm, "regels"> & { artikelen: string[] };

export interface Selection {
  hierSpecifiek: RuleRow[];
  heleGebied: ChapterCount[];
  /** With `zoek` only: the general articles that contain the words. */
  heleGebiedTreffers?: RuleRow[];
  alleenActiviteit: ActivityRuleRow[];
  normen: NormRow[];
  /** With `zoek` only: whether it was found as an article number or as text. */
  gezochtOp?: SearchResult["op"];
  /** Rows the cap left out, per list. */
  nietGetoond: { hierSpecifiek: number; heleGebied: number; alleenActiviteit: number };
  /** Rules whose text the document does not have. */
  zonderTekst: number;
  /** Articles that no location ties to the point. */
  zonderPlaats: number;
}

export interface SelectOptions {
  zoek?: string;
  max?: number;
}

const MAX_ROWS = 40;
const WORD = /[\p{L}\p{N}]/u;
const END_DOTS = /\.+$/;
const UNITS = new Set(["artikel", "divisietekst"]);

/** What the reply says of one lid, or of an article (or other part) as a whole. */
interface Member {
  part: Part;
  rules: RuleAnnotation[];
}

interface Unit {
  part: Part;
  /** By wId of the lid, or of the unit itself. */
  members: Map<string, Member>;
}

/** The lid a rule stands in, or the unit itself. */
function memberOf(index: ReadonlyMap<string, Part>, wId: string, unit: Part): Part {
  let at = index.get(wId);
  while (at && at.wId !== unit.wId && at.soort !== "lid") at = at.ouder ? index.get(at.ouder) : undefined;
  return at ?? unit;
}

function addMember(unit: Unit, part: Part, rule: RuleAnnotation): void {
  const got = unit.members.get(part.wId);
  if (got) got.rules.push(rule);
  else unit.members.set(part.wId, { part, rules: [rule] });
}

function unitsOf(annotations: Annotations, structure: Structure, index: ReadonlyMap<string, Part>): { units: Unit[]; zonderTekst: number } {
  const byId = new Map<string, Unit>();
  let zonderTekst = annotations.zonderTekst;
  for (const rule of annotations.regels) {
    // a rule on a part above article level stays an entry of its own
    const part = unitOf(index, rule.wId) ?? index.get(rule.wId);
    if (!part) {
      zonderTekst++;
      continue;
    }
    let unit = byId.get(part.wId);
    if (!unit) byId.set(part.wId, (unit = { part, members: new Map() }));
    addMember(unit, memberOf(index, rule.wId, part), rule);
  }
  const units = structure.delen.flatMap((d) => byId.get(d.wId) ?? []);
  return { units, zonderTekst };
}

/** The leden of every article, in document order. */
function ledenByUnit(structure: Structure, index: ReadonlyMap<string, Part>): Map<string, Part[]> {
  const out = new Map<string, Part[]>();
  for (const part of structure.delen) {
    const unit = part.soort === "lid" ? unitOf(index, part.wId) : undefined;
    if (!unit) continue;
    const got = out.get(unit.wId);
    if (got) got.push(part);
    else out.set(unit.wId, [part]);
  }
  return out;
}

/** How one lid applies: by a smaller location of its own, by the whole area, only by an activity, or not to be told. */
type Kind = "hierSpecifiek" | "heleGebied" | "alleenActiviteit" | "zonderPlaats";

function kindOf({ rules }: Member): Kind {
  const own = rules.flatMap((r) => r.eigen);
  if (own.some((l) => !l.heleGebied)) return "hierSpecifiek";
  if (own.length > 0) return "heleGebied";
  return rules.some((r) => r.activiteit.length > 0) ? "alleenActiviteit" : "zonderPlaats";
}

/** One article split by how its leden apply. */
interface Split {
  part: Part;
  /** The leden that apply by their own location. */
  own: Member[];
  activity: Member[];
  placeless: Member[];
  /** Leden of the article that the reply does not have. */
  absent: Part[];
  specific: boolean;
}

function splitOf({ part, members }: Unit, leden: readonly Part[]): Split {
  const split: Split = { part, own: [], activity: [], placeless: [], absent: [], specific: false };
  const whole = members.get(part.wId);
  if (whole) place(split, whole);
  const perLid = leden.some((lid) => members.has(lid.wId));
  for (const lid of leden) {
    const own = members.get(lid.wId);
    // a rule on the article as a whole covers the other leden, in the class of that rule and no other
    const m = own ?? (whole && perLid ? { part: lid, rules: whole.rules } : undefined);
    if (m) place(split, m);
    else if (!whole) split.absent.push(lid);
  }
  return split;
}

function place(split: Split, m: Member): void {
  const kind = kindOf(m);
  if (kind === "alleenActiviteit") split.activity.push(m);
  else if (kind === "zonderPlaats") split.placeless.push(m);
  else split.own.push(m);
  if (kind === "hierSpecifiek") split.specific = true;
}

function lidNumbers(parts: readonly Part[]): string[] {
  return parts.filter((p) => p.soort === "lid").map((p) => p.nummer.replace(END_DOTS, ""));
}

function listed<K extends string>(key: K, values: string[]): Partial<Record<K, string[]>> {
  return values.length ? ({ [key]: values } as Record<K, string[]>) : {};
}

function names(locations: readonly Location[]): string[] {
  return [...new Set(locations.map((l) => l.naam))];
}

/** What a row calls a part: an article by its number alone, which `dso_text` takes. */
function labelsOf(structure: Structure): Map<string, string> {
  return new Map([...addresses(structure)].map(([part, address]) => [part.wId, part.soort === "artikel" ? address.slice("artikel ".length) : address]));
}

interface Named {
  texts: ReadonlyMap<string, string>;
  labels: ReadonlyMap<string, string>;
}

/** The row for some leden of an article. */
function rowOf({ part, absent }: Split, group: readonly Member[], { texts, labels }: Named): RuleRow {
  const rules = group.flatMap((m) => m.rules);
  const own = rules.flatMap((r) => r.eigen);
  const smaller = own.filter((l) => !l.heleGebied);
  return {
    artikel: labels.get(part.wId) ?? part.nummer,
    titel: part.titel,
    wId: part.wId,
    geldtOp: names(smaller.length > 0 ? smaller : own),
    tekens: texts.get(part.wId)?.length ?? part.tekst.length,
    ...listed("leden", lidNumbers(group.map((m) => m.part))),
    ...listed("ledenNietHier", lidNumbers(absent)),
    ...listed("kwalificaties", [...new Set(rules.flatMap((r) => r.kwalificaties ?? []))]),
    ...(part.gereserveerd ? { gereserveerd: true } : {}),
    ...(part.vervallen ? { vervallen: true } : {}),
  };
}

function ownRowOf(split: Split, named: Named): RuleRow {
  const general = split.specific ? split.own.filter((m) => kindOf(m) === "heleGebied") : [];
  return {
    ...rowOf(split, split.own, named),
    ...listed("ledenHeleGebied", lidNumbers(general.map((m) => m.part))),
    ...listed("ledenAlleenActiviteit", lidNumbers(split.activity.map((m) => m.part))),
    ...listed("ledenZonderPlaats", lidNumbers(split.placeless.map((m) => m.part))),
  };
}

function activityRowOf(split: Split, named: Named): ActivityRuleRow {
  const rules = split.activity.flatMap((m) => m.rules);
  return {
    ...rowOf(split, split.activity, named),
    ...listed("ledenZonderPlaats", lidNumbers(split.placeless.map((m) => m.part))),
    eigenLocaties: [...new Set(rules.flatMap((r) => r.buiten ?? []))],
    activiteitOp: names(rules.flatMap((r) => r.activiteit)),
  };
}

function partial(s: Split): boolean {
  return s.absent.length + s.activity.length + s.placeless.length > 0;
}

function count(row: ChapterCount, split: Split): void {
  if (split.part.vervallen) row.vervallen = (row.vervallen ?? 0) + 1;
  else if (split.part.gereserveerd) row.gereserveerd = (row.gereserveerd ?? 0) + 1;
  else {
    row.artikelen++;
    if (partial(split)) row.deels = (row.deels ?? 0) + 1;
  }
}

function perChapter(splits: readonly Split[], index: ReadonlyMap<string, Part>): ChapterCount[] {
  const rows = new Map<string, ChapterCount>();
  for (const split of splits) {
    const c = chapterOf(index, split.part);
    const hoofdstuk = c ? `Hoofdstuk ${c.nummer} ${c.titel}`.trim() : "buiten de hoofdstukken";
    let row = rows.get(hoofdstuk);
    if (!row) rows.set(hoofdstuk, (row = { hoofdstuk, artikelen: 0 }));
    count(row, split);
  }
  return [...rows.values()];
}

/** The units a search keeps; a part above article level is matched on its own heading and text. */
function searched(units: readonly Unit[], structure: Structure, zoek: string): { units: Unit[]; op: SearchResult["op"] } {
  const { delen, op } = searchParts(structure, zoek);
  const hits = new Set(delen.map((p) => p.wId));
  return { op, units: units.filter(({ part }) => hits.has(part.wId) || (!UNITS.has(part.soort) && partMatches(part, zoek))) };
}

function normRows(normen: readonly Norm[], index: ReadonlyMap<string, Part>, labels: ReadonlyMap<string, string>): NormRow[] {
  return normen.map(({ regels, ...norm }) => {
    const artikelen = regels.flatMap((wId) => {
      const part = unitOf(index, wId) ?? index.get(wId);
      const label = part && labels.get(part.wId);
      return label ? [label] : [];
    });
    return { ...norm, artikelen: [...new Set(artikelen)] };
  });
}

interface Groups {
  specific: Split[];
  general: Split[];
  activity: Split[];
  placeless: number;
}

function grouped(splits: readonly Split[]): Groups {
  return {
    specific: splits.filter((s) => s.specific),
    general: splits.filter((s) => !s.specific && s.own.length > 0),
    activity: splits.filter((s) => s.activity.length > 0),
    placeless: splits.filter((s) => s.own.length + s.activity.length === 0).length,
  };
}

export function selectRules(annotations: Annotations, structure: Structure, { zoek, max = MAX_ROWS }: SelectOptions = {}): Selection {
  const index = indexParts(structure);
  const { units, zonderTekst } = unitsOf(annotations, structure, index);
  // punctuation only is no search: matching nothing would read as "no rule mentions it"
  const search = zoek !== undefined && WORD.test(zoek) ? searched(units, structure, zoek) : undefined;
  const leden = ledenByUnit(structure, index);
  const groups = grouped((search?.units ?? units).map((u) => splitOf(u, leden.get(u.part.wId) ?? [])));
  const named = { texts: unitTexts(structure), labels: labelsOf(structure) };

  const specific = groups.specific.slice(0, max);
  // without a search the general articles are only counted, so they take no room
  const general = search ? groups.general.slice(0, max - specific.length) : [];
  const activity = groups.activity.slice(0, max - specific.length - general.length);
  return {
    hierSpecifiek: specific.map((s) => ownRowOf(s, named)),
    heleGebied: perChapter(groups.general, index),
    ...(search ? { heleGebiedTreffers: general.map((s) => ownRowOf(s, named)), gezochtOp: search.op } : {}),
    alleenActiviteit: activity.map((s) => activityRowOf(s, named)),
    normen: normRows(annotations.normen, index, named.labels),
    nietGetoond: {
      hierSpecifiek: groups.specific.length - specific.length,
      heleGebied: search ? groups.general.length - general.length : 0,
      alleenActiviteit: groups.activity.length - activity.length,
    },
    zonderTekst,
    zonderPlaats: groups.placeless,
  };
}
