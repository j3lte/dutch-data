/** What was typed (a code, a number, a domain or a name) and which organisations a name means. Pure. */
import { closest, fold } from "../../lib/closest.ts";
import { ABBREVIATIONS, bareName, expandAbbreviation, placeVariants, sharingAWord } from "../../lib/org-name.ts";
import { words } from "../../lib/prefix-pick.ts";
import { pushTo } from "../../lib/multimap.ts";
import { CODE, type OrgType } from "./model.ts";
import type { Version } from "./seed-format.ts";

export interface Org {
  code: string;
  type: OrgType;
  /** As the register writes it: "gemeente Bergen (NH)". */
  naam: string;
  /** The register's own abbreviation. */
  afk?: string;
}

export interface Query {
  soort: "code" | "oin" | "rsin" | "kvkNummer" | "domein" | "naam";
  waarde: string;
}

const NUMBER_PREFIX = /^(oin|rsin|kvk)[\s-]*(?:nummer)?\s*:?\s*/i;
const KIND_OF_PREFIX: Readonly<Record<string, Query["soort"]>> = { oin: "oin", rsin: "rsin", kvk: "kvkNummer" };
const BY_LENGTH: Readonly<Record<number, Query["soort"]>> = { 20: "oin", 9: "rsin", 8: "kvkNummer" };
const DIGITS = /^[\d .]+$/;
/** A web or e-mail address. Without a scheme only known endings count, so "St.Eustatius" stays a name. */
const HOST = /^(?:https?:\/\/(?:[^\s@/]+@)?([a-z0-9.-]+)|(?:[^\s@/]+@)?((?:[a-z0-9-]+\.)+(?:nl|com|org|net|eu|frl|amsterdam|info|nu|bq|gov)))(?::\d+)?(?:[/?#]\S*)?$/i;

function numberQuery(s: string): Query | undefined {
  const prefix = NUMBER_PREFIX.exec(s);
  const rest = prefix === null ? s : s.slice(prefix[0].length);
  if (!DIGITS.test(rest)) return undefined;
  const digits = rest.replace(/[ .]/g, "");
  const soort = prefix === null ? BY_LENGTH[digits.length] : KIND_OF_PREFIX[(prefix[1] as string).toLowerCase()];
  return soort === undefined ? undefined : { soort, waarde: digits };
}

export function readQuery(input: string): Query {
  const s = input.trim();
  const lower = s.toLowerCase();
  if (CODE.test(lower)) return { soort: "code", waarde: lower };
  const number = numberQuery(s);
  if (number !== undefined) return number;
  const host = HOST.exec(s);
  const domain = (host?.[1] ?? host?.[2])?.toLowerCase().replace(/^www\./, "");
  return domain === undefined ? { soort: "naam", waarde: s } : { soort: "domein", waarde: domain };
}

/** Where the shared table lacks a ministry, or names one the register has ended. */
const SHORT = new Map([
  ...ABBREVIATIONS,
  ...Object.entries({
    // the register writes RVS for the Raad voor Volksgezondheid en Samenleving and nothing for the Raad van State
    rvs: "raad van state",
    lnv: "ministerie van landbouw visserij voedselzekerheid en natuur",
    lvvn: "ministerie van landbouw visserij voedselzekerheid en natuur",
    def: "ministerie van defensie",
    fin: "ministerie van financien",
    kgg: "ministerie van klimaat en groene groei",
    aenm: "ministerie van asiel en migratie",
    vrom: "ministerie van volkshuisvesting ruimtelijke ordening en milieubeheer",
  }),
]);

const KIND = /^(gemeente|provincie|ministerie(?: van)?|waterschap|hoogheemraadschap(?: van)?|wetterskip|openbaar lichaam) /;
const KIND_TYPE: Readonly<Record<string, OrgType>> = { gemeente: "gemeente", provincie: "provincie", ministerie: "ministerie", waterschap: "waterschap", hoogheemraadschap: "waterschap", wetterskip: "waterschap", openbaar: "overig" };

interface Named {
  org: Org;
  /** Exactly the register's name. */
  full: string;
  /** Without the kind of body, and without an addition in brackets. */
  loose: string[];
  /** Without the kind, addition kept: "bergen nh". */
  core: string;
}

function named(org: Org, naam: string): Named {
  const full = words(naam);
  const bare = bareName(naam);
  const core = full.replace(KIND, "");
  return { org, full, core, loose: [core, bare, bare.replace(KIND, "")] };
}

export interface Found {
  hits: Org[];
  /** Former organisations of the same name, left out of `hits`. */
  ook: Org[];
  /** Only when nothing matched: names that look alike. */
  near: Org[];
  /** The name matched only in part, or was an earlier name. */
  hoe?: "deel" | "oude naam";
  /** What was typed is one body's name and another's abbreviation. */
  beide?: true;
}

interface Typed {
  variants: Set<string>;
  /** "waterschap delfland" → waterschap + "delfland". */
  kind: OrgType | undefined;
  rest: string;
}

function typed(q: string): Typed {
  const w = words(q);
  const kind = KIND.exec(w)?.[1]?.split(" ")[0];
  return { variants: new Set([w, ...placeVariants(w)]), kind: kind === undefined ? undefined : KIND_TYPE[kind], rest: w.replace(KIND, "") };
}

type Tier = (all: readonly Named[], t: Typed) => Named[];

const exact: Tier = (all, t) => all.filter((n) => t.variants.has(n.full));

const loose: Tier = (all, t) => all.filter((n) => n.loose.some((l) => t.variants.has(l)) || (n.org.type === t.kind && n.loose.includes(t.rest)));

const short: Tier = (all, t) => {
  const long = expandAbbreviation([...t.variants][0] as string, SHORT);
  return long === undefined ? [] : all.filter((n) => n.full === long || n.core === long);
};

/** The register's own abbreviation of a body. */
const registered: Tier = (all, t) => all.filter((n) => n.org.afk !== undefined && (t.variants.has(words(n.org.afk)) || (n.org.type === t.kind && words(n.org.afk) === t.rest)));

const partial: Tier = (all, t) => {
  const need = t.rest.split(" ").filter((w) => w !== "");
  if (need.length === 0) return [];
  return all.filter((n) => (t.kind === undefined || n.org.type === t.kind) && need.every((w) => ` ${n.full} `.includes(` ${w} `)));
};

/** Organisations whose earlier name is the one typed. */
function byOldName(orgs: readonly Org[], was: Readonly<Record<string, Version>>, t: Typed): Org[] {
  const byCode = new Map(orgs.map((o) => [o.code, o]));
  const codes = new Set<string>();
  for (const v of Object.values(was)) {
    const n = byCode.get(v.code);
    if (n !== undefined && [exact, loose].some((tier) => tier([named(n, v.naam)], t).length > 0)) codes.add(v.code);
  }
  return [...codes].map((c) => byCode.get(c) as Org);
}

const NEAR = 5;

function nearNames(all: readonly Named[], t: Typed): Org[] {
  const byCore = new Map<string, Org[]>();
  for (const n of all) pushTo(byCore, n.core, n.org);
  const close = closest(t.rest, [...byCore.keys()], { max: NEAR }).flatMap((c) => byCore.get(c) ?? []);
  const shared = sharingAWord([...t.variants], all.map((n) => n.org), (o) => o.naam);
  return [...new Set([...close, ...shared])].slice(0, NEAR);
}

/** Current bodies win over former ones of the same name. */
function split(hits: Org[], former: ReadonlySet<string>, hoe?: Found["hoe"]): Found {
  const current = hits.filter((o) => !former.has(o.code));
  const picked = current.length > 0 ? current : hits;
  return { hits: picked, ook: current.length > 0 ? hits.filter((o) => former.has(o.code)) : [], near: [], ...(hoe === undefined ? {} : { hoe }) };
}

const unique = (orgs: readonly Org[]) => [...new Set(orgs)];

/**
 * A name and an abbreviation can be the same letters ("Duo+" and DUO), so both are asked. When all of them are former,
 * a living body that had the name is put before them.
 */
function whole(all: readonly Named[], orgs: readonly Org[], was: Readonly<Record<string, Version>>, former: ReadonlySet<string>, t: Typed): Found | undefined {
  const tier = [exact, loose].map((f) => f(all, t)).find((hits) => hits.length > 0) ?? [];
  const byName = tier.map((n) => n.org);
  const byShort = unique([...short(all, t), ...registered(all, t)].map((n) => n.org));
  const hits = unique([...byName, ...byShort]);
  if (hits.length === 0) return undefined;
  const living = hits.some((o) => !former.has(o.code)) ? [] : byOldName(orgs, was, t).filter((o) => !former.has(o.code));
  if (living.length > 0) return { hits: [...living, ...hits], ook: [], near: [], hoe: "oude naam" };
  const both = byName.length > 0 && byShort.some((o) => !byName.includes(o));
  return { ...split(hits, former), ...(both ? { beide: true as const } : {}) };
}

export function findOrgs(q: string, orgs: readonly Org[], was: Readonly<Record<string, Version>>, former: ReadonlySet<string>): Found {
  const t = typed(q);
  if (fold(q) === "") return { hits: [], ook: [], near: [] };
  const all = orgs.map((o) => named(o, o.naam));
  const found = whole(all, orgs, was, former, t);
  if (found !== undefined) return found;
  const old = byOldName(orgs, was, t);
  if (old.length > 0) return split(old, former, "oude naam");
  const part = partial(all, t).map((n) => n.org);
  if (part.length > 0) return split(part, former, "deel");
  return { hits: [], ook: [], near: nearNames(all, t) };
}
