/** From what was typed to the organisation(s) it means, or a ToolInputError that says what to try. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { byDomain, identify, listOrgs, type DomainHit, type RooError, type RooServices } from "./client.ts";
import { findOrgs, readQuery, type Found, type Org, type Query } from "./match.ts";
import { SEED } from "./seed.ts";
import { formerOn, today } from "./status.ts";

export interface Resolved {
  /** One code, or several that share the name. */
  codes: string[];
  notes: string[];
}

type Resolving = Effect.fn.Return<Resolved, RooError | ToolInputError, RooServices>;

const KIND_NAME: Readonly<Record<string, string>> = { kvkNummer: "KvK-nummer", oin: "OIN", rsin: "RSIN" };

export function label(org: Org): string {
  return `${org.naam} (${org.code})`;
}

const byNumber = Effect.fn("roo.resolveNumber")(function* (q: Query): Resolving {
  const code = yield* identify(q.soort, q.waarde);
  if (code === undefined) {
    return yield* inputError(`No organisation with ${KIND_NAME[q.soort]} ${q.waarde} in the Register van Overheidsorganisaties`, "The register holds government bodies only, and not every number of each. Try the name.");
  }
  return { codes: [code], notes: [] };
});

/** The entries on the domain itself; only when there is none, those on its subdomains. */
function domainCodes(hits: readonly DomainHit[], host: string): string[] {
  const own = hits.filter((h) => h.domein === host || h.domein === `www.${host}`);
  return [...new Set((own.length > 0 ? own : hits).map((h) => h.code))];
}

const byHost = Effect.fn("roo.resolveDomain")(function* (host: string): Resolving {
  const codes = domainCodes(yield* byDomain(host), host);
  if (codes.length === 0) {
    return yield* inputError(`No organisation has registered the domain ${host} in the Register van Overheidsorganisaties`, "Try the organisation's name.");
  }
  return { codes, notes: [] };
});

function foundNotes(found: Found, q: string): string[] {
  const notes: string[] = [];
  if (found.hoe === "deel") notes.push(`Geen organisatie heet precies "${q}"; dit is op een deel van de naam gevonden.`);
  if (found.hoe === "oude naam") notes.push(`"${q}" is een eerdere naam.`);
  if (found.ook.length > 0) notes.push(`Er ${found.ook.length === 1 ? "is ook een opgeheven organisatie" : "zijn ook opgeheven organisaties"} met deze naam: ${found.ook.map(label).join(", ")}.`);
  return notes;
}

const byName = Effect.fn("roo.resolveName")(function* (q: string): Resolving {
  const orgs = yield* listOrgs();
  const former = formerOn(yield* today);
  const found = findOrgs(q, orgs, SEED.was, new Set(former.keys()));
  if (found.hits.length === 0) {
    const hint = found.near.length > 0 ? `Nearest names: ${found.near.map(label).join(", ")}. Or search with roo_search.` : "Search on words of the name with roo_search.";
    return yield* inputError(`No organisation called "${q}" among the ${orgs.length} in the register`, hint);
  }
  return { codes: found.hits.map((o) => o.code), notes: foundNotes(found, q) };
});

export const resolve = Effect.fn("roo.resolve")(function* (input: string): Resolving {
  const q = readQuery(input);
  if (q.soort === "code") return { codes: [q.waarde], notes: [] };
  if (q.soort === "naam") return yield* byName(q.waarde);
  if (q.soort === "domein") return yield* byHost(q.waarde);
  return yield* byNumber(q);
});
