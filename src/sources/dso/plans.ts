/** Old (Wro) plans from Ruimtelijke plannen v4, and the pons: the area where the omgevingsplan has replaced them. */
import { items } from "../../lib/items.ts";
import { str, strings } from "./json.ts";

export interface Plan {
  id: string;
  naam: string;
  /** As the API writes it; what a pons replaces is told in these. */
  type: string;
  /** `type`, or what the flags make of it: a TAM plan and a paraplu plan are both typed "bestemmingsplan". */
  soort: string;
  /** Part of the omgevingsplan although only R has it: a pons never replaces it. */
  tam: boolean;
  status: string;
  datum: string;
  eigenaar: string;
  link?: string;
  /** Only scanned or printed documents: no objects and no articles to read, which says nothing about the bestemming. */
  alleenPdf: boolean;
}

/** minX, minY, maxX, maxY in RD. */
export type Box = [number, number, number, number];

interface Onderdeel {
  type?: string;
  externeReferenties?: unknown;
  heeftObjectgerichteTeksten?: unknown;
}

interface RawPlan {
  id?: string;
  naam?: string;
  type?: string;
  isTamPlan?: boolean;
  isParapluplan?: boolean;
  planstatusInfo?: { planstatus?: string; datum?: string };
  publicerendBevoegdGezag?: { naam?: string };
  verwijzingNaarVaststellingsbesluit?: string;
  heeftOnderdelen?: unknown;
}

const RULES = new Set(["regels", "voorschriften/regels", "besluitdocument"]);
const PDF = /\.pdf$/i;

function soortOf(p: RawPlan): string {
  const type = str(p.type);
  if (p.isTamPlan) return "TAM-omgevingsplan";
  return p.isParapluplan && type === "bestemmingsplan" ? "paraplubestemmingsplan" : type;
}

function refs(o: Onderdeel): string[] {
  return strings(o.externeReferenties);
}

export function toPlan(json: unknown): Plan {
  const p = (json ?? {}) as RawPlan;
  const parts = items<Onderdeel>(p.heeftOnderdelen);
  const all = parts.flatMap(refs);
  const rules = parts.filter((o) => RULES.has(str(o.type))).flatMap(refs);
  const link = rules[0] ?? (str(p.verwijzingNaarVaststellingsbesluit) || all[0]);
  return {
    id: str(p.id),
    naam: str(p.naam),
    type: str(p.type),
    soort: soortOf(p),
    tam: p.isTamPlan === true,
    status: str(p.planstatusInfo?.planstatus),
    datum: str(p.planstatusInfo?.datum),
    eigenaar: str(p.publicerendBevoegdGezag?.naam),
    ...(link ? { link } : {}),
    // no parts listed is unknown, not PDF
    alleenPdf: all.length > 0 && all.every((r) => PDF.test(r)) && parts.every((o) => items(o.heeftObjectgerichteTeksten).length === 0),
  };
}

/** `ponsKinds`: the plan types that a `ponsOmgevingsplan=true` search returns. */
export function replacedByPons(plans: readonly Plan[], ponsKinds: readonly string[]): { gelden: Plan[]; vervangen: Plan[] } {
  const kinds = new Set(ponsKinds);
  const gelden: Plan[] = [];
  const vervangen: Plan[] = [];
  for (const plan of plans) (!plan.tam && kinds.has(plan.type) ? vervangen : gelden).push(plan);
  return { gelden, vervangen };
}

interface Bounds {
  minX?: number;
  minY?: number;
  maxX?: number;
  maxY?: number;
}

interface Pons {
  boundingBox?: Bounds;
  _embedded?: { omvat?: unknown };
}

function boxOf(b: Bounds | undefined): Box[] {
  const { minX, minY, maxX, maxY } = b ?? {};
  return minX === undefined || minY === undefined || maxX === undefined || maxY === undefined ? [] : [[minX, minY, maxX, maxY]];
}

/**
 * The boxes around the pons of the documents at a point (a documents reply of Presenteren v8). A box is wider than the
 * pons itself: inside one, only the annotations of the omgevingsplan tell whether the point is in the pons.
 */
export function ponsBoxes(json: unknown): Box[] {
  const reply = json as { _embedded?: { regelingen?: unknown } } | undefined;
  return items<{ _embedded?: { pons?: Pons } }>(reply?._embedded?.regelingen).flatMap((r) => {
    const pons = r._embedded?.pons;
    const parts = items<{ boundingBox?: Bounds }>(pons?._embedded?.omvat).flatMap((o) => boxOf(o.boundingBox));
    return parts.length > 0 ? parts : boxOf(pons?.boundingBox);
  });
}

export function inPonsBox([x, y]: readonly [number, number], boxes: readonly Box[]): boolean {
  return boxes.some(([minX, minY, maxX, maxY]) => x >= minX && x <= maxX && y >= minY && y <= maxY);
}
