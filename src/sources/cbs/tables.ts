/** Constants shared across the cbs modules. A leaf: imports nothing, so any module may import it without a cycle. */

/** Bevolking op 1 januari en gemiddeld; geslacht, leeftijd en regio (single years 0–104, 105+). */
export const T_BEV = "03759ned";
/** Titles of the yearly "Kerncijfers wijken en buurten" tables. */
export const KWB = /^Kerncijfers wijken en buurten \d{4}$/;
/** Titles of the yearly "Gebieden in Nederland" classifications. */
export const GEBIEDEN = /^Gebieden in Nederland \d{4}$/;
/** From this year on "Gebieden in Nederland" has Observations on v4; the older tables v4 lists answer 404 there (checked 2026-12-19), so they are read through v3. */
export const V4_DATA_FROM = 2013;
/** Separators between the words of a search query. */
export const WORD_SPLIT = /[\s,;]+/;

/** Geo level → code prefix. select.ts adds the plurals and the other region types as aliases. */
export const LEVEL_PREFIX = { gemeente: "GM", provincie: "PV", wijk: "WK", buurt: "BU", corop: "CR", landsdeel: "LD", woonplaats: "WP" } as const;
