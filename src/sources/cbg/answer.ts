/** What every answer carries, and how a row is shown. */
import { SITE, type Register } from "./file.ts";

export const PUBLISHER = "College ter Beoordeling van Geneesmiddelen (CBG), Geneesmiddeleninformatiebank";
export const CAVEAT = "Register data, not medical advice. The leaflet (bijsluiter) is decisive; a pharmacist or doctor answers personal questions.";
export const AVAILABILITY = "Registered means it may be sold, not that it is for sale or reimbursed; shortages and prices are not in the register.";

export function frame(reg: Register): { bron: { naam: string; url: string; bestandVan: string | null; licentie: string }; letOp: string } {
  return { bron: { naam: PUBLISHER, url: SITE, bestandVan: reg.bestandVan, licentie: "CC0 1.0" }, letOp: CAVEAT };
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

function substances(reg: Register, i: number): string {
  const all = values(reg, "stof", reg.stof[i] ?? []);
  const shown = all.slice(0, MAX_SUBSTANCES).join("; ");
  return all.length > MAX_SUBSTANCES ? `${shown}; +${all.length - MAX_SUBSTANCES} more` : shown;
}

export function shortRow(reg: Register, i: number) {
  return {
    nummer: reg.nummer[i] as string,
    naam: reg.naam[i] as string,
    houder: value(reg, "houder", reg.houder[i]),
    stoffen: substances(reg, i),
    vorm: value(reg, "vorm", reg.vorm[i]),
    aflevering: value(reg, "aflevering", reg.aflevering[i]),
    pagina: url(reg.pagina[i] as string),
  };
}
