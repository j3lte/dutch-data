/** The committed output of scripts/roo-changes.ts, as a reference so that tests can run on a seed of their own. */
import { Context } from "effect";
import json from "./changes-seed.json" with { type: "json" };
import type { Seed } from "./seed-format.ts";

export const SEED = json as unknown as Seed;

export const RooSeed = Context.Reference<Seed>("dutch-data/roo/Seed", { defaultValue: () => SEED });
