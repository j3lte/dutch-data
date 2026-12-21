/**
 * Which years each KNMI station has data for, and in which provincie it stands. Static: the klimatologie scripts have
 * no station metadata beyond the header. Built 2026-12-21 by probing the daily endpoint with one day per year
 * (15 January and 15 July, 1901…2026, `stns=ALL&vars=TG:RH:FG`): `sinds` = first and `tot` = last year with any
 * non-null value; a last year of 2026 means active (`tot` null). Provincie by PDOK reverse lookup (gemeente within
 * 3 km), spelled as src/lib/provinces.ts does; null = offshore. Re-run the probe when KNMI adds or closes a station.
 */
import type { Provincie } from "../../lib/provinces.ts";

export interface StationHistory {
  sinds: number;
  /** Last year with data; null while the station is active. */
  tot: number | null;
  provincie: Provincie | null;
}

export const HISTORY: Readonly<Record<number, StationHistory>> = {
  209: { sinds: 2001, tot: null, provincie: "Noord-Holland" },
  210: { sinds: 1951, tot: 2016, provincie: "Zuid-Holland" },
  215: { sinds: 2015, tot: null, provincie: "Zuid-Holland" },
  225: { sinds: 1971, tot: null, provincie: "Noord-Holland" },
  235: { sinds: 1906, tot: null, provincie: "Noord-Holland" },
  240: { sinds: 1951, tot: null, provincie: "Noord-Holland" },
  242: { sinds: 1996, tot: null, provincie: "Friesland" },
  248: { sinds: 1995, tot: null, provincie: "Noord-Holland" },
  249: { sinds: 1999, tot: null, provincie: "Noord-Holland" },
  251: { sinds: 1994, tot: null, provincie: "Friesland" },
  257: { sinds: 2001, tot: null, provincie: "Noord-Holland" },
  258: { sinds: 2006, tot: null, provincie: "Flevoland" },
  260: { sinds: 1901, tot: null, provincie: "Utrecht" },
  265: { sinds: 1952, tot: 2008, provincie: "Utrecht" },
  267: { sinds: 1990, tot: null, provincie: "Friesland" },
  269: { sinds: 1990, tot: null, provincie: "Flevoland" },
  270: { sinds: 1951, tot: null, provincie: "Friesland" },
  273: { sinds: 1989, tot: null, provincie: "Flevoland" },
  275: { sinds: 1954, tot: null, provincie: "Gelderland" },
  277: { sinds: 1991, tot: null, provincie: "Groningen" },
  278: { sinds: 1990, tot: null, provincie: "Overijssel" },
  279: { sinds: 1990, tot: null, provincie: "Drenthe" },
  280: { sinds: 1906, tot: null, provincie: "Drenthe" },
  283: { sinds: 1990, tot: null, provincie: "Gelderland" },
  285: { sinds: 1981, tot: null, provincie: "Groningen" },
  286: { sinds: 1990, tot: null, provincie: "Groningen" },
  290: { sinds: 1951, tot: null, provincie: "Overijssel" },
  308: { sinds: 1972, tot: null, provincie: "Zeeland" },
  310: { sinds: 1906, tot: null, provincie: "Zeeland" },
  311: { sinds: 1997, tot: 2016, provincie: "Zeeland" },
  312: { sinds: 1982, tot: null, provincie: null },
  313: { sinds: 1997, tot: null, provincie: null },
  315: { sinds: 1997, tot: null, provincie: "Zeeland" },
  316: { sinds: 1983, tot: null, provincie: "Zeeland" },
  319: { sinds: 1991, tot: null, provincie: "Zeeland" },
  323: { sinds: 1990, tot: null, provincie: "Zeeland" },
  324: { sinds: 1998, tot: null, provincie: "Zeeland" },
  330: { sinds: 1971, tot: null, provincie: "Zuid-Holland" },
  331: { sinds: 1981, tot: null, provincie: "Zeeland" },
  340: { sinds: 1995, tot: null, provincie: "Noord-Brabant" },
  343: { sinds: 1992, tot: null, provincie: "Zuid-Holland" },
  344: { sinds: 1957, tot: null, provincie: "Zuid-Holland" },
  348: { sinds: 1986, tot: null, provincie: "Utrecht" },
  350: { sinds: 1951, tot: null, provincie: "Noord-Brabant" },
  356: { sinds: 1990, tot: null, provincie: "Gelderland" },
  370: { sinds: 1951, tot: null, provincie: "Noord-Brabant" },
  375: { sinds: 1952, tot: null, provincie: "Noord-Brabant" },
  377: { sinds: 1999, tot: null, provincie: "Limburg" },
  380: { sinds: 1906, tot: null, provincie: "Limburg" },
  391: { sinds: 1990, tot: 2025, provincie: "Limburg" },
  392: { sinds: 2025, tot: null, provincie: "Limburg" },
};

export function historyOf(code: number): StationHistory | undefined {
  return HISTORY[code];
}
