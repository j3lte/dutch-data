/**
 * The tests' own seed: the events, names and former bodies of the fixture's organisations only, fixed on 2026-12-22,
 * so that a refresh of src/sources/roo/changes-seed.json cannot change what a test sees.
 */
import { codeOf, typeFromUri } from "../../../src/sources/roo/model.ts";
import type { Seed } from "../../../src/sources/roo/seed-format.ts";
import { AFKORTINGEN, LIST } from "./register.ts";
import cut from "./seed.json" with { type: "json" };

function name(o: (typeof LIST)[number]): Seed["namen"][number] {
  const code = codeOf(o.uri);
  const afk = AFKORTINGEN[code];
  return afk === undefined ? [code, typeFromUri(o.type), o.label] : [code, typeFromUri(o.type), o.label, afk];
}

export const TEST_SEED: Seed = {
  ...(cut as unknown as Omit<Seed, "namen">),
  namen: LIST.filter((o) => codeOf(o.uri) !== "so9999").map(name),
};
