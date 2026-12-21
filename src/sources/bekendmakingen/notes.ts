/** What the bekendmakingen tools share: the callers (cache file, breakers), the attribution and the result notes (English). */
import type { KoopSruCaller } from "../shared/koop-sru.ts";
import type { PdokCaller } from "../shared/pdok.ts";

export const SOURCE = "bekendmakingen";
export const PDOK_CALLER: PdokCaller = { source: SOURCE, breakerKey: "bekendmakingen-pdok" };
/** Its own breaker: a tk-sru outage count must not cut this source off, and the other way round (the throttle is shared). */
export const SRU_CALLER: KoopSruCaller = { source: SOURCE, breakerKey: "bekendmakingen-sru", label: "bekendmakingen search" };
export const BRON = "officielebekendmakingen.nl (KOOP), CC0";
export const ZOEK_HOST = "https://zoek.officielebekendmakingen.nl";

export const SRU_HINT = 'Use plain words or "quoted phrases"; narrow with blad, organisatie, soort, van/tot.';
export const NOTE_CAP = "Only the first 10 000 hits can be paged; narrow with van/tot.";
export const NOTE_GEO = "Matched by point and by street name: publications that mark only a wider area, or no location, are missed. For a whole gemeente use organisatie + soort without bij.";
export const NOTE_ORG = "organisatie counts include courts, agencies and other bodies; add blad or organisatietype to limit them.";
export const NOTE_ESTIMATE = "totaal is the server's estimate.";
