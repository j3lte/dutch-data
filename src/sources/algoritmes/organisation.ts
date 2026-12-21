/**
 * The `organisatie` filter: an org id passes straight through, a name is resolved against the register's organisation
 * facet (every organisation with at least one registered algorithm; cached a day). The facet also feeds the
 * "did you mean" hint for a leverancier that matched nothing.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { DAY_S, query, type AlgError } from "./client.ts";
import { isOrgId, pickOrganisation, type Body, type Filters, type OrgRow } from "./filters.ts";
import { orgRows, providerNames, type Answer } from "./shape.ts";

export interface Facets {
  organisaties: OrgRow[];
  leveranciers: string[];
}

/** The unfiltered organisation and provider lists: one request a day, shared by every name lookup. */
export const facets = Effect.fn("algoritmes.facets")(function* (): Effect.fn.Return<Facets, AlgError, Upstream | Cache> {
  const body: Body = { page: 1, limit: 1 };
  return yield* query("facets", body, (a: Answer): Facets => ({ organisaties: orgRows(a), leveranciers: providerNames(a) }), DAY_S);
});

export interface Org {
  /** The org id sent upstream; undefined when the name matches nothing. */
  key?: string;
  /** The register's name for it, when known (a name was resolved). */
  naam?: string;
  heeftOnderdelen: boolean;
  notes: string[];
  /** Nothing matched the name: what the register has that looks like it. */
  suggestions?: string[];
}

const NO_ORG: Org = { heeftOnderdelen: false, notes: [] };

function byName(name: string, rows: readonly OrgRow[], type: string | undefined): Org {
  const pick = pickOrganisation(name, rows, type);
  const notes = pick.note ? [pick.note] : [];
  if (!pick.row) return { heeftOnderdelen: false, notes, suggestions: pick.suggestions ?? [] };
  return { key: pick.row.key, naam: pick.row.label, heeftOnderdelen: pick.row.heeftOnderdelen, notes };
}

/** The organisation of the filters, or undefined when none is asked for. `type` is the already validated organisatietype key. */
export const resolveOrganisation = Effect.fn("algoritmes.organisation")(function* (f: Filters, type: string | undefined): Effect.fn.Return<Org | undefined, AlgError, Upstream | Cache> {
  const name = f.organisatie?.trim();
  if (!name) return undefined;
  if (isOrgId(name)) return { ...NO_ORG, key: name.toLowerCase() };
  const rows = (yield* facets()).organisaties;
  return yield* fromPure(() => byName(name, rows, type));
});
