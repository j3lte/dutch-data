/**
 * Inhabitants for politie per-1000 rates: the cbs population lookup (src/sources/cbs/population.ts), with each
 * politie-eenheid (RE) summed from its member gemeenten.
 */
import { Effect } from "effect";
import { populationOf, type Members, type Population } from "../cbs/lib.ts";
import type { PolFn } from "./client.ts";
import { hierarchy } from "./regions.ts";

/** Member gemeenten per politie-eenheid (RE) code. */
const eenheidMembers = Effect.fn("politie.eenheidMembers")(function* (codes: readonly string[]): PolFn<Members> {
  const reCodes = codes.filter((c) => c.startsWith("RE"));
  const reMembers = new Map<string, string[]>();
  if (!reCodes.length) return reMembers;
  const h = yield* hierarchy();
  for (const c of reCodes) reMembers.set(c, h.members.get(c) ?? []);
  return reMembers;
});

/** Population per code and year; `prefix` (GM, BU0363, …) asks for a whole level in one prefix-filtered call. */
export const population = Effect.fn("politie.population")(function* (codes: readonly string[], years: readonly number[], prefix?: string): PolFn<Population> {
  return yield* populationOf(codes, years, prefix, yield* eenheidMembers(codes));
});
