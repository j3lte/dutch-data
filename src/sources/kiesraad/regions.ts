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

const GM = /^(?:gm|g)?(\d{4})$/i;
const KIND = /^gemeente\s+/i;
/** The two gemeenten called Bergen, as people tell them apart. */
const BERGEN: readonly [RegExp, string][] = [
  [/^bergen (?:nh|noord holland)$/, "GM0373"],
  [/^bergen (?:l|lb|limburg)$/, "GM0893"],
];

/** The GM code an input states itself, without any list: "0153", "GM0153", "Bergen (L)". */
export function statedCode(input: string): string | undefined {
  const digits = GM.exec(input.trim())?.[1];
  if (digits !== undefined) return `GM${digits}`;
  const q = words(input).replace(KIND, "");
  return BERGEN.find(([re]) => re.test(q))?.[1];
}

/** The gemeente `input` means, undefined when none; two of one name is an input error. */
export function pickGemeente<T extends Place>(input: string, places: Places<T>): T | undefined {
  const code = statedCode(input);
  if (code !== undefined) return places.byCode.get(code);
  const typed = words(input).replace(KIND, "");
  for (const name of [input.replace(KIND, ""), typed, ...placeVariants(typed)]) {
    const hits = places.byName.get(fold(name));
    if (!hits) continue;
    if (hits.length === 1) return hits[0];
    throw inputError(`"${input}" is ambiguous`, `Use a code: ${hits.map((h) => (h.code === "" ? h.naam : `${h.code} (${h.naam})`)).join(" or ")}${fold(name) === "bergen" ? "; GM0373 is Noord-Holland, GM0893 Limburg" : ""}.`);
  }
  return undefined;
}

export interface Region {
  id: number;
  naam: string;
}

/** "Hoogheemraadschap van Delfland" → "delfland", "Wetterskip Fryslân" → "fryslan". */
function regionKey(name: string): string {
  const w = words(name);
  const prefix = [...WATER_BOARD_PREFIXES, "provincie", "openbaar lichaam"].find((p) => w.startsWith(`${p} `));
  const rest = prefix === undefined ? w : w.slice(prefix.length + 1).replace(/^van /, "");
  return fold(base(rest));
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
