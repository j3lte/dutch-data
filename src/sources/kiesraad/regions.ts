/** Names and codes to regions: a gemeente of one election, and a provincie, waterschap or openbaar lichaam. */
import { inputError } from "../../core/errors.ts";
import { closest, fold } from "../../lib/closest.ts";
import { placeVariants, WATER_BOARD_PREFIXES } from "../../lib/org-name.ts";
import { words } from "../../lib/prefix-pick.ts";
import { base } from "../../lib/text.ts";

export interface Place {
  /** GM code; "" where the upstream gives none. */
  code: string;
  naam: string;
}

export interface Places<T extends Place> {
  all: readonly T[];
  byCode: ReadonlyMap<string, T>;
  byName: ReadonlyMap<string, readonly T[]>;
}

/** Names fold without diacritics and punctuation; "Hengelo (O)" also answers to "Hengelo". */
function nameKeys(naam: string): string[] {
  const full = fold(naam);
  const bare = fold(base(naam));
  return bare === full ? [full] : [full, bare];
}

export function indexPlaces<T extends Place>(all: readonly T[]): Places<T> {
  const byCode = new Map<string, T>();
  const byName = new Map<string, T[]>();
  for (const place of all) {
    if (place.code !== "") byCode.set(place.code, place);
    for (const key of nameKeys(place.naam)) {
      const list = byName.get(key);
      if (list) list.push(place);
      else byName.set(key, [place]);
    }
  }
  return { all, byCode, byName };
}

const GM = /^(?:gm|g)?\s?(\d{1,4})$/i;
const KIND = /^gemeente\s+/i;
const BRACKETED = /\s*\([^()]*\)\s*$/;

interface Double {
  code: string;
  /** `words` of the name. */
  naam: string;
  provincie: keyof typeof SHORT;
  /** Last year it voted under this name. */
  tot: number;
}

/** How people add the provincie to a name, as `words`. */
const SHORT = {
  Fryslân: ["f", "fr", "fryslan", "friesland"],
  Gelderland: ["g", "gld", "gelderland"],
  Overijssel: ["o", "ov", "overijssel"],
  Utrecht: ["u", "ut", "utrecht"],
  "Noord-Holland": ["nh", "noord holland"],
  "Zuid-Holland": ["zh", "zuid holland"],
  "Noord-Brabant": ["nb", "noord brabant"],
  Limburg: ["l", "lb", "li", "limburg"],
} as const;

/** Gemeenten that shared a name, from the exports since 1918. */
const DOUBLES: readonly Double[] = (
  [
    ["GM0373", "bergen", "Noord-Holland", 9999],
    ["GM0893", "bergen", "Limburg", 9999],
    ["GM0164", "hengelo", "Overijssel", 9999],
    ["GM0248", "hengelo", "Gelderland", 2004],
    ["GM0888", "beek", "Limburg", 9999],
    ["GM1247", "beek", "Noord-Brabant", 1950],
    ["GM0417", "laren", "Noord-Holland", 9999],
    ["GM0259", "laren", "Gelderland", 1971],
    ["GM0603", "rijswijk", "Zuid-Holland", 9999],
    ["GM0842", "rijswijk", "Noord-Brabant", 1972],
    ["GM0089", "sloten", "Fryslân", 1982],
    ["GM1181", "sloten", "Noord-Holland", 1918],
    ["GM0619", "valkenburg", "Zuid-Holland", 2004],
    ["GM1252", "valkenburg", "Limburg", 1939],
  ] as const
).map(([code, naam, provincie, tot]) => ({ code, naam, provincie, tot }));

const DOUBLE_BY_CODE: ReadonlyMap<string, Double> = new Map(DOUBLES.map((d) => [d.code, d]));
const DOUBLE_BY_INPUT: ReadonlyMap<string, string> = new Map(DOUBLES.flatMap((d) => SHORT[d.provincie].map((q) => [`${d.naam} ${q}`, d.code] as const)));

/** The GM code an input states itself, without any list: "153", "GM0153", "Bergen (L)", "Hengelo (O.)". */
export function statedCode(input: string): string | undefined {
  const digits = GM.exec(input.trim())?.[1];
  if (digits !== undefined) return `GM${digits.padStart(4, "0")}`;
  return DOUBLE_BY_INPUT.get(words(input).replace(KIND, ""));
}

function twin(hit: Place): string {
  const double = DOUBLE_BY_CODE.get(hit.code);
  if (hit.code === "") return hit.naam;
  return double === undefined ? `${hit.code} (${hit.naam})` : `${hit.code} (${hit.naam}, ${double.provincie})`;
}

/** The names to look for; a name without the addition in brackets only matches a place that has none. */
function spellings(input: string): { key: string; bare: boolean }[] {
  const typed = words(input).replace(KIND, "");
  const own = [input.replace(KIND, ""), typed, ...placeVariants(typed)].map((n) => ({ key: fold(n), bare: false }));
  const short = input.replace(KIND, "").replace(BRACKETED, "");
  return short === input.replace(KIND, "") ? own : [...own, { key: fold(short), bare: true }];
}

/** The gemeente `input` means, undefined when none; two of one name is an input error. */
export function pickGemeente<T extends Place>(input: string, places: Places<T>): T | undefined {
  const code = statedCode(input);
  if (code !== undefined) return places.byCode.get(code);
  for (const { key, bare } of spellings(input)) {
    const hits = places.byName.get(key)?.filter((h) => !bare || !BRACKETED.test(h.naam));
    if (!hits || hits.length === 0) continue;
    if (hits.length === 1) return hits[0];
    throw inputError(`"${input}" is ambiguous`, `Use a code: ${hits.map(twin).join(" or ")}.`);
  }
  return undefined;
}

/** For a plain name that only one gemeente of this election bears: who else went by it then. */
export function doubleNote(input: string, code: string, year: number): string[] {
  const own = DOUBLE_BY_CODE.get(code);
  if (own === undefined || statedCode(input) !== undefined) return [];
  const others = DOUBLES.filter((d) => d.naam === own.naam && d.code !== code && d.tot >= year);
  return others.map((d) => `This is ${code} in ${own.provincie}; ${d.code} in ${d.provincie} has the same name.`);
}

export interface Region {
  id: number;
  naam: string;
}

/** Short names of a provincie, as `regionKey`. */
const REGION_ALIASES: Readonly<Record<string, string>> = { brabant: "noordbrabant" };

/** "Hoogheemraadschap van Delfland" → "delfland", "Wetterskip Fryslân" → "fryslan". */
function regionKey(name: string): string {
  const w = words(name);
  const prefix = [...WATER_BOARD_PREFIXES, "provincie", "openbaar lichaam"].find((p) => w.startsWith(`${p} `));
  const rest = prefix === undefined ? w : w.slice(prefix.length + 1).replace(/^van /, "");
  const key = fold(base(rest));
  return REGION_ALIASES[key] ?? key;
}

/** One of an election's regions of a kind, by name; unknown is an input error with the nearest names. */
export function pickRegion(kind: string, input: string, options: readonly Region[]): Region {
  if (options.length === 0) throw inputError(`this election has no results per ${kind}`, "Leave it out, or take another election.");
  const wanted = regionKey(input);
  const hit = options.find((o) => regionKey(o.naam) === wanted);
  if (hit) return hit;
  const names = options.map((o) => o.naam);
  const near = closest(input, names);
  throw inputError(`unknown ${kind} "${input}"`, `${near.length > 0 ? "Did you mean" : "Options"}: ${(near.length > 0 ? near : names).join(", ")}.`);
}
