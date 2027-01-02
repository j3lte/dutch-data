/** Source-agnostic name helpers: comparing Dutch region/measure titles and splitting user lists. */

const DIACRITICS = /[\u0300-\u036f]/g;
const SPACES = /\s+/g;
const CURLY_QUOTES = /[\u2018\u2019`]/g;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;
const NON_SLUG = /[^a-z0-9]+/g;
const EDGE_UNDERSCORES = /^_+|_+$/g;
const PERCENT = /%/g;
const EURO = /€/g;
const TRAILING_PARENS = /\s*\([^)]*\)\s*$/;

/** Lower case, no diacritics, single spaces: for comparing names. */
export function norm(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(DIACRITICS, "").replace(SPACES, " ").trim();
}

const BRACKETS = /\([^()]*\)/g;
const LIMBURG = "(li)";

/**
 * `norm` for comparing whole names: CBS wrote "Bergen (NH.)" and "Bergen (L.)" up to 2026, and writes "Bergen (NH)" and
 * "Bergen (LI)" from 2027; other registers have "(NH)" and "(L)".
 */
export function nameKey(s: string): string {
  return norm(s).replace(BRACKETS, (b) => {
    const bare = b.replaceAll(".", "");
    return bare === LIMBURG ? "(l)" : bare;
  });
}

const LIMBURG_SUFFIX = /\((li?)\.?\)/i;

/** A name in each way a register may have it, for a request that asks for the whole name: "Bergen (LI)" is "Bergen (L)" too. */
export function spellings(name: string): string[] {
  const other = name.replace(LIMBURG_SUFFIX, (_, l: string) => (l.length === 1 ? "(LI)" : "(L)"));
  return other === name ? [name] : [name, other];
}

/** How registers write the provincie after a name that several places have; the "(OV)" of CBS in 2027 is its "(O.)" of 2026. */
const PROVINCE_SUFFIXES: readonly (readonly string[])[] = [
  ["gr", "gn", "groningen"],
  ["f", "fr", "frl", "fryslan", "friesland"],
  ["dr", "drenthe"],
  ["o", "ov", "overijssel"],
  ["fl", "flevoland"],
  ["gld", "gelderland"],
  ["u", "ut", "utrecht"],
  ["nh", "noord-holland"],
  ["zh", "zuid-holland"],
  ["z", "zl", "zeeland"],
  ["nb", "noord-brabant"],
  ["l", "li", "lb", "limburg"],
];
const PROVINCE_OF: ReadonlyMap<string, number> = new Map(PROVINCE_SUFFIXES.flatMap((forms, i) => forms.map((f) => [`(${f})`, i] as const)));

/** The provincie that the suffix of a name stands for, as an index; undefined for no suffix or another one ("(gemeente)"). */
function provinceOf(name: string): number | undefined {
  return PROVINCE_OF.get(nameKey(TRAILING_PARENS.exec(name)?.[0] ?? "").replace(" ", "-"));
}

/** Whether two names say that they lie in different provincies: "Rijswijk (NB)" is not "Rijswijk (ZH.)". */
export function inOtherProvince(a: string, b: string): boolean {
  const [x, y] = [provinceOf(a), provinceOf(b)];
  return x !== undefined && y !== undefined && x !== y;
}

/** norm, plus curly quotes and backticks as a straight `'` (court and person names: "’s-Hertogenbosch"). */
export function normQuotes(s: string): string {
  return norm(s).replace(CURLY_QUOTES, "'");
}

/** `s` as a literal inside a RegExp (every syntax character escaped). */
export function escapeRegExp(s: string): string {
  return s.replace(REGEX_SPECIAL, "\\$&");
}

/** Column key from a title: `Aantal inwoners (%)` → `aantal_inwoners_pct`. */
export function slug(s: string): string {
  return s.toLowerCase().replace(PERCENT, "pct").replace(EURO, "eur").normalize("NFD").replace(DIACRITICS, "").replace(NON_SLUG, "_").replace(EDGE_UNDERSCORES, "");
}

/** Common names that differ from the CBS/Politie title (the provincie is "Fryslân" there). */
const ALIAS: ReadonlyMap<string, string> = new Map(Object.entries({
  "den haag": "'s-gravenhage",
  "the hague": "'s-gravenhage",
  "den bosch": "'s-hertogenbosch",
  friesland: "fryslan",
  // failed on politie_find_region, cbs_region and overheid_query gebied (issue #72 measurement)
  ljouwert: "leeuwarden",
}));
const ALIAS_PHRASE = new RegExp(`\\b(?:${[...ALIAS.keys()].join("|")})\\b`, "g");

/** `placeAlias` for names inside a longer lower-case text ("spui den haag" → "spui 's-gravenhage"), whole words only. */
export function aliasPhrases(s: string): string {
  return s.replace(ALIAS_PHRASE, (name) => ALIAS.get(name) ?? name);
}

/** "'s-" as people type it: with a straight, curly or back quote, a space for the hyphen, or only "s " / "s-". */
const LEADING_S = /^(?:['’‘`]s|s)[- ](?=\S)/;

/** Titles carry suffixes ("Utrecht (PV)", "Utrecht (gemeente)", "Hengelo (O.)"): strip them, apply aliases. */
export function base(s: string): string {
  const b = norm(s.replace(TRAILING_PARENS, "")).replace(LEADING_S, "'s-");
  return ALIAS.get(b) ?? b;
}

/**
 * Those called `name`: by the whole name, else without its suffix ("Bergen" is "Bergen (L.)" and "Bergen (NH.)"), but
 * never one of another provincie.
 */
export function called<T extends { naam: string }>(list: readonly T[], name: string): T[] {
  const key = nameKey(name);
  const whole = list.filter((x) => nameKey(x.naam) === key);
  if (whole.length) return whole;
  const b = base(name);
  return list.filter((x) => base(x.naam) === b && !inOtherProvince(name, x.naam));
}

/** What a common or regional name stands for ("Ljouwert" → "leeuwarden", "Friesland" → "fryslan"); undefined when it has no alias. */
export function placeAlias(s: string): string | undefined {
  return ALIAS.get(norm(s));
}

/** Split on commas outside parentheses ("Utrecht (PV),Utrecht" → 2 parts); empty parts are dropped. */
export function splitList(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      const part = s.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const last = s.slice(start).trim();
  if (last) out.push(last);
  return out;
}

// the lookbehind keeps this linear: a run of spaces is tried from its start only
const TRAILING_SPACE = /(?<![ \t])[ \t]+\n/g;
const BLANK_LINES = /\n{3,}/g;

/** Plain text without spaces at line ends and with at most one blank line in a row. */
export function tidyLines(s: string): string {
  return s.replace(TRAILING_SPACE, "\n").replace(BLANK_LINES, "\n\n").trim();
}
