/**
 * The articles of one document that apply at a point, leden merged into their article. The API also returns a rule whose
 * own locations do not contain the point when a location of one of its activities does, so there are three classes:
 * a smaller location of its own, the whole area, or only the activity. The last does not apply here by its own location
 * and is listed apart, never as applicable and never dropped.
 */
import type { Annotations, Location, RuleAnnotation } from "./annotations.ts";
import { chapterOf, indexParts, searchParts, unitOf, unitTexts, type Part, type Structure } from "./structure.ts";

export interface RuleRow {
  artikel: string;
  titel: string;
  wId: string;
  /** Own locations that contain the point. */
  geldtOp: string[];
  tekens: number;
}

export interface ActivityRuleRow extends RuleRow {
  /** Where the rule itself applies: not at this point. */
  eigenLocaties: string[];
  /** The activity locations that do contain the point. */
  activiteitOp: string[];
}

export interface ChapterCount {
  hoofdstuk: string;
  artikelen: number;
}

export interface Selection {
  hierSpecifiek: RuleRow[];
  heleGebied: ChapterCount[];
  /** With `zoek` only: the general articles that contain the words. */
  heleGebiedTreffers?: RuleRow[];
  alleenActiviteit: ActivityRuleRow[];
  /** Rows the cap left out, per list. */
  nietGetoond: { hierSpecifiek: number; heleGebied: number; alleenActiviteit: number };
  /** Rules whose text the document does not have. */
  zonderTekst: number;
  /** Rules that no location ties to the point. */
  zonderPlaats: number;
}

export interface SelectOptions {
  zoek?: string;
  max?: number;
}

const MAX_ROWS = 40;
const WORD = /[\p{L}\p{N}]/u;

interface Unit {
  part: Part;
  rules: RuleAnnotation[];
}

function unitsOf(annotations: Annotations, structure: Structure): { units: Unit[]; zonderTekst: number } {
  const index = indexParts(structure);
  const byId = new Map<string, Unit>();
  let zonderTekst = annotations.zonderTekst;
  for (const rule of annotations.regels) {
    // a rule on a part above article level stays an entry of its own
    const part = unitOf(index, rule.wId) ?? index.get(rule.wId);
    if (!part) {
      zonderTekst++;
      continue;
    }
    const unit = byId.get(part.wId);
    if (unit) unit.rules.push(rule);
    else byId.set(part.wId, { part, rules: [rule] });
  }
  const units = structure.delen.flatMap((d) => byId.get(d.wId) ?? []);
  return { units, zonderTekst };
}

function names(locations: readonly Location[]): string[] {
  return [...new Set(locations.map((l) => l.naam))];
}

type Kind = "hierSpecifiek" | "heleGebied" | "alleenActiviteit" | "zonderPlaats";

function kindOf(rules: readonly RuleAnnotation[]): Kind {
  const own = rules.flatMap((r) => r.eigen);
  if (own.some((l) => !l.heleGebied)) return "hierSpecifiek";
  if (own.length > 0) return "heleGebied";
  return rules.some((r) => r.activiteit.length > 0) ? "alleenActiviteit" : "zonderPlaats";
}

function rowOf({ part, rules }: Unit, texts: ReadonlyMap<string, string>): RuleRow {
  const own = rules.flatMap((r) => r.eigen);
  const smaller = own.filter((l) => !l.heleGebied);
  return {
    artikel: part.soort === "artikel" ? part.nummer : `${part.soort} ${part.nummer}`.trim(),
    titel: part.titel,
    wId: part.wId,
    geldtOp: names(smaller.length > 0 ? smaller : own),
    tekens: texts.get(part.wId)?.length ?? part.tekst.length,
  };
}

function activityRowOf(unit: Unit, texts: ReadonlyMap<string, string>): ActivityRuleRow {
  return {
    ...rowOf(unit, texts),
    eigenLocaties: [...new Set(unit.rules.flatMap((r) => r.buiten ?? []))],
    activiteitOp: names(unit.rules.flatMap((r) => r.activiteit)),
  };
}

function perChapter(units: readonly Unit[], structure: Structure): ChapterCount[] {
  const index = indexParts(structure);
  const counts = new Map<string, number>();
  for (const { part } of units) {
    const c = chapterOf(index, part);
    const label = c ? `Hoofdstuk ${c.nummer} ${c.titel}`.trim() : "buiten de hoofdstukken";
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([hoofdstuk, artikelen]) => ({ hoofdstuk, artikelen }));
}

export function selectRules(annotations: Annotations, structure: Structure, { zoek, max = MAX_ROWS }: SelectOptions = {}): Selection {
  const { units, zonderTekst } = unitsOf(annotations, structure);
  // punctuation only is no search: matching nothing would read as "no rule mentions it"
  const search = zoek !== undefined && WORD.test(zoek) ? new Set(searchParts(structure, zoek).delen.map((p) => p.wId)) : undefined;
  const found = search ? units.filter((u) => search.has(u.part.wId)) : units;
  const groups: Record<Kind, Unit[]> = { hierSpecifiek: [], heleGebied: [], alleenActiviteit: [], zonderPlaats: [] };
  for (const unit of found) groups[kindOf(unit.rules)].push(unit);
  const texts = unitTexts(structure);

  const specific = groups.hierSpecifiek.slice(0, max);
  // without a search the general articles are only counted, so they take no room
  const general = search ? groups.heleGebied.slice(0, max - specific.length) : [];
  const activity = groups.alleenActiviteit.slice(0, max - specific.length - general.length);
  return {
    hierSpecifiek: specific.map((u) => rowOf(u, texts)),
    heleGebied: perChapter(groups.heleGebied, structure),
    ...(search ? { heleGebiedTreffers: general.map((u) => rowOf(u, texts)) } : {}),
    alleenActiviteit: activity.map((u) => activityRowOf(u, texts)),
    nietGetoond: {
      hierSpecifiek: groups.hierSpecifiek.length - specific.length,
      heleGebied: search ? groups.heleGebied.length - general.length : 0,
      alleenActiviteit: groups.alleenActiviteit.length - activity.length,
    },
    zonderTekst,
    zonderPlaats: groups.zonderPlaats.length,
  };
}
