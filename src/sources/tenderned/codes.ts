/**
 * Code tables of the TenderNed list filters (probed 2026-12-21). The API silently ignores unknown parameters but
 * answers 422 for an unknown code, so every value is checked here first. A code or its Dutch label is accepted,
 * case-insensitive (`Diensten` → D).
 */
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { closest, fold } from "../../lib/closest.ts";

export type CodeRow = readonly [code: string, label: string];

export interface CodeTable {
  /** The tool parameter, for messages. */
  param: string;
  rows: readonly CodeRow[];
  /** Values that exist but cannot be asked for, folded → why. */
  refused?: ReadonlyMap<string, string>;
}

const NO_TERMINATIONS = "TenderNed ignores a filter on it. Rows of an early termination have typeCode VBE: search without this filter (or with AGO, which returns them too) and read typeCode.";

export const NOTICE_TYPES: CodeTable = {
  param: "publicatieType",
  refused: new Map(["VBE", "Vroegtijdige beëindiging"].map((v) => [fold(v), NO_TERMINATIONS])),
  rows: [
    ["MAC", "Marktconsultatie"],
    ["VAK", "Vooraankondiging"],
    ["AAO", "Aankondiging opdracht"],
    ["REC", "Rectificatie"],
    ["AGO", "Aankondiging gegunde opdracht"],
    ["AAW", "Aankondiging van een wijziging"],
  ],
};

export const PROCEDURES: CodeTable = {
  param: "procedure",
  rows: [
    ["OPE", "Openbaar"],
    ["NOP", "Niet-openbaar"],
    ["CCD", "Concurrentiegerichte dialoog"],
    ["OMB", "Mededingingsprocedure met onderhandeling"],
    ["OZB", "Onderhandelingsprocedure zonder voorafgaande oproep"],
    ["OHP", "Onderhandse procedure"],
    ["OH", "Open House"],
    ["INP", "Innovatiepartnerschap"],
    ["CA", "Concurrentiegerichte aanbesteding"],
    ["APM", "Andere procedure in meerdere fasen"],
    ["APE", "Andere procedure in één fase"],
    ["VUB", "Verzoek om uitdrukking van belangstelling"],
  ],
};

export const CONTRACT_TYPES: CodeTable = {
  param: "typeOpdracht",
  rows: [
    ["W", "Werken"],
    ["D", "Diensten"],
    ["L", "Leveringen"],
  ],
};

export const SCOPES: CodeTable = {
  param: "niveau",
  rows: [
    ["EU", "Europees"],
    ["NL", "Nationaal"],
  ],
};

export const NATURES: CodeTable = {
  param: "aard",
  rows: [
    ["OOP", "Overheidsopdracht"],
    ["OPD", "Opdracht"],
    ["RAA", "Raamovereenkomst"],
    ["ERK", "Erkenningsregeling"],
    ["CCO", "Concessieovereenkomst"],
    ["PRV", "Prijsvraag"],
    ["IDA", "Dynamisch aankoopsysteem"],
  ],
};

export const BUYER_TYPES: CodeTable = {
  param: "soortOpdrachtgever",
  rows: [
    ["cga", "Centrale overheidsinstantie"],
    ["def-cont", "Opdrachtnemer defensie"],
    ["spec-rights-entity", "Entiteit met bijzondere of exclusieve rechten"],
    ["eu-ins-bod-ag", "Instelling, orgaan of agentschap van de EU"],
    ["org-sub", "Organisatie met toegekend recht"],
    ["pub-undert", "Overheidsonderneming"],
    ["body-pl", "Publiekrechtelijke instelling"],
    ["ra", "Regionale of plaatselijke instantie"],
  ],
};

/** Provinces by NUTS 2 code; the filter is on the place of performance, not the buyer's seat. */
export const REGIONS: CodeTable = {
  param: "regio",
  rows: [
    ["NL11", "Groningen"],
    ["NL12", "Friesland"],
    ["NL13", "Drenthe"],
    ["NL21", "Overijssel"],
    ["NL22", "Gelderland"],
    ["NL23", "Flevoland"],
    ["NL32", "Noord-Holland"],
    ["NL34", "Zeeland"],
    ["NL35", "Utrecht"],
    ["NL36", "Zuid-Holland"],
    ["NL41", "Noord-Brabant"],
    ["NL42", "Limburg"],
  ],
};

/**
 * NUTS 2024 renumbered Utrecht (NL31 → NL35) and Zuid-Holland (NL33 → NL36), sub-regions included, and NUTS 2021 and
 * 2024 renumbered single sub-regions elsewhere (Eurostat correspondence tables). A publication keeps the code of its day and the filter matches it literally, without overlap (2026-12-22: NL35 3 369 + NL31 1 169 =
 * 4 538 for both), so each asks for both.
 */
const RENUMBERED: readonly (readonly [now: string, old: string])[] = [
  ["NL35", "NL31"],
  ["NL350", "NL310"],
  ["NL36", "NL33"],
  ["NL361", "NL332"],
  ["NL362", "NL333"],
  ["NL363", "NL337"],
  ["NL364", "NL33A"],
  ["NL365", "NL33B"],
  ["NL366", "NL33C"],
  ["NL114", "NL111"],
  ["NL115", "NL113"],
  ["NL127", "NL124"],
  ["NL128", "NL125"],
  ["NL32A", "NL324"],
  ["NL32B", "NL329"],
  ["NL415", "NL412"],
  ["NL416", "NL413"],
];
const BOTH: ReadonlyMap<string, readonly string[]> = new Map(RENUMBERED.flatMap((pair) => pair.map((code) => [code, pair] as const)));

/** The codes one NUTS code stands for, the present one first. */
export function nutsVintages(code: string): readonly string[] {
  return BOTH.get(code) ?? [code];
}

/** Names people use that the table's label does not carry, folded. */
const ALIASES: ReadonlyMap<string, string> = new Map([
  ["fryslan", "NL12"],
  ["nholland", "NL32"],
  ["zholland", "NL36"],
  ["nbrabant", "NL41"],
]);

const indexes = new WeakMap<CodeTable, ReadonlyMap<string, string>>();

/** Folded code and folded label → code, built once per table. */
function index(t: CodeTable): ReadonlyMap<string, string> {
  let m = indexes.get(t);
  if (!m) {
    m = new Map(t.rows.flatMap(([code, label]) => [[fold(code), code] as const, [fold(label), code] as const]));
    indexes.set(t, m);
  }
  return m;
}

export function codeError(t: CodeTable, value: string): ToolInputError {
  const near = closest(value, t.rows.map((r) => r[1]));
  const list = t.rows.map(([c, l]) => `${c} ${l}`).join(", ");
  return inputError(`${t.param} "${value}" is not a known code`, near.length ? `Did you mean ${near.join(", ")}? Codes: ${list}.` : `Codes: ${list}.`);
}

/** The code for a code or label, or undefined. */
export function lookupCode(t: CodeTable, value: string): string | undefined {
  const k = fold(value);
  return index(t).get(k) ?? (t === REGIONS ? ALIASES.get(k) : undefined);
}

/** The code for a code or label; ToolInputError listing the codes otherwise. */
export function resolveCode(t: CodeTable, value: string): string {
  const why = t.refused?.get(fold(value));
  if (why) throw inputError(`${t.param} "${value}" cannot be filtered on: ${why}`);
  const code = lookupCode(t, value);
  if (code === undefined) throw codeError(t, value);
  return code;
}

/** Label of a code, or the code itself when unknown. */
export function labelOf(t: CodeTable, code: string): string {
  return t.rows.find((r) => r[0] === code)?.[1] ?? code;
}
