/**
 * BRO characteristics XML (CPT_C, BHR_GT_C, BHR_G_C, BHR_C) to compact rows. No XML parser: the answer is cut at its
 * `dispatchDocument` elements once and each small piece is searched for a fixed set of fields, so it stays linear.
 * Organisations and persons in the answer are never read.
 */

export type Register = "cpt" | "bhrgt" | "bhrg" | "bhrp";

export interface BroObject {
  id: string;
  register: Register;
  lat: number;
  lon: number;
  /** Final depth below the reference point; null when BRO does not give it. */
  diepteM: number | null;
  /** Date of the field work as delivered: day, year-month or year; null when unknown. */
  datum: string | null;
  /** Height of the reference point in m NAP. */
  hoogteMNAP: number | null;
  referentie: string | null;
  kwaliteitsregime: string | null;
  inOnderzoek: boolean;
}

export interface Parsed {
  /** `numberOfDocuments` of the answer; null when the answer has none. */
  documents: number | null;
  /** Documents understood, deregistered ones included: compared with `documents`. */
  parsed: number;
  objects: BroObject[];
}

/** The text of the first element `name` (any prefix), attributes allowed; an empty (nil) element gives undefined. */
export function field(name: string): (s: string) => string | undefined {
  const re = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^<>]*)?(?<!/)>([^<]*)<`);
  return (s) => re.exec(s)?.[1]?.trim() || undefined;
}

/** A date element: `brocom:date`, `yearMonth`, `year` or plain text (CPT startTime, also a time stamp); a void reason gives undefined. */
function dateField(name: string): (s: string) => string | undefined {
  // the second \s* is inside the group: two of them side by side backtrack quadratically on a long whitespace run
  const re = new RegExp(`<(?:\\w+:)?${name}>\\s*(?:<(?:\\w+:)?(?:date|yearMonth|year)>\\s*)?(\\d{4}(?:-\\d{2}(?:-\\d{2})?)?)`);
  return (s) => re.exec(s)?.[1];
}

const ID = field("broId");
const DEREGISTERED = field("deregistered");
const POS = field("pos");
const OFFSET = field("offset");
const DATUM = field("verticalDatum");
const REFERENCE = field("localVerticalReferencePoint");
const REGIME = field("qualityRegime");
const REVIEW = field("underReview");

const DEPTH: Record<Register, (s: string) => string | undefined> = {
  cpt: field("finalDepth"),
  bhrgt: field("finalDepthBoring"),
  bhrg: field("finalDepthBoring"),
  bhrp: field("endDepth"),
};

const START = dateField("boringStartDate");
const END = dateField("boringEndDate");
const CPT_START = dateField("startTime");

export function toNumber(s: string | undefined): number | null {
  const n = s === undefined ? Number.NaN : Number(s);
  return Number.isFinite(n) ? n : null;
}

/** The height of the reference point. One against another datum would be read as NAP: left out. */
export function heightNAP(datum: string | undefined, offset: string | undefined): number | null {
  return datum === undefined || datum === "NAP" ? toNumber(offset) : null;
}

/** The fields of one kept object; undefined without a position. */
function objectOf(doc: string, id: string, register: Register): BroObject | undefined {
  const [lat, lon] = (POS(doc) ?? "").split(/\s+/).map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  return {
    id,
    register,
    lat: lat as number,
    lon: lon as number,
    diepteM: toNumber(DEPTH[register](doc)),
    datum: (register === "cpt" ? CPT_START(doc) : (START(doc) ?? END(doc))) ?? null,
    hoogteMNAP: heightNAP(DATUM(doc), OFFSET(doc)),
    referentie: REFERENCE(doc) ?? null,
    kwaliteitsregime: REGIME(doc) ?? null,
    inOnderzoek: REVIEW(doc) === "ja",
  };
}

export function parseObjects(xml: string, register: Register): Parsed {
  const count = field("numberOfDocuments")(xml);
  const objects: BroObject[] = [];
  let parsed = 0;
  for (const doc of xml.split(/<(?:\w+:)?dispatchDocument>/).slice(1)) {
    const id = ID(doc);
    if (!id) continue;
    if (DEREGISTERED(doc) === "ja") {
      parsed++;
      continue;
    }
    const o = objectOf(doc, id, register);
    if (!o) continue;
    parsed++;
    objects.push(o);
  }
  return { documents: toNumber(count), parsed, objects };
}

/** Said once in an answer that holds an IMBRO/A object. */
export const NOTE_IMBRO_A = "IMBRO/A: delivered under relaxed quality rules, meant for archive data; details may be missing or unknown.";
