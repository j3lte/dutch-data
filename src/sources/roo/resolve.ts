/** From what was typed to the organisation(s) it means, or a ToolInputError that says what to try. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { byDomain, extra, FAILED, identify, listOrgs, type DomainHit, type RooError, type RooFn, type RooServices } from "./client.ts";
import type { Identifiers } from "./shape.ts";
import { findOrgs, readQuery, type Found, type Org, type Query } from "./match.ts";
import { RooSeed } from "./seed.ts";
import type { Seed } from "./seed-format.ts";
import { formerOn, today } from "./status.ts";

export interface Resolved {
  /** One code, or several that share the name. */
  codes: string[];
  notes: string[];
  /** Already known from the search by number. */
  ids?: Identifiers;
}

type Resolving = Effect.fn.Return<Resolved, RooError | ToolInputError, RooServices>;

const KIND_NAME: Readonly<Record<string, string>> = { kvkNummer: "KvK-nummer", oin: "OIN", rsin: "RSIN" };

export function label(org: Org): string {
  return `${org.naam} (${org.code})`;
}

const SEEDED = new WeakMap<Seed, ReadonlyMap<string, Org>>();

/** The names and abbreviations as the seed has them: no request. */
function seededOrgs(seed: Seed): ReadonlyMap<string, Org> {
  const known = SEEDED.get(seed) ?? new Map(seed.namen.map(([code, type, naam, afk]) => [code, { code, type, naam, ...(afk === undefined ? {} : { afk }) }]));
  SEEDED.set(seed, known);
  return known;
}

/** The live list, with the abbreviations the seed knows. */
export const allOrgs = Effect.fn("roo.allOrgs")(function* (): RooFn<Org[]> {
  const seeded = seededOrgs(yield* RooSeed);
  return (yield* listOrgs()).map((o) => {
    const afk = seeded.get(o.code)?.afk;
    return afk === undefined ? o : { ...o, afk };
  });
});

/** Names for these codes, from the live list only when one is newer than the seed. */
export const orgsFor = Effect.fn("roo.orgsFor")(function* (codes: readonly string[]): RooFn<ReadonlyMap<string, Org>> {
  const seeded = seededOrgs(yield* RooSeed);
  if (codes.every((c) => seeded.has(c))) return seeded;
  const live = yield* extra(listOrgs());
  return live === FAILED ? seeded : new Map(live.map((o) => [o.code, o]));
});

const byNumber = Effect.fn("roo.resolveNumber")(function* (q: Query): Resolving {
  const found = yield* identify(q.soort, q.waarde);
  if (found === undefined) {
    return yield* inputError(`No organisation with ${KIND_NAME[q.soort]} ${q.waarde} in the Register van Overheidsorganisaties`, "The register holds government bodies only, and not every number of each. Try the name.");
  }
  return { codes: [found.code], ids: found.ids, notes: [] };
});

/** The entries on the domain itself; only when there is none, those on its subdomains. */
function onDomain(hits: readonly DomainHit[], host: string): { hits: readonly DomainHit[]; own: boolean } {
  const own = hits.filter((h) => h.domein === host || h.domein === `www.${host}`);
  return own.length > 0 ? { hits: own, own: true } : { hits, own: false };
}

/** Running registrations win; what is found only otherwise is said. */
function domainMatch(all: readonly DomainHit[], host: string, day: string): Resolved {
  const running = all.filter((h) => h.tot === undefined || h.tot >= day);
  const found = onDomain(running.length > 0 ? running : all, host);
  const notes: string[] = [];
  if (running.length === 0) notes.push(`De registratie van ${host} is beëindigd (laatste dag ${all.map((h) => h.tot ?? "").sort().at(-1)}).`);
  if (!found.own) notes.push(`${host} zelf is niet geregistreerd; gevonden via een subdomein (${found.hits.slice(0, 3).map((h) => h.domein).join(", ")}).`);
  return { codes: [...new Set(found.hits.map((h) => h.code))], notes };
}

const byHost = Effect.fn("roo.resolveDomain")(function* (host: string): Resolving {
  const hits = yield* byDomain(host);
  if (hits.length === 0) {
    return yield* inputError(`No organisation has registered the domain ${host} in the Register van Overheidsorganisaties`, "Try the organisation's name.");
  }
  return domainMatch(hits, host, yield* today);
});

/** What an earlier name led to. */
function oldNameNote(found: Found, q: string, former: ReadonlySet<string>): string {
  const living = found.hits.filter((o) => !former.has(o.code));
  if (living.length === found.hits.length) return `"${q}" is een eerdere naam.`;
  return `"${q}" is de naam van een opgeheven organisatie en een eerdere naam van ${living.map(label).join(", ")}.`;
}

function foundNotes(found: Found, q: string, former: ReadonlySet<string>): string[] {
  const notes: string[] = [];
  if (found.hoe === "deel") notes.push(`Het register kent geen organisatie met de naam "${q}"; gevonden op een deel van de naam: ${found.hits.slice(0, 10).map(label).join(", ")}.`);
  if (found.hoe === "oude naam") notes.push(oldNameNote(found, q, former));
  if (found.beide) notes.push(`"${q}" is de naam van de een en de afkorting van de ander; ze staan allebei in de lijst.`);
  if (found.ook.length > 0) notes.push(`Er ${found.ook.length === 1 ? "is ook een opgeheven organisatie" : "zijn ook opgeheven organisaties"} met deze naam: ${found.ook.map(label).join(", ")}.`);
  return notes;
}

const byName = Effect.fn("roo.resolveName")(function* (q: string): Resolving {
  const seed = yield* RooSeed;
  const former = new Set(formerOn(seed, yield* today).keys());
  const seeded = findOrgs(q, [...seededOrgs(seed).values()], seed.was, former);
  // only a whole-name hit on an existing body is taken from the seed; anything less may be a newer body
  if (seeded.hoe !== "deel" && seeded.hits.some((o) => !former.has(o.code))) return { codes: seeded.hits.map((o) => o.code), notes: foundNotes(seeded, q, former) };
  const orgs = yield* allOrgs();
  const found = findOrgs(q, orgs, seed.was, former);
  if (found.hits.length === 0) {
    const near = found.near.length > 0 ? `Nearest names: ${found.near.map(label).join(", ")}.` : "";
    const hint = `${near} It may still exist under another name: try the full name or the web domain, or words of the name with roo_search.`;
    return yield* inputError(`Not found under the name "${q}" (names, earlier names and abbreviations of the ${orgs.length} bodies in the register)`, hint.trim());
  }
  return { codes: found.hits.map((o) => o.code), notes: foundNotes(found, q, former) };
});

export const resolve = Effect.fn("roo.resolve")(function* (input: string): Resolving {
  const q = readQuery(input);
  if (q.soort === "code") return { codes: [q.waarde], notes: [] };
  if (q.soort === "naam") return yield* byName(q.waarde);
  if (q.soort === "domein") return yield* byHost(q.waarde);
  return yield* byNumber(q);
});
