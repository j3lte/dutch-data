/** Counts of the matching rows per substance, form, holder or dispensing status. */
import type { Register } from "./file.ts";
import { norm } from "../../lib/text.ts";

export const PER = ["stof", "vorm", "houder", "aflevering"] as const;
export type Per = (typeof PER)[number];

const MAX_GROUPS = 25;

/** The names one row counts under. */
const NAMES: Readonly<Record<Per, (reg: Register, row: number) => readonly string[]>> = {
  stof: (reg, i) => (reg.stof[i] ?? []).map((id) => reg.dict.stof[id] as string),
  vorm: (reg, i) => [reg.dict.vorm[reg.vorm[i] as number] || "(not filled in)"],
  houder: (reg, i) => [reg.dict.houder[reg.houder[i] as number] as string],
  aflevering: (reg, i) => (reg.dict.aflevering[reg.aflevering[i] as number] as string).split("; "),
};

const NOTES: Partial<Record<Per, string>> = {
  stof: "A registration with several substances counts under each.",
  aflevering: "A registration with several statuses (by pack size) counts under each.",
};

export function breakdown(reg: Register, rows: readonly number[], per: Per) {
  // grouped regardless of case ("B.V." and "b.v." are one holder), shown as first seen
  const groups = new Map<string, { naam: string; aantal: number }>();
  for (const row of rows) {
    for (const naam of NAMES[per](reg, row)) {
      const key = norm(naam);
      const group = groups.get(key);
      if (group) group.aantal++;
      else groups.set(key, { naam, aantal: 1 });
    }
  }
  const sorted = [...groups.values()].sort((a, b) => b.aantal - a.aantal || a.naam.localeCompare(b.naam, "nl"));
  const note = NOTES[per];
  return { per, groepenTotaal: sorted.length, groepen: sorted.slice(0, MAX_GROUPS), ...(note ? { toelichting: note } : {}) };
}
