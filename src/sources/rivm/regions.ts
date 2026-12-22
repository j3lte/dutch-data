/** NL, the 25 GGD regions and the gemeenten: the RegioS dimension of the vaccination and mortality tables. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { base, norm, splitList } from "../../lib/text.ts";
import { codes, type Code, type RivmFn } from "./client.ts";

export const DIM = "RegioS";
export const MAX_REGIONS = 5;

export interface Region {
  code: string;
  naam: string;
  /** As the table stores it (padded): for filters. */
  key: string;
}

const COUNTRY = /^(nl|nl01|nederland|the netherlands)$/i;
const GGD_PREFIX = /^ggd\s+/i;

export function toRegions(cs: readonly Code[]): Region[] {
  return cs.map((c) => ({ code: c.key.trim(), naam: c.title, key: c.key }));
}

function words(list: readonly Region[], name: string): Region[] {
  const parts = norm(name).split(" ");
  return list.filter((r) => {
    const t = norm(r.naam);
    return parts.every((p) => t.includes(p));
  });
}

/** A gemeente by name, "GGD …" among the GGD regions. */
function byName(list: readonly Region[], input: string): Region[] {
  const ggd = list.filter((r) => r.code.startsWith("GG"));
  if (GGD_PREFIX.test(input)) return words(ggd, input.replace(GGD_PREFIX, ""));
  const gm = list.filter((r) => r.code.startsWith("GM"));
  const n = norm(input);
  const exact = gm.filter((r) => norm(r.naam) === n);
  const hits = exact.length ? exact : gm.filter((r) => base(r.naam) === base(input));
  return hits.length ? hits : words(ggd, input);
}

function resolveOne(list: readonly Region[], byCode: ReadonlyMap<string, Region>, input: string): Region | ToolInputError {
  const code = byCode.get(COUNTRY.test(input) ? "NL01" : input.toUpperCase());
  if (code) return code;
  const hits = byName(list, input);
  if (hits.length === 1) return hits[0] as Region;
  const choices = hits.slice(0, 10).map((r) => `${r.naam} [${r.code}]`);
  return hits.length
    ? inputError(`"${input}" matches several regions`, `Use one of: ${choices.join("; ")}.`)
    : inputError(`no region "${input}"`, "Use Nederland, a gemeente (a merged one goes by its new name), 'GGD <name>' or a GM/GG code.");
}

export function resolveIn(list: readonly Region[], spec: string | undefined): Region[] | ToolInputError {
  const byCode = new Map(list.map((r) => [r.code, r]));
  const parts = splitList(spec ?? "");
  if (parts.length > MAX_REGIONS) return inputError(`${parts.length} regions: at most ${MAX_REGIONS}`, "Ask fewer at a time.");
  const out: Region[] = [];
  for (const p of parts.length ? parts : ["NL01"]) {
    const hit = resolveOne(list, byCode, p);
    if (!("key" in hit)) return hit;
    out.push(hit);
  }
  return out;
}

/** The table's regions for a comma list, with Nederland added after the others. */
export const resolveRegions = Effect.fn("rivm.resolveRegions")(function* (table: string, spec: string | undefined): RivmFn<{ all: Region[]; picked: Region[] }> {
  const all = toRegions(yield* codes(table, DIM));
  const found = resolveIn(all, spec);
  if (!Array.isArray(found)) return yield* found;
  const nl = all.find((r) => r.code === "NL01");
  const picked = nl && !found.some((r) => r.code === nl.code) ? [...found, nl] : found;
  return { all, picked };
});

export function regionHead(picked: readonly Region[]): { code: string; naam: string }[] {
  return picked.map((r) => ({ code: r.code, naam: r.naam }));
}
