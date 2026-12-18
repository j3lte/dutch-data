/** One version (toestand) of a regeling as the BWB SRU index lists it. */
export interface BwbVersion {
  bwbId: string;
  titel: string;
  /** Not in SRU records; filled by the local index from the toestand when cheap. */
  citeertitel?: string;
  /** Not in SRU records (only searchable via `overheidbwb.afkorting`); see sru.ts. */
  afkorting?: string;
  type: string;
  authority?: string;
  rechtsgebied: string[];
  overheidsdomein: string[];
  /** ISO date the version takes effect. */
  geldigVanaf: string;
  /** ISO date it stops being valid; null when open-ended (SRU says 9999-12-31). */
  geldigTot: string | null;
  zichtVanaf: string;
  toestandUri: string;
  /** Repository XML of this version. */
  xmlUrl: string;
  modified: string;
}
