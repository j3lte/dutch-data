/** The 12 Dutch provinces as people write them; PDOK and the Basisregistraties spell Friesland "Fryslân". */
export const PROVINCIES = ["Groningen", "Friesland", "Drenthe", "Overijssel", "Flevoland", "Gelderland", "Utrecht", "Noord-Holland", "Zuid-Holland", "Zeeland", "Noord-Brabant", "Limburg"] as const;
export type Provincie = (typeof PROVINCIES)[number];

const OFFICIAL: Partial<Record<Provincie, string>> = { Friesland: "Fryslân" };

/** The official name, as PDOK's locatieserver knows it. */
export function officialProvince(p: Provincie): string {
  return OFFICIAL[p] ?? p;
}
