/** Tweede Kamer reference numbers, shared by the tools and the parsers. */

/** Zaak number, 2026Z12345. */
export const ZAAK_NR = /^\d{4}Z\d+$/i;
/** Document number, 2026D12345. */
export const DOC_NR = /^\d{4}D\d+$/i;
/** Activiteit number, 2026A12345, any case (user input). */
export const ACTIVITEIT_NR = /^\d{4}A\d+$/i;
/** Activiteit number as the official XML writes it: upper case only. */
export const ACTIVITEIT_NR_XML = /^\d{4}A\d+$/;
