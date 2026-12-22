/** The committed output of scripts/roo-changes.ts. */
import json from "./changes-seed.json" with { type: "json" };
import type { Seed } from "./seed-format.ts";

export const SEED = json as unknown as Seed;
