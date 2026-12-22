/** A list of organisations by type, words in the name, provincie and classification; current ones by default. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import type { Memo } from "../../core/memo.ts";
import { words } from "../../lib/prefix-pick.ts";
import { officialProvince, type Provincie } from "../../lib/provinces.ts";
import { gebieden, type MetaError } from "../cbs/lib.ts";
import { activeClasses, type RooError, type RooServices } from "./client.ts";
import { findOrgs, type Org } from "./match.ts";
import { BRON, PAGES, type OrgType } from "./model.ts";
import { allOrgs, label } from "./resolve.ts";
import { RooSeed } from "./seed.ts";
import type { Seed } from "./seed-format.ts";
import { formerOn, knownStatuses, lastDay, today, unsettled, verify, type Status } from "./status.ts";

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

/** Every word typed starts a word of the name: "Ede" is not in "Enschede". */
function withWords(orgs: readonly Org[], zoek: string): Org[] {
  const need = words(zoek).split(" ").filter((w) => w !== "");
  return orgs.filter((o) => {
    const name = ` ${words(o.naam)} ${words(o.afk ?? "")}`;
    return need.every((w) => name.includes(` ${w}`));
  });
}

/** The bodies `zoek` means: by words of the name, and as a whole name, earlier name or abbreviation. */
function meant(all: readonly Org[], zoek: string, was: Seed["was"], former: ReadonlySet<string>): Org[] {
  const found = findOrgs(zoek, all, was, former);
  const whole = found.hoe === "deel" ? [] : [...found.hits, ...found.ook];
  return [...new Set([...whole, ...withWords(all, zoek)])];
}

const narrow = Effect.fn("roo.narrow")(function* (all: readonly Org[], input: SearchInput, named: readonly Org[] | undefined): Effect.fn.Return<Org[], SearchError, SearchServices> {
  let rows = named === undefined ? [...all] : [...named];
  if (input.soort !== undefined) rows = rows.filter((o) => o.type === input.soort);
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
  if (which === "alle") return true;
  const former = status?.status === "opgeheven";
  return which === "opgeheven" ? former : !former && status?.status !== "nog niet opgericht";
}

const sortName = (o: Org) => words(o.naam).replace(/^(gemeente|provincie|ministerie van|waterschap) /, "");

function byName(a: Org, b: Org): number {
  return sortName(a).localeCompare(sortName(b), "nl") || a.code.localeCompare(b.code);
}

export function row(o: Org, s: Status | undefined) {
  return { code: o.code, naam: o.naam, soort: o.type, status: s?.status ?? "onbekend", tot: lastDay(s) };
}

const FILTERS = ["zoek", "soort", "provincie", "onder", "status"] as const;

/** Why nothing is listed: the filters in force, and what a name would have matched without the others. */
function emptyNotes(input: SearchInput, all: readonly Org[], named: readonly Org[] | undefined, matched: number): string[] {
  const out = [`Geen treffers met ${FILTERS.flatMap((f) => (input[f] === undefined ? [] : [`${f}="${input[f]}"`])).join(", ")}.`];
  if (input.zoek === undefined || matched > 0) return out;
  if (named !== undefined && named.length > 0) {
    out.push(`"${input.zoek}" is wel gevonden, maar valt buiten de andere filters: ${named.slice(0, 5).map(label).join(", ")}.`);
  } else {
    const near = findOrgs(input.zoek, all, {}, new Set()).near;
    out.push(`Niet gevonden onder "${input.zoek}"${near.length > 0 ? `; het dichtstbij: ${near.map(label).join(", ")}` : ""}. Probeer de volledige naam of een deel ervan.`);
  }
  return out;
}

/** Filters that only know bodies of now. */
function nowOnly(input: SearchInput): string[] {
  if (input.status === "bestaand") return [];
  return [
    ...(input.onder === undefined ? [] : ["onder kent alleen classificaties die nu gelden; die hebben opgeheven organisaties niet."]),
    ...(input.provincie === undefined ? [] : ["provincie kent alleen de gemeenten van nu (CBS-gebiedsindeling), geen opgeheven."]),
  ];
}

/** At most this many former bodies that match the name are named when the status filter hides them. */
const NAMED_MAX = 5;

function hiddenNote(input: SearchInput, hidden: readonly Org[], statuses: ReadonlyMap<string, Status>): string {
  const count = `${hidden.length} opgeheven niet getoond (status "opgeheven" of "alle" toont ze)`;
  if (input.zoek === undefined || hidden.length > NAMED_MAX) return `${count}.`;
  const who = hidden.map((o) => `${label(o)}, laatste dag ${lastDay(statuses.get(o.code))}`).join("; ");
  return `${count}: ${who}. roo_changes zegt wat ervan geworden is.`;
}

/** Why the list is what it is: what was left out or cut off. */
function notes(input: SearchInput, matched: readonly Org[], shown: number, total: number, statuses: ReadonlyMap<string, Status>): string[] {
  const out: string[] = nowOnly(input);
  const of = (status: Status["status"]) => matched.filter((o) => statuses.get(o.code)?.status === status);
  const former = of("opgeheven");
  if (input.status === "bestaand" && former.length > 0) out.push(hiddenNote(input, former, statuses));
  const later = input.status === "bestaand" ? of("nog niet opgericht") : [];
  if (later.length > 0) out.push(`Nog niet opgericht en niet geteld: ${later.map((o) => `${label(o)}, begint ${statuses.get(o.code)?.sinds}`).join("; ")}.`);
  if (total > shown) out.push(`${shown} van ${total} getoond; verhoog max of verfijn.`);
  return out;
}

/** Records asked for in one call: bodies new since the seed, and shown bodies no classification vouches for. */
const NEW_CAP = 20;
const SHOWN_CAP = 10;

export const search = Effect.fn("roo.search")(function* (input: SearchInput): Effect.fn.Return<object, SearchError, SearchServices> {
  const seed = yield* RooSeed;
  const all = yield* allOrgs();
  const named = input.zoek === undefined ? undefined : meant(all, input.zoek, seed.was, new Set(formerOn(seed, yield* today).keys()));
  const matched = (yield* narrow(all, input, named)).sort(byName);
  const { statuses, facts, line } = yield* knownStatuses(matched.map((o) => o.code));
  const unknown = matched.map((o) => o.code).filter((c) => statuses.get(c)?.status === "onbekend");
  yield* verify(unknown, statuses, facts, NEW_CAP);
  const listed = () => matched.filter((o) => wanted(statuses.get(o.code), input.status));
  const first = listed().slice(0, input.max).map((o) => o.code);
  yield* verify(unsettled(statuses, first).filter((c) => statuses.get(c)?.seed === true), statuses, facts, SHOWN_CAP);
  const rows = listed();
  const shown = rows.slice(0, input.max);
  const left = matched.filter((o) => statuses.get(o.code)?.status === "onbekend").length;
  const unchecked = shown.filter((o) => statuses.get(o.code)?.seed === true).length;
  const remarks = [...(rows.length === 0 ? emptyNotes(input, all, named, matched.length) : []), ...notes(input, matched, shown.length, rows.length, statuses), ...line.notes];
  if (left > 0) remarks.push(`Van ${left} organisaties is niet gecontroleerd of ze bestaan (status "onbekend", of niet getoond bij status "opgeheven"); roo_organisation controleert er een.`);
  if (unchecked > 0) remarks.push(`Van ${unchecked} organisaties (geen gemeente, provincie, waterschap of ministerie) is het bestaan gecontroleerd op ${seed.gecontroleerd}, niet nu; roo_organisation controleert er een.`);
  return {
    aantal: rows.length,
    organisaties: shown.map((o) => row(o, statuses.get(o.code))),
    ...(remarks.length === 0 ? {} : { opmerkingen: remarks }),
    bron: PAGES,
    register: BRON,
  };
});
