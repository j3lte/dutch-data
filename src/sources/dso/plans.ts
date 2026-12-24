/** Old (Wro) plans from Ruimtelijke plannen v4, and the pons: the area where the omgevingsplan has replaced them. */
import { items } from "../../lib/items.ts";
import { str, strings } from "./json.ts";
import { usableLink } from "./links.ts";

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
  isHistorisch?: boolean;
  regelStatus?: string;
  regelBinding?: string;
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
  isHistorisch?: boolean;
  regelStatus?: string;
  regelBinding?: string;
  verwijzingNaarVaststellingsbesluit?: string;
  heeftOnderdelen?: unknown;
}

const RULES = new Set(["regels", "voorschriften/regels"]);
/** A decision can hold the rules, but is the second choice: it is listed before the rules in some plans. */
const DECISION = new Set(["besluitdocument"]);
/** A structuurvisie has no rules: its own text is the document. */
const POLICY_TEXT = new Set(["beleidstekst", "document"]);
const PDF = /\.pdf$/i;

function soortOf(p: RawPlan): string {
  const type = str(p.type);
  if (p.isTamPlan) return "TAM-omgevingsplan";
  return p.isParapluplan && type === "bestemmingsplan" ? "paraplubestemmingsplan" : type;
}

function refs(o: Onderdeel): string[] {
  return strings(o.externeReferenties);
}

/**
 * What a part is. Some plans type the toelichting and the bijlagen "regels" too: only the types of their texts tell them
 * apart. A part without texts has only its own type.
 */
function kinds(o: Onderdeel): string[] {
  const texts = items<{ type?: string }>(o.heeftObjectgerichteTeksten).map((t) => str(t.type));
  return texts.length ? texts : [str(o.type)];
}

export function toPlan(json: unknown): Plan {
  const p = (json ?? {}) as RawPlan;
  const parts = items<Onderdeel>(p.heeftOnderdelen);
  const all = parts.flatMap(refs);
  const of = (types: ReadonlySet<string>): string[] => parts.filter((o) => kinds(o).some((k) => types.has(k))).flatMap(refs);
  const link = [...of(RULES), ...of(POLICY_TEXT), ...of(DECISION), str(p.verwijzingNaarVaststellingsbesluit), ...all].map(usableLink).find(Boolean);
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
    ...(p.isHistorisch === undefined ? {} : { isHistorisch: p.isHistorisch }),
    ...(p.regelStatus ? { regelStatus: p.regelStatus } : {}),
    ...(p.regelBinding ? { regelBinding: p.regelBinding } : {}),
    // no parts listed is unknown, not PDF
    alleenPdf: all.length > 0 && all.every((r) => PDF.test(r)) && parts.every((o) => items(o.heeftObjectgerichteTeksten).length === 0),
  };
}

export interface PlanGroups {
  /** Binding old plans that are in force. A status that is not known is kept here, and the row shows it. */
  oud: Plan[];
  ontwikkeling: Plan[];
  /** Every binding other than binding on citizens: policy, such as a structuurvisie. */
  beleid: Plan[];
}

/** The plans of one reply, which holds those in force and in development, binding or not. */
export function planGroups(plans: readonly Plan[]): PlanGroups {
  const groups: PlanGroups = { oud: [], ontwikkeling: [], beleid: [] };
  for (const plan of plans) {
    if ((plan.regelBinding ?? "burgerbindend") !== "burgerbindend") groups.beleid.push(plan);
    else (plan.regelStatus === "in ontwikkeling" ? groups.ontwikkeling : groups.oud).push(plan);
  }
  return groups;
}

/** `replacedIds`: the plans that a `ponsOmgevingsplan=true` search returns at the place. */
export function replacedByPons(plans: readonly Plan[], replacedIds: readonly string[]): { gelden: Plan[]; vervangen: Plan[] } {
  const ids = new Set(replacedIds);
  const gelden: Plan[] = [];
  const vervangen: Plan[] = [];
  for (const plan of plans) (!plan.tam && ids.has(plan.id) ? vervangen : gelden).push(plan);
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

export interface PonsBoxes {
  boxes: Box[];
  /** A pons, or a part of one, has no box: a point outside the boxes can still be in it. */
  zonderBox: boolean;
}

function boxOf(b: Bounds | undefined): Box[] {
  const { minX, minY, maxX, maxY } = b ?? {};
  return minX === undefined || minY === undefined || maxX === undefined || maxY === undefined ? [] : [[minX, minY, maxX, maxY]];
}

/** The boxes of the parts when each has one, else the box of the whole pons. */
function boxesOf(pons: Pons): PonsBoxes {
  const parts = items<{ boundingBox?: Bounds }>(pons._embedded?.omvat).map((o) => boxOf(o.boundingBox));
  const complete = parts.length > 0 && parts.every((b) => b.length > 0);
  const whole = complete ? [] : boxOf(pons.boundingBox);
  if (whole.length > 0) return { boxes: whole, zonderBox: false };
  return { boxes: parts.flat(), zonderBox: !complete };
}

/**
 * The boxes around the pons of the documents at a point (a documents reply of Presenteren v8, with the pons expanded).
 * A box is wider than the pons itself: inside one, only the annotations of the omgevingsplan tell whether the point is in
 * the pons.
 */
export function ponsBoxes(json: unknown): PonsBoxes {
  const reply = json as { _embedded?: { regelingen?: unknown } } | undefined;
  const all = items<{ _embedded?: { pons?: Pons } }>(reply?._embedded?.regelingen).flatMap((r) => (r._embedded?.pons ? [boxesOf(r._embedded.pons)] : []));
  return { boxes: all.flatMap((p) => p.boxes), zonderBox: all.some((p) => p.zonderBox) };
}

/** `points`: every point of the place, as one in a box is enough to make the pons possible. */
export function inPonsBox(points: ReadonlyArray<readonly [number, number]>, { boxes, zonderBox }: PonsBoxes): "mogelijk" | "nee" | "onbekend" {
  const hit = boxes.some(([minX, minY, maxX, maxY]) => points.some(([x, y]) => x >= minX && x <= maxX && y >= minY && y <= maxY));
  if (hit) return "mogelijk";
  return zonderBox ? "onbekend" : "nee";
}
