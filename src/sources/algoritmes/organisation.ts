/**
 * The filters that need the register's own lists: `organisatie` (an id or a name) and `leverancier`. One
 * unfiltered request gives every facet; it is cached a day and shared by all lookups.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { DAY_S, query, type AlgError } from "./client.ts";
import { KNOWN, type Body, type Filters, type Lists } from "./filters.ts";
import { orgId, pickOrganisation, type OrgRow } from "./organisation-name.ts";
import { countsOf, orgRows, type Answer, type Counts } from "./shape.ts";

const EVERYTHING: Body = { page: 1, limit: 1 };

/** The facet counts of the whole register: one request a day. */
export const facets = Effect.fn("algoritmes.facets")(function* (): Effect.fn.Return<Counts, AlgError, Upstream | Cache> {
  return yield* query("facets", EVERYTHING, (a: Answer) => countsOf(a, EVERYTHING), DAY_S);
});

/** The known filter values plus those the register uses today (a new category, a renamed ministry). */
export function liveLists(c: Counts): Lists {
  const missing = (facet: string, known: readonly string[]) => (c.facets[facet] ?? []).filter((r) => !known.includes(r.waarde));
  return {
    categories: [...KNOWN.categories, ...missing("category", KNOWN.categories).map((r) => r.waarde)],
    ministries: [...KNOWN.ministries, ...missing("relatie_ministerie", KNOWN.ministries.map((m) => m.key)).map((r) => ({ key: r.waarde, label: r.label }))],
    types: [...KNOWN.types, ...missing("organisationtype", KNOWN.types).map((r) => r.waarde)],
  };
}

export interface Org {
  /** The org id sent upstream; undefined when the name matches nothing. */
  key?: string;
  /** The register's name for it; missing for an id the register does not list (`unknown`) or when the list is down. */
  naam?: string;
  heeftOnderdelen?: boolean;
  /** The id is not in the register's list. */
  unknown?: boolean;
  notes: string[];
  /** Nothing matched the name: what the register has that looks like it. */
  suggestions?: string[];
}

function byName(name: string, rows: readonly OrgRow[], type: string | undefined): Org {
  const pick = pickOrganisation(name, rows, type);
  if (!pick.row) return { notes: [], suggestions: pick.suggestions ?? [] };
  return { ...named(pick.row), notes: pick.note === undefined ? [] : [pick.note] };
}

function named(row: OrgRow): Pick<Org, "key" | "naam" | "heeftOnderdelen"> {
  return { key: row.key, naam: row.label, heeftOnderdelen: row.heeftOnderdelen };
}

/** An id is sent as it is, listed or not (the list can be a day old); the list only adds its name. */
function byId(key: string, rows: readonly OrgRow[] | undefined): Org {
  const row = rows?.find((r) => r.key === key);
  return row ? { ...named(row), notes: [] } : { key, notes: [], ...(rows ? { unknown: true } : {}) };
}

/** The organisation of the filters, or undefined when none is asked for; organisatietype steers a name. */
export const resolveOrganisation = Effect.fn("algoritmes.organisation")(function* (f: Filters): Effect.fn.Return<Org | undefined, AlgError, Upstream | Cache> {
  const name = f.organisatie;
  if (!name) return undefined;
  const key = orgId(name);
  if (key !== undefined) return byId(key, yield* Effect.matchEffect(facets(), { onFailure: () => Effect.succeed(undefined), onSuccess: (c) => Effect.succeed(orgRows(c)) }));
  const rows = orgRows(yield* facets());
  return yield* fromPure(() => byName(name, rows, f.organisatietype));
});
