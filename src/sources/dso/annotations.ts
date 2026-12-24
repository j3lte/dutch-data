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
}

export interface Norm {
  naam: string;
  waarde: string;
  eenheid?: string;
  locaties: string[];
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
}

interface Normwaarde {
  locatieRefs?: unknown;
  kwantitatieveWaarde?: number;
  kwalitatieveWaarde?: string;
  waardeInRegeltekst?: string;
}

interface Norm8 {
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

/** One entry per name; the whole area wins when two locations share one. */
function unique(locations: readonly Location[]): Location[] {
  const out = new Map<string, Location>();
  for (const l of locations) if (l.heleGebied || !out.has(l.naam)) out.set(l.naam, l);
  return [...out.values()];
}

interface Collected {
  eigen: Location[];
  activiteit: Location[];
  alle: string[];
}

function rulesOf(r: Reply, look: Lookup): { regels: RuleAnnotation[]; zonderTekst: number } {
  const wIds = new Map(items<Ref>(r.regelteksten).map((t) => [str(t.identificatie), str(t.wId)]));
  const byWid = new Map<string, Collected>();
  let zonderTekst = 0;
  // instructieregels and omgevingswaarderegels are rules too: leaving them out would hide articles without a word
  for (const rule of [r.regelsVoorIedereen, r.instructieregels, r.omgevingswaarderegels].flatMap((list) => items<Rule>(list))) {
    const wId = wIds.get(str(rule.regeltekstRef));
    if (!wId) {
      zonderTekst++;
      continue;
    }
    const own = strings(rule.locatieRefs);
    const activity = items<{ locatieRefs?: unknown }>(rule.activiteitLocatieaanduidingen).flatMap((a) => strings(a.locatieRefs));
    const got = byWid.get(wId) ?? { eigen: [], activiteit: [], alle: [] };
    got.eigen.push(...hits(look, own));
    got.activiteit.push(...hits(look, activity));
    got.alle.push(...own.map((ref) => look.names.get(ref) ?? NAMELESS));
    byWid.set(wId, got);
  }
  const regels = [...byWid].map(([wId, c]) => ({
    wId,
    eigen: unique(c.eigen),
    activiteit: unique(c.activiteit),
    ...(c.eigen.length === 0 ? { buiten: [...new Set(c.alle)] } : {}),
  }));
  return { regels, zonderTekst };
}

function valueOf(v: Normwaarde): string {
  const value = v.kwantitatieveWaarde ?? v.kwalitatieveWaarde ?? v.waardeInRegeltekst;
  return value === undefined ? "zie de regeltekst" : String(value);
}

function normsOf(r: Reply, look: Lookup): Norm[] {
  return [r.omgevingsnormen, r.omgevingswaarden]
    .flatMap((list) => items<Norm8>(list))
    .flatMap((norm) =>
      items<Normwaarde>(norm.normwaarden).flatMap((v) => {
        const at = unique(hits(look, strings(v.locatieRefs)));
        const eenheid = str(norm.eenheid?.waarde);
        return at.length === 0 ? [] : [{ naam: str(norm.naam), waarde: valueOf(v), ...(eenheid ? { eenheid } : {}), locaties: at.map((l) => l.naam) }];
      }),
    );
}

function inPonsOf(r: Reply, look: Lookup): InPons {
  if (!Array.isArray(r.ponsen)) return "onbekend";
  return items<{ locatieRef?: string }>(r.ponsen).some((p) => look.hit.has(str(p.locatieRef))) ? "ja" : "nee";
}

export function reduceAnnotations(json: unknown): Annotations {
  const r = (json ?? {}) as Reply;
  const look = lookupOf(r);
  const aanwijzingen = items<Aanwijzing>(r.gebiedsaanwijzingen)
    .filter((a) => strings(a.locatieRefs).some((ref) => look.hit.has(ref)))
    .map((a) => ({ naam: str(a.naam), soort: str(a.type?.waarde) }));
  return { ...rulesOf(r, look), normen: normsOf(r, look), aanwijzingen, inPons: inPonsOf(r, look) };
}
