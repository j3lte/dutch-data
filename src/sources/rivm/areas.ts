/**
 * Gemeenten, wijken and buurten of the tables with a WijkenEnBuurten dimension. Names resolve against the table's own
 * code list, filtered on the server (the full list is 18 000 entries): that way the codes always match the indeling.
 */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import { lit, or } from "../../lib/odata.ts";
import { base, norm, splitList } from "../../lib/text.ts";
import { anyKey, codes, type Code, type RivmError, type RivmFn, type RivmServices } from "./client.ts";

export const DIM = "WijkenEnBuurten";
export const NL_CODE = "NL01";
export const MAX_AREAS = 5;

export type Kind = "land" | "gemeente" | "wijk" | "buurt";

export interface Area {
  code: string;
  naam: string;
  soort: Kind;
  /** Another area the same name could have meant, not chosen. */
  ook?: string;
  /** Set when the name asked was only part of this area's name. */
  deel?: string;
}

const KEY_WIDTH = 10;
const CODE = /^(NL01|GM\d{4}|WK\d{4}[0-9A-Z]{2}|BU\d{4}[0-9A-Z]{4})$/;
const QUALIFIED = /^(.*?)\s*\((.*)\)$/;
const WIJK_NUMBER = /^wijk \d+\s+/i;
export const COUNTRY = /^(nl|nederland|the netherlands)$/i;

/** A region code as a `eq` filter must spell it. */
export function padKey(code: string): string {
  return code.padEnd(KEY_WIDTH);
}

export function kindOf(code: string): Kind {
  const p = code.slice(0, 2);
  return p === "GM" ? "gemeente" : p === "WK" ? "wijk" : p === "BU" ? "buurt" : "land";
}

export const NETHERLANDS: Area = { code: NL_CODE, naam: "Nederland", soort: "land" };

/** The wijk and gemeente a code sits in, smallest first, then Nederland. The code itself is not included. */
export function parentCodes(code: string): string[] {
  const out: string[] = [];
  if (code.startsWith("BU")) out.push(`WK${code.slice(2, 8)}`);
  if (code.startsWith("BU") || code.startsWith("WK")) out.push(`GM${code.slice(2, 6)}`);
  if (code !== NL_CODE) out.push(NL_CODE);
  return out;
}

function toArea(c: Code): Area {
  const code = c.key.trim();
  return { code, naam: c.title, soort: kindOf(code) };
}

/** All gemeenten of the table: title lookups and name resolving. */
export function gemeenten(table: string): Effect.Effect<Area[], RivmError, RivmServices> {
  return Effect.map(codes(table, DIM, "startswith(Key,'GM')"), (cs) => cs.map(toArea));
}

function byName(list: readonly Area[], name: string): Area[] {
  const n = norm(name);
  const exact = list.filter((a) => norm(a.naam) === n);
  if (exact.length) return exact;
  const b = base(name);
  return list.filter((a) => base(a.naam) === b);
}

function choices(list: readonly Area[], gms: ReadonlyMap<string, string>): string {
  return list
    .slice(0, 10)
    .map((a) => `${a.naam} (${gms.get(`GM${a.code.slice(2, 6)}`) ?? "?"}) [${a.code}]`)
    .join("; ");
}

/** Exact titles first, else titles containing the name (`whole` false). */
function closestTitles(list: readonly Area[], name: string): { named: Area[]; whole: boolean } {
  // "Wijk 07 Ter Apel" is called Ter Apel
  const n = norm(name);
  const titled = list.filter((a) => norm(a.naam) === n || norm(a.naam.replace(WIJK_NUMBER, "")) === n);
  const exact = titled.length ? titled : byName(list, name);
  return exact.length ? { named: exact, whole: true } : { named: [...list], whole: false };
}

/** A wijk wins over the buurt of the same name inside it. */
function preferWijk(list: readonly Area[]): Area[] {
  const wijken = list.filter((a) => a.soort === "wijk");
  const inWijk = new Set(wijken.map((a) => a.code.slice(2, 8)));
  return list.filter((a) => a.soort === "wijk" || !inWijk.has(a.code.slice(2, 8)));
}

/** The one chosen, saying which same-named buurten inside it were passed over. */
function chosen(hit: Area, named: readonly Area[]): Area {
  const others = named.filter((a) => a !== hit).map((a) => `${a.soort} ${a.naam} [${a.code}]`);
  return others.length ? { ...hit, ook: others.join("; ") } : hit;
}

/** A wijk or buurt by (part of) its name, within the gemeenten of `within` when given. */
const wijkBuurt = Effect.fn("rivm.wijkBuurt")(function* (table: string, name: string, gms: readonly Area[], within: readonly Area[]): RivmFn<Area> {
  const titles = `substringof(${lit(name.toLowerCase())},tolower(Title))`;
  const starts = within.flatMap((gm) => ["WK", "BU"].map((p) => `startswith(Key,'${p}${gm.code.slice(2)}')`));
  const scope = starts.length ? ` and ${or(starts)}` : "";
  const found = (yield* codes(table, DIM, `${titles}${scope}`)).map(toArea).filter((a) => a.soort === "wijk" || a.soort === "buurt");
  const { named, whole } = closestTitles(found, name);
  const hits = preferWijk(named);
  if (hits.length === 1) {
    const hit = chosen(hits[0] as Area, named);
    return whole ? hit : { ...hit, deel: name };
  }
  const names = new Map(gms.map((g) => [g.code, g.naam]));
  if (hits.length > 1) return yield* inputError(`"${name}" matches ${hits.length} wijken/buurten`, `Add the gemeente in brackets or pass a code: ${choices(hits, names)}.`);
  return yield* inputError(`no gemeente, wijk or buurt "${name}"`, "Check the spelling, or pass a CBS code (GM, WK or BU). A merged gemeente goes by its new name.");
});

/** One gemeente by name; an ambiguous name ("Bergen") lists the choices. */
export const gemeenteByName = Effect.fn("rivm.gemeenteByName")(function* (gms: readonly Area[], name: string): RivmFn<Area> {
  const hits = byName(gms, name);
  if (hits.length === 1) return hits[0] as Area;
  if (hits.length > 1) return yield* inputError(`"${name}" matches several gemeenten`, `Use one of: ${hits.map((a) => `${a.naam} [${a.code}]`).join("; ")}.`);
  return yield* inputError(`no gemeente "${name}"`, "Check the spelling, or pass a GM code. A merged gemeente goes by its new name.");
});

/** "Jordaan (Amsterdam)", a gemeente, or a wijk/buurt name. */
const resolveName = Effect.fn("rivm.resolveName")(function* (table: string, input: string, gms: readonly Area[]): RivmFn<Area> {
  const whole = byName(gms, input);
  if (whole.length) return yield* gemeenteByName(gms, input);
  const q = QUALIFIED.exec(input);
  const within = q ? byName(gms, q[2] as string) : [];
  return yield* wijkBuurt(table, q && within.length ? (q[1] as string) : input, gms, within);
});

/** Codes → areas with titles: gemeenten from their list, wijken and buurten in one request. */
export const areasByCode = Effect.fn("rivm.areasByCode")(function* (table: string, wanted: readonly string[], gms: readonly Area[]): RivmFn<Area[]> {
  const known = new Map<string, Area>([[NL_CODE, NETHERLANDS]]);
  for (const g of gms) known.set(g.code, g);
  const rest = wanted.filter((c) => !known.has(c));
  if (rest.length) for (const c of yield* codes(table, DIM, anyKey("Key", rest.map(padKey)))) known.set(c.key.trim(), toArea(c));
  const missing = wanted.find((c) => !known.has(c));
  if (missing) return yield* inputError(`no area ${missing} in this table`, "Codes follow the table's indeling (a merged gemeente has a new one); search by name instead.");
  return wanted.map((c) => known.get(c) as Area);
});

/** Comma-separated names or codes → areas, in input order; no input → Nederland. */
export const resolveAreas = Effect.fn("rivm.resolveAreas")(function* (table: string, spec: string | undefined, gms: readonly Area[]): RivmFn<Area[]> {
  const parts = splitList(spec ?? "");
  if (!parts.length) return [NETHERLANDS];
  if (parts.length > MAX_AREAS) return yield* inputError(`${parts.length} areas: at most ${MAX_AREAS}`, "Ask fewer at a time; rivm_health ranks all with ranglijst.");
  return yield* Effect.forEach(
    parts,
    (p) => {
      if (COUNTRY.test(p)) return Effect.succeed(NETHERLANDS);
      const code = p.toUpperCase();
      return CODE.test(code) ? Effect.map(areasByCode(table, [code], gms), (a) => a[0] as Area) : resolveName(table, p, gms);
    },
    { concurrency: 4 },
  );
});

/** The areas for the answer, and what else a name could have meant. */
export function areaHead(areas: readonly Area[]): { gebieden: Area[]; ook_mogelijk?: string; deelmatch?: string } {
  const gebieden = areas.map(({ ook: _, deel: __, ...a }) => a);
  const ook = areas.flatMap((a) => a.ook ?? []).join("; ");
  const deel = areas.flatMap((a) => (a.deel ? [`"${a.deel}" is only part of the name ${a.naam} [${a.code}]`] : [])).join("; ");
  return { gebieden, ...(ook ? { ook_mogelijk: ook } : {}), ...(deel ? { deelmatch: deel } : {}) };
}

/** The areas plus (for a single one) the levels above it, Nederland last. */
export const withParents = Effect.fn("rivm.withParents")(function* (table: string, areas: readonly Area[], gms: readonly Area[]): RivmFn<Area[]> {
  const only = areas.length === 1 ? (areas[0] as Area) : undefined;
  if (only) return [only, ...(yield* areasByCode(table, parentCodes(only.code), gms))];
  return areas.some((a) => a.code === NL_CODE) ? [...areas] : [...areas, NETHERLANDS];
});
