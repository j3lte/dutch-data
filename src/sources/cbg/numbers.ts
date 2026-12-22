/** Registration numbers as people type them. */

export type Asked =
  | { kind: "national"; own: number; reference: number | null; soort?: "RVG" | "RVH" }
  | { kind: "eu"; base: string; part: number | null; to: number | null }
  | { kind: "page"; id: string };

const PAGE = /^(?:https?:\/\/\S*\/(?:nl|en)\/)?(cp\d+)$/i;
// RVG 1, rvg-nr: 1, RVG nummer 1, H01364; a parallel import with //, = or one /
const NATIONAL = /^(?:https?:\/\/\S*\/(?:nl|en)\/)?(?:(rvg|rvh|h)[\s:.-]*)?(?:(?:nummer|nr|no)[\s:.]*)?(\d{1,6})(?:\s*(?:\/\/|=|\/)\s*(\d{1,6}))?$/i;
const EU = /^eu[\s/.:-]*(\d)[\s/.-]+(\d\d)[\s/.-]+(\d{3,4})(?:[\s/.-]+(\d{3})(?:\s*-\s*(\d{3}))?)?$/i;
/** What looks meant as a number, so that a failure to read it is not called a withdrawn product. */
const NUMBERISH = /^(?:rvg|rvh|eu)[^a-z]*\d|^(?:rvg|rvh)\s*(?:nr|no|nummer)?[\s:.-]*\d|^[\d\s/.=-]+$/i;

export function looksLikeNumber(s: string): boolean {
  return NUMBERISH.test(s.trim());
}

/** `EU/1/17/1251` without its leading zeros in the sequence number, so "013" and "13" are one. */
export function euBase(procedure: string, year: string, sequence: string): string {
  return `EU/${procedure}/${year}/${Number(sequence)}`;
}

/** undefined: not a number, so a name. */
export function askedNumber(s: string): Asked | undefined {
  // what a copy or a sentence adds: a fragment of a page link, a closing slash or period
  const t = s.trim().replace(/#.*$/, "").replace(/[\s./]+$/, "");
  const page = PAGE.exec(t)?.[1];
  if (page) return { kind: "page", id: page.toLowerCase() };
  const eu = EU.exec(t);
  if (eu) return { kind: "eu", base: euBase(eu[1] as string, eu[2] as string, eu[3] as string), part: eu[4] ? Number(eu[4]) : null, to: eu[5] ? Number(eu[5]) : null };
  const m = NATIONAL.exec(t);
  return m ? national(m) : undefined;
}

/** `H01364` is how a homeopathic number is written short. */
function national([, prefix, own, reference]: RegExpExecArray): Asked {
  const soort = prefix === undefined ? undefined : prefix.toLowerCase() === "rvg" ? "RVG" : "RVH";
  return { kind: "national", own: Number(own), reference: reference ? Number(reference) : null, ...(soort ? { soort } : {}) };
}

/**
 * A registration number of the file, taken apart: `own//reference` is a parallel import, `own=reference` a duplicate
 * registration of the reference, `EU/1/17/1249/005-008` a number for part of a product's presentations.
 */
export interface NumberParts {
  own: string;
  reference: string | null;
  duplicate: boolean;
}

export function parts(nummer: string): NumberParts {
  const [own = nummer, reference = null] = nummer.split(/\/\/|=/);
  return { own, reference, duplicate: nummer.includes("=") };
}

/** The base and the presentation numbers (none: the whole product) of an EU number of the file. */
export function euParts(nummer: string): { base: string; from: number; to: number } | undefined {
  const [eu, procedure, year, sequence, range] = nummer.split("/");
  if (eu !== "EU" || sequence === undefined) return undefined;
  const [from, to] = (range ?? "").split("-").map(Number);
  return { base: euBase(procedure as string, year as string, sequence), from: from || 0, to: (to ?? from) || 0 };
}
