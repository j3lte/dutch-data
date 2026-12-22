/**
 * Municipalities as DUO knows them: name and 4-digit CBS code from the list of primary school locations (every
 * municipality has one). A town that is no municipality gets a hint naming the one it is in.
 */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import { fold } from "../../lib/closest.ts";
import { norm, placeAlias } from "../../lib/text.ts";
import { allRows, text, unknown, type DuoError, type DuoServices, type Row } from "./client.ts";

export interface Gemeente {
  code: string;
  naam: string;
}

const CODE = /^(?:gm)?(\d{1,4})$/i;
export const BO_LOCATIONS = { dataset: "adressen_bo", resource: "Alle vestigingen in het basisonderwijs" } as const;

export const placeKey = (s: string): string => fold(placeAlias(s) ?? s);

export const gemeenten = Effect.fn("duo.gemeenten")(function* (): Effect.fn.Return<Gemeente[], DuoError, DuoServices> {
  const rows = yield* allRows(BO_LOCATIONS.dataset, BO_LOCATIONS.resource, { fields: ["GEMEENTENUMMER", "GEMEENTENAAM"] });
  const byCode = new Map<string, string>();
  for (const r of rows) byCode.set(text(r.GEMEENTENUMMER).padStart(4, "0"), text(r.GEMEENTENAAM));
  return [...byCode].map(([code, naam]) => ({ code, naam }));
});

/** Province per municipality (by `placeKey` of its name). */
export const provinces = Effect.fn("duo.provinces")(function* (): Effect.fn.Return<Map<string, string>, DuoError, DuoServices> {
  const rows = yield* allRows(BO_LOCATIONS.dataset, BO_LOCATIONS.resource, { fields: ["GEMEENTENAAM", "PROVINCIE"] });
  return new Map(rows.map((r) => [placeKey(text(r.GEMEENTENAAM)), text(r.PROVINCIE)]));
});

/** The one municipality whose name starts with these whole words ("Nuenen" for NUENEN CA). */
function byFirstWords(input: string, all: readonly Gemeente[]): Gemeente | undefined {
  const wanted = `${norm(input)} `;
  const hits = all.filter((g) => `${norm(g.naam)} `.startsWith(wanted));
  return hits.length === 1 ? hits[0] : undefined;
}

export function matchGemeente(input: string, all: readonly Gemeente[]): Gemeente | undefined {
  const code = CODE.exec(input.trim())?.[1]?.padStart(4, "0");
  if (code) return all.find((g) => g.code === code);
  const key = placeKey(input);
  return all.find((g) => placeKey(g.naam) === key) ?? byFirstWords(input, all);
}

/**
 * A former municipality or a village is usually still a town in the address list: name the municipality it is in.
 * (DUO's own historical counts are filed under today's municipalities, so they hold no old names.)
 */
export function townHint(input: string, locations: readonly Row[]): string | undefined {
  const key = placeKey(input);
  const inTown = locations.filter((r) => placeKey(text(r.PLAATSNAAM)) === key);
  if (inTown.length === 0) return undefined;
  const where = [...new Set(inTown.map((r) => text(r.GEMEENTENAAM)))].slice(0, 5).join(", ");
  return `"${input}" is a town, not a municipality (now). It lies in gemeente ${where}: give that as gemeente, or "${input}" as plaats (duo_schools).`;
}

export const resolveGemeente = Effect.fn("duo.resolveGemeente")(function* (input: string): Effect.fn.Return<Gemeente, DuoError, DuoServices> {
  const all = yield* gemeenten();
  const found = matchGemeente(input, all);
  if (found) return found;
  const towns = yield* allRows(BO_LOCATIONS.dataset, BO_LOCATIONS.resource, { fields: ["PLAATSNAAM", "GEMEENTENAAM"] });
  const hint = townHint(input, towns);
  if (hint) return yield* Effect.fail(inputError(`unknown gemeente "${input}"`, hint));
  return yield* Effect.fail(unknown("gemeente", input, all.map((g) => g.naam), "give a current municipality name or GM code"));
});
