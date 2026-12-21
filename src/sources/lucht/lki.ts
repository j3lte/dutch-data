/** Luchtkwaliteitsindex (LKI): the API's own integer 1–11 per station and hour, and the five classes of it. */

export type LkiKlasse = "goed" | "matig" | "onvoldoende" | "slecht" | "zeer slecht";

/** Highest index of each class (luchtmeetnet.nl legend): 1–3 goed, 4–6 matig, 7–8 onvoldoende, 9–10 slecht, 11 zeer slecht. */
const CLASS_TOP: readonly (readonly [number, LkiKlasse])[] = [
  [3, "goed"],
  [6, "matig"],
  [8, "onvoldoende"],
  [10, "slecht"],
];

/** The class of an LKI value (decimals round up, as the index does); null for no value or a value below 1 (≤ 0). */
export function lkiKlasse(v: number | null | undefined): LkiKlasse | null {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return null;
  const level = Math.ceil(v);
  for (const [top, klasse] of CLASS_TOP) if (level <= top) return klasse;
  return "zeer slecht";
}

/** One line for every result that carries an LKI. */
export const LKI_NOTE =
  "LKI (luchtkwaliteitsindex) 1–11: the stof with the highest sub-index (NO2, PM10, PM2.5, O3) sets the index; decimals round up. Klasse: 1–3 goed, 4–6 matig, 7–8 onvoldoende, 9–10 slecht, 11 zeer slecht. " +
  "Bron: RIVM https://www.rivm.nl/publicaties/luchtkwaliteitsindex-aanbevelingen-voor-samenstelling-en-duiding, www.luchtmeetnet.nl.";
