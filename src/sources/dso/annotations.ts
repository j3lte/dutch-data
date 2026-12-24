/**
 * A `regeltekstannotaties/_zoek` reply of Presenteren v8, reduced to what hits the point. The reply holds ids only:
 * `geselecteerdeLocatieRefs` are the locations that contain the point, everything else is matched against them.
 */
import { items } from "../../lib/items.ts";
import { str, strings } from "./json.ts";

export interface Location {
  naam: string;
  /** The whole area of the document: the ambtsgebied or the regelingsgebied. */
  heleGebied: boolean;
}

export interface RuleAnnotation {
  wId: string;
  /** The rule's own locations that contain the point. */
  eigen: Location[];
  /** The locations of its activities that contain the point. */
  activiteit: Location[];
  /** Only when no own location contains the point: where the rule does apply. */
  buiten?: string[];
  /** What the activities that hit the point are qualified as (vergunningplicht, verbod, …). */
  kwalificaties?: string[];
}

export interface Norm {
  naam: string;
  waarde: string;
  eenheid?: string;
  locaties: string[];
  /** wIds of the rules that refer to the norm. */
  regels: string[];
}

export interface Designation {
  naam: string;
  soort: string;
}

/** "onbekend": the reply says nothing about a pons, which is not the same as "there is none". */
export type InPons = "ja" | "nee" | "onbekend";

export interface Annotations {
  regels: RuleAnnotation[];
  /** Rules whose regeltekst the reply does not give: they can not be looked up. */
  zonderTekst: number;
  normen: Norm[];
  aanwijzingen: Designation[];
  /** Only for the omgevingsplan: other documents have no pons, so their replies read "nee". */
  inPons: InPons;
}

interface Ref {
  identificatie?: string;
  wId?: string;
}

interface Locatie {
  identificatie?: string;
  locatieType?: string;
  noemer?: string;
}

interface Rule {
  regeltekstRef?: string;
  locatieRefs?: unknown;
  activiteitLocatieaanduidingen?: unknown;
  omgevingsnormRefs?: unknown;
  omgevingswaardeRefs?: unknown;
}

interface ActiviteitLocatie {
  locatieRefs?: unknown;
  activiteitregelkwalificatie?: { waarde?: string };
}

interface Normwaarde {
  locatieRefs?: unknown;
  kwantitatieveWaarde?: number;
  kwalitatieveWaarde?: string;
  waardeInRegeltekst?: string;
}

interface Norm8 {
  identificatie?: string;
  naam?: string;
  eenheid?: { waarde?: string };
  normwaarden?: unknown;
}

interface Aanwijzing {
  naam?: string;
  type?: { waarde?: string };
  locatieRefs?: unknown;
}

interface Reply {
  geselecteerdeLocatieRefs?: unknown;
  regelteksten?: unknown;
  regelsVoorIedereen?: unknown;
  instructieregels?: unknown;
  omgevingswaarderegels?: unknown;
  locaties?: unknown;
  omgevingsnormen?: unknown;
  omgevingswaarden?: unknown;
  gebiedsaanwijzingen?: unknown;
  regelingsgebieden?: unknown;
  ponsen?: unknown;
}

const NAMELESS = "naamloze locatie";
/** The qualification that says nothing: most activities carry it. */
const UNQUALIFIED = "anders geduid";

interface Lookup {
  hit: ReadonlySet<string>;
  names: ReadonlyMap<string, string>;
  whole: ReadonlySet<string>;
}

function lookupOf(r: Reply): Lookup {
  const locations = items<Locatie>(r.locaties);
  const area = items<{ locatieRef?: string }>(r.regelingsgebieden).map((g) => str(g.locatieRef));
  // a group under another name that happens to cover everything can not be recognised without geometry: it then
  // counts as a smaller location, which shows too much rather than too little
  const ambtsgebieden = locations.filter((l) => l.locatieType === "Ambtsgebied").map((l) => str(l.identificatie));
  return {
    hit: new Set(strings(r.geselecteerdeLocatieRefs)),
    names: new Map(locations.filter((l) => l.noemer).map((l) => [str(l.identificatie), str(l.noemer)])),
    whole: new Set([...area, ...ambtsgebieden]),
  };
}

function hits(look: Lookup, refs: readonly string[]): Location[] {
  return refs.filter((ref) => look.hit.has(ref)).map((ref) => ({ naam: look.names.get(ref) ?? NAMELESS, heleGebied: look.whole.has(ref) }));
}

/** One entry per name and kind: a location of the whole area must not hide a smaller one of the same name. */
function unique(locations: readonly Location[]): Location[] {
  return [...new Map(locations.map((l) => [`${l.heleGebied} ${l.naam}`, l])).values()];
}

interface Collected {
  eigen: Location[];
  activiteit: Location[];
  alle: string[];
  kwalificaties: string[];
}

/** Add what one juridical rule says to what is known of its regeltekst. */
function addRule(got: Collected, rule: Rule, look: Lookup): void {
  const own = strings(rule.locatieRefs);
  got.eigen.push(...hits(look, own));
  got.alle.push(...own.map((ref) => look.names.get(ref) ?? NAMELESS));
  for (const a of items<ActiviteitLocatie>(rule.activiteitLocatieaanduidingen)) {
    const at = hits(look, strings(a.locatieRefs));
    if (at.length === 0) continue;
    got.activiteit.push(...at);
    const waarde = str(a.activiteitregelkwalificatie?.waarde);
    if (waarde !== "" && waarde !== UNQUALIFIED) got.kwalificaties.push(waarde);
  }
}

function annotationOf([wId, c]: [string, Collected]): RuleAnnotation {
  return {
    wId,
    eigen: unique(c.eigen),
    activiteit: unique(c.activiteit),
    ...(c.eigen.length === 0 ? { buiten: [...new Set(c.alle)] } : {}),
    ...(c.kwalificaties.length ? { kwalificaties: [...new Set(c.kwalificaties)] } : {}),
  };
}

interface Rules {
  regels: RuleAnnotation[];
  zonderTekst: number;
  /** The wIds that refer to each norm. */
  norms: Map<string, Set<string>>;
}

function addNorms(norms: Map<string, Set<string>>, rule: Rule, wId: string): void {
  for (const ref of [...strings(rule.omgevingsnormRefs), ...strings(rule.omgevingswaardeRefs)]) {
    const got = norms.get(ref);
    if (got) got.add(wId);
    else norms.set(ref, new Set([wId]));
  }
}

function rulesOf(r: Reply, look: Lookup): Rules {
  const wIds = new Map(items<Ref>(r.regelteksten).map((t) => [str(t.identificatie), str(t.wId)]));
  const byWid = new Map<string, Collected>();
  const norms = new Map<string, Set<string>>();
  let zonderTekst = 0;
  // instructieregels and omgevingswaarderegels are rules too: leaving them out would hide articles without a word
  for (const rule of [r.regelsVoorIedereen, r.instructieregels, r.omgevingswaarderegels].flatMap((list) => items<Rule>(list))) {
    const wId = wIds.get(str(rule.regeltekstRef));
    if (!wId) {
      zonderTekst++;
      continue;
    }
    let got = byWid.get(wId);
    if (!got) byWid.set(wId, (got = { eigen: [], activiteit: [], alle: [], kwalificaties: [] }));
    addRule(got, rule, look);
    addNorms(norms, rule, wId);
  }
  return { regels: [...byWid].map(annotationOf), zonderTekst, norms };
}

function valueOf(v: Normwaarde): string {
  const value = v.kwantitatieveWaarde ?? v.kwalitatieveWaarde ?? v.waardeInRegeltekst;
  return value === undefined ? "zie de regeltekst" : String(value);
}

function normsOf(r: Reply, look: Lookup, rules: Rules["norms"]): Norm[] {
  return [r.omgevingsnormen, r.omgevingswaarden]
    .flatMap((list) => items<Norm8>(list))
    .flatMap((norm) => {
      const eenheid = str(norm.eenheid?.waarde);
      const regels = [...(rules.get(str(norm.identificatie)) ?? [])];
      return items<Normwaarde>(norm.normwaarden).flatMap((v) => {
        const at = hits(look, strings(v.locatieRefs));
        if (at.length === 0) return [];
        const locaties = [...new Set(at.map((l) => l.naam))];
        return [{ naam: str(norm.naam), waarde: valueOf(v), ...(eenheid ? { eenheid } : {}), locaties, regels }];
      });
    });
}

/**
 * The API leaves out empty lists, so rules without `ponsen` mean there is no pons here. Without rules the reply says
 * nothing.
 */
function inPonsOf(r: Reply, look: Lookup): InPons {
  if (r.ponsen === undefined) return items(r.regelteksten).length > 0 ? "nee" : "onbekend";
  if (!Array.isArray(r.ponsen)) return "onbekend";
  return items<{ locatieRef?: string }>(r.ponsen).some((p) => look.hit.has(str(p.locatieRef))) ? "ja" : "nee";
}

export function reduceAnnotations(json: unknown): Annotations {
  const r = (json ?? {}) as Reply;
  const look = lookupOf(r);
  const aanwijzingen = items<Aanwijzing>(r.gebiedsaanwijzingen)
    .filter((a) => strings(a.locatieRefs).some((ref) => look.hit.has(ref)))
    .map((a) => ({ naam: str(a.naam), soort: str(a.type?.waarde) }));
  const { regels, zonderTekst, norms } = rulesOf(r, look);
  return { regels, zonderTekst, normen: normsOf(r, look, norms), aanwijzingen, inPons: inPonsOf(r, look) };
}
