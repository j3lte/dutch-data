/**
 * Names of DUO's numeric codes. DUO publishes no code list: these were found by comparing the datastore per school with
 * DUO's own files that have named columns (schooladviezen 2021-2022 to 2024-2025: 89-99% of about 6 300 schools per
 * code) and per school with the test names of wpo-eindscores (doorstroomtoets 2021, 2023, 2024: every school).
 */
const ADVICE: Record<number, string> = {
  1: "VSO",
  2: "PRO",
  3: "VMBO-B",
  4: "VMBO-B/K",
  5: "VMBO-K",
  6: "VMBO-K/GT",
  7: "VMBO-GT",
  8: "VMBO-GT/HAVO",
  9: "HAVO",
  10: "HAVO/VWO",
  11: "VWO",
};

export const adviceName = (code: number): string => ADVICE[code] ?? `onbekend (code ${code})`;

export const ADVICE_NOTE =
  "Advice names were derived by comparing DUO's figures with its own named files, not from a published code list: checked for 2021-2022 to " +
  "2024-2025; for older years the same codes are assumed (their shares run on smoothly). Code 12 matches no advice type.";

const TESTS: Record<string, string> = { "0011": "CET", "0012": "ROUTE 8", "0013": "IEP", "0014": "DIA", "0016": "AMN", "0017": "DOE", "0018": "LIB" };

export const TEST_NOTE = `DOORSTROOMTOETS_PO codes, derived by comparison with wpo-eindscores, not from a published list: ${Object.entries(TESTS)
  .map(([code, name]) => `${code} ${name}`)
  .join(", ")}; others unknown.`;
