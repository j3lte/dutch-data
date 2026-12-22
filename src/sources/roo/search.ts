/** A list of organisations by type, words in the name, provincie and classification; current ones by default. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import type { Memo } from "../../core/memo.ts";
import { words } from "../../lib/prefix-pick.ts";
import { officialProvince, type Provincie } from "../../lib/provinces.ts";
import { gebieden, type MetaError } from "../cbs/lib.ts";
import { activeClasses, listOrgs, type RooError, type RooServices } from "./client.ts";
import { findOrgs, type Org } from "./match.ts";
import { BRON, PAGES, type OrgType } from "./model.ts";
import { label } from "./resolve.ts";
import { SEED } from "./seed.ts";
import { knownStatuses, lastDay, unsettled, verify, type Status } from "./status.ts";

export const UNDER = ["Woo", "WNT", "overheidswerkgever"] as const;
const CLASS: Readonly<Record<(typeof UNDER)[number], string>> = { Woo: "Woo", WNT: "WNT-instelling", overheidswerkgever: "Overheidswerkgever" };

export interface SearchInput {
  soort?: OrgType;
  zoek?: string;
  provincie?: Provincie;
  onder?: (typeof UNDER)[number];
  status: "bestaand" | "opgeheven" | "alle";
  max: number;
}

type SearchError = RooError | ToolInputError | MetaError;
type SearchServices = RooServices | Cache | Memo;

/** Codes of the gemeenten in a provincie (CBS "Gebieden in Nederland": the register only says it per record). */
const gemeentenIn = Effect.fn("roo.gemeentenIn")(function* (pvCode: string): Effect.fn.Return<Set<string>, MetaError, SearchServices> {
  const out = new Set<string>();
  for (const g of yield* gebieden()) {
    const province = g.provincies;
    if (typeof province === "object" && province !== null && province.code === pvCode) out.add(g.code.toLowerCase());
  }
  return out;
});

const inProvince = Effect.fn("roo.inProvince")(function* (orgs: readonly Org[], soort: OrgType | undefined, provincie: Provincie): Effect.fn.Return<Org[], SearchError, SearchServices> {
  const name = `provincie ${words(officialProvince(provincie))}`;
  const own = orgs.find((o) => o.type === "provincie" && words(o.naam) === name);
  if (soort === "provincie") return own === undefined ? [] : [own];
  if (soort !== undefined && soort !== "gemeente") {
    return yield* inputError(`provincie narrows gemeenten (and provincies) only, not ${soort}`, "Drop provincie, or set soort to gemeente. Which waterschap or body covers an area is not in the list.");
  }
  if (own === undefined) return [];
  const inside = yield* gemeentenIn(own.code.toUpperCase());
  return orgs.filter((o) => o.type === "gemeente" && inside.has(o.code));
});

function withWords(orgs: readonly Org[], zoek: string): Org[] {
  const need = words(zoek).split(" ").filter((w) => w !== "");
  return orgs.filter((o) => {
    const name = words(o.naam);
    return need.every((w) => name.includes(w));
  });
}

const narrow = Effect.fn("roo.narrow")(function* (all: readonly Org[], input: SearchInput): Effect.fn.Return<Org[], SearchError, SearchServices> {
  let rows = input.soort === undefined ? [...all] : all.filter((o) => o.type === input.soort);
  if (input.zoek !== undefined) rows = withWords(rows, input.zoek);
  if (input.provincie !== undefined) rows = keep(rows, yield* inProvince(all, input.soort, input.provincie));
  if (input.onder !== undefined) {
    const active = yield* activeClasses();
    const wanted = CLASS[input.onder];
    rows = rows.filter((o) => active.get(o.code)?.includes(wanted));
  }
  return rows;
});

function keep(rows: readonly Org[], only: readonly Org[]): Org[] {
  const codes = new Set(only.map((o) => o.code));
  return rows.filter((o) => codes.has(o.code));
}

function wanted(status: Status | undefined, which: SearchInput["status"]): boolean {
  const former = status?.status === "opgeheven";
  if (which === "alle") return true;
  return which === "opgeheven" ? former : !former;
}

const sortName = (o: Org) => words(o.naam).replace(/^(gemeente|provincie|ministerie van|waterschap) /, "");

function byName(a: Org, b: Org): number {
  return sortName(a).localeCompare(sortName(b), "nl") || a.code.localeCompare(b.code);
}

export function row(o: Org, s: Status | undefined) {
  return { code: o.code, naam: o.naam, soort: o.type, status: s?.status ?? "onbekend", tot: lastDay(s) };
}

/** Why the list is what it is: what was left out, cut off or not checked, and where to look when it is empty. */
function notes(input: SearchInput, all: readonly Org[], matched: readonly Org[], shown: number, total: number, statuses: ReadonlyMap<string, Status>): string[] {
  const out: string[] = [];
  const former = matched.filter((o) => statuses.get(o.code)?.status === "opgeheven").length;
  if (input.status === "bestaand" && former > 0) out.push(`${former} opgeheven niet getoond (status "opgeheven" of "alle" toont ze).`);
  if (total > shown) out.push(`${shown} van ${total} getoond; verhoog max of verfijn.`);
  if (matched.length === 0 && input.zoek !== undefined) {
    const near = findOrgs(input.zoek, all, SEED.was, new Set()).near;
    out.push(`Geen naam met "${input.zoek}" in dit register${near.length > 0 ? `; het dichtstbij: ${near.map(label).join(", ")}` : ""}.`);
  }
  return out;
}

/** Records asked for in one call: bodies new since the seed, and shown bodies no classification vouches for. */
const NEW_CAP = 20;
const SHOWN_CAP = 10;

export const search = Effect.fn("roo.search")(function* (input: SearchInput): Effect.fn.Return<object, SearchError, SearchServices> {
  const all = yield* listOrgs();
  const matched = (yield* narrow(all, input)).sort(byName);
  const statuses = yield* knownStatuses(matched.map((o) => o.code));
  const unknown = matched.map((o) => o.code).filter((c) => statuses.get(c)?.status === "onbekend");
  yield* verify(unknown, statuses, NEW_CAP);
  const listed = () => matched.filter((o) => wanted(statuses.get(o.code), input.status));
  const first = listed().slice(0, input.max).map((o) => o.code);
  yield* verify(unsettled(statuses, first).filter((c) => statuses.get(c)?.seed === true), statuses, SHOWN_CAP);
  const rows = listed();
  const shown = rows.slice(0, input.max);
  const left = matched.filter((o) => statuses.get(o.code)?.status === "onbekend").length;
  const unchecked = shown.filter((o) => statuses.get(o.code)?.seed === true).length;
  const remarks = notes(input, all, matched, shown.length, rows.length, statuses);
  if (left > 0) remarks.push(`Van ${left} organisaties is niet gecontroleerd of ze bestaan (status "onbekend", of niet getoond bij status "opgeheven"); roo_organisation controleert er een.`);
  if (unchecked > 0) remarks.push(`Van ${unchecked} organisaties zonder classificatie is het bestaan gecontroleerd op ${SEED.gecontroleerd}, niet nu; roo_organisation controleert er een.`);
  return {
    aantal: rows.length,
    organisaties: shown.map((o) => row(o, statuses.get(o.code))),
    ...(remarks.length === 0 ? {} : { opmerkingen: remarks }),
    bron: PAGES,
    register: BRON,
  };
});
