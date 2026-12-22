/** What every answer carries, and how a row is shown. */
import { SITE, type Register } from "./file.ts";

export const PUBLISHER = "College ter Beoordeling van Geneesmiddelen (CBG), Geneesmiddeleninformatiebank";
export const CAVEAT = "Register data, not medical advice. The leaflet (bijsluiter) is decisive; a pharmacist or doctor answers personal questions.";
export const AVAILABILITY = "Registered means it may be sold, not that it is for sale or reimbursed; shortages and prices are not in the register.";

export function frame(reg: Register): { bron: { naam: string; url: string; bestandVan: string | null; licentie: string }; letOp: string; onvolledig?: string } {
  const lost = reg.overgeslagen;
  return {
    bron: { naam: PUBLISHER, url: SITE, bestandVan: reg.bestandVan, licentie: "CC0 1.0" },
    letOp: CAVEAT,
    ...(lost ? { onvolledig: `${lost} ${lost === 1 ? "line" : "lines"} of the register file could not be read and ${lost === 1 ? "is" : "are"} missing from this answer: a product not found here may be on such a line.` } : {}),
  };
}

export function fileOf(reg: Register): string {
  return reg.bestandVan ? `the register file of ${reg.bestandVan}` : "the register file";
}

export function url(stored: string): string | null {
  if (stored === "") return null;
  return stored.startsWith("~") ? `${SITE}${stored.slice(1)}` : stored;
}

export function value(reg: Register, dict: keyof Register["dict"], id: number | undefined): string | null {
  return (id === undefined ? undefined : reg.dict[dict][id]) || null;
}

export function values(reg: Register, dict: keyof Register["dict"], ids: readonly number[]): string[] {
  return ids.map((id) => reg.dict[dict][id] as string);
}

/** A combination of 40 allergens or amino acids must not fill the answer. */
const MAX_SUBSTANCES = 6;

export function substances(reg: Register, i: number): string {
  const all = values(reg, "stof", reg.stof[i] ?? []);
  const shown = all.slice(0, MAX_SUBSTANCES).join("; ");
  return all.length > MAX_SUBSTANCES ? `${shown}; +${all.length - MAX_SUBSTANCES} more` : shown;
}

/** What tells rows with one number and name apart, in the reader's words. */
const DIFFERENCES: readonly (readonly [string, (reg: Register, i: number) => unknown])[] = [
  ["werkzame stoffen", (reg, i) => reg.stof[i]],
  ["hulpstoffen", (reg, i) => reg.hulp[i]],
  ["vorm", (reg, i) => reg.vorm[i]],
  ["toediening", (reg, i) => reg.route[i]],
  ["houder", (reg, i) => reg.houder[i]],
  ["inschrijvingsdatum", (reg, i) => reg.ingeschreven[i]],
  ["extra monitoring", (reg, i) => reg.monitoring[i]],
];

/** The other rows with this row's number and name; rows are in name order, so they are next to it. */
function twins(reg: Register, i: number): number[] {
  const out: number[] = [];
  for (const step of [-1, 1]) for (let j = i + step; reg.naam[j] === reg.naam[i]; j += step) if (reg.nummer[j] === reg.nummer[i]) out.push(j);
  return out;
}

export function sameName(reg: Register, i: number): { zelfdeNaam?: string } {
  const others = twins(reg, i);
  if (others.length === 0) return {};
  const differ = DIFFERENCES.filter(([, of]) => others.some((j) => JSON.stringify(of(reg, j)) !== JSON.stringify(of(reg, i)))).map(([name]) => name);
  const what = differ.length ? `they differ in ${differ.join(", ")}` : "the register file shows no difference between them";
  return { zelfdeNaam: `${others.length + 1} register entries with this number and name, separate pages for one authorisation: ${what}.` };
}

/** Said wherever such a number is shown. */
export function numberNote(numbers: readonly string[]): string | undefined {
  if (!numbers.some((n) => /\/\/|=/.test(n))) return undefined;
  return "A number with // is a parallel import (the same medicine imported from another EU country), with = a duplicate registration (a copy, often a store's own brand); the part after it is the registration it comes from.";
}

/** Homeopathic products (RVH) are marked wherever a product is shown. */
export function homeopathic(reg: Register, i: number): { homeopathisch?: true } {
  return reg.soort[i] === "RVH" ? { homeopathisch: true } : {};
}

export function kind(reg: Register, i: number): { soort: string; homeopathisch?: true } {
  return { soort: reg.soort[i] as string, ...homeopathic(reg, i) };
}

/** null: the file says neither yes nor no. */
export function monitoring(reg: Register, i: number): boolean | null {
  const stored = reg.monitoring[i];
  return stored === 1 ? true : stored === 0 ? false : null;
}

export function shortRow(reg: Register, i: number) {
  return {
    nummer: reg.nummer[i] as string,
    naam: reg.naam[i] as string,
    ...homeopathic(reg, i),
    houder: value(reg, "houder", reg.houder[i]),
    stoffen: substances(reg, i),
    vorm: value(reg, "vorm", reg.vorm[i]),
    aflevering: value(reg, "aflevering", reg.aflevering[i]),
    pagina: url(reg.pagina[i] as string),
    ...sameName(reg, i),
  };
}
