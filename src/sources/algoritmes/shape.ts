/**
 * Register records → what the tools return. Search answers carry the FULL record (~12 KB each, HTML strings), so rows
 * are cut down to a summary here, before anything is cached. Quirks (checked on all 1 718 records, 2026-12-21): `name`
 * can have zero-width spaces and trailing blanks; `url` is not the register page but, in 189 records, the body's own page
 * about the algorithm (the register page is built from `lars`); `create_dt` is the registration time; `begin_date` can
 * be "-". Fields of older standard versions (revision_date, impact, iama, dpia, monitoring, documentation,
 * objection_procedure, department, decision_making_process, lawful_basis_link, source_data_link, description) are empty
 * in every record, so they are not read.
 */
import { ZERO_WIDTH, htmlToText } from "../../lib/html-text.ts";
import { ORIGIN } from "./client.ts";
import type { Body, ProviderRow } from "./filters.ts";
import { isFuzzy } from "./match.ts";
import type { OrgRow } from "./organisation-name.ts";

export type Obj = Record<string, unknown>;

const SUMMARY_CHARS = 300;
const SECTION_CHARS = 4000;
const SPACES = /\s+/g;

export function publicUrl(lars: string): string {
  return `${ORIGIN}/nl/algoritme/${lars}`;
}

/** A non-empty trimmed string, else null. */
export function plain(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(ZERO_WIDTH, "").replace(SPACES, " ").trim();
  return t === "" ? null : t;
}

/** An HTML (or plain) field as text, null when empty. */
export function textOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = htmlToText(v);
  return t === "" ? null : t;
}

function cut(s: string | null, max: number): string | null {
  if (s === null || s.length <= max) return s;
  return `${s.slice(0, max).trimEnd()}…`;
}

function day(v: unknown): string | null {
  return typeof v === "string" && v.length >= 10 ? v.slice(0, 10) : null;
}

function titles(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => {
    const t = plain((x as Obj | null)?.title);
    return t === null ? [] : [t];
  });
}

function joined(list: readonly string[]): string | null {
  return list.length ? list.join("; ") : null;
}

/** `begin_date` as registered ("2026-01", sometimes a month name); "-" is empty. */
function begin(v: unknown): string | null {
  const t = plain(v);
  return t !== null && /[a-z0-9]/i.test(t) ? t : null;
}

function categories(v: unknown): string | null {
  return Array.isArray(v) ? joined(v.flatMap((x) => plain(x) ?? [])) : null;
}

export interface Row {
  lars: string;
  naam: string | null;
  organisatie: string | null;
  orgId: string | null;
  status: string | null;
  publicatiecategorie: string | null;
  categorie: string | null;
  impacttoetsen: string | null;
  begin: string | null;
  geregistreerd: string | null;
  samenvatting: string | null;
  url: string;
}

/** One search hit as a uniform summary row. */
export function summaryRow(r: Obj): Row {
  const lars = String(r.lars ?? "");
  return {
    lars,
    naam: plain(r.name),
    organisatie: plain(r.organization),
    orgId: plain(r.org_id),
    status: plain(r.status),
    publicatiecategorie: plain(r.publication_category),
    categorie: categories(r.category),
    impacttoetsen: joined(titles(r.impacttoetsen_grouping)),
    begin: begin(r.begin_date),
    geregistreerd: day(r.create_dt),
    samenvatting: cut(textOf(r.description_short), SUMMARY_CHARS),
    url: publicUrl(lars),
  };
}

interface FacetRow {
  label?: string;
  key?: string;
  count?: number;
  has_children?: boolean | null;
}

export interface Answer {
  results?: Obj[];
  total_count?: number;
  filter_data?: Record<string, FacetRow[] | undefined>;
}

/** What every answer says about itself, next to its rows or counts. */
interface Meta {
  totaal: number;
  /** The search words matched nothing exactly: these are the register's similar-word results. */
  fuzzy: boolean;
}

/** The asked-for organisation as the answer's own facet names it. */
export interface OrgMeta {
  naam: string;
  heeftOnderdelen: boolean;
}

export interface Page extends Meta {
  rows: Row[];
  org?: OrgMeta;
}

export interface Group {
  /** The upstream key as it is, blanks included: sending it back as a filter must match. */
  waarde: string;
  label: string;
  aantal: number;
  hasChildren: boolean;
}

export interface Counts extends Meta {
  facets: Record<string, Group[]>;
}

function metaOf(a: Answer, body: Body): Meta {
  const records = a.results ?? [];
  return { totaal: a.total_count ?? records.length, fuzzy: isFuzzy(body.searchtext, records) };
}

function groupsOf(rows: readonly FacetRow[]): Group[] {
  return rows.flatMap((f) => {
    if (typeof f.key !== "string" || plain(f.key) === null || !f.count) return [];
    return [{ waarde: f.key, label: plain(f.label) ?? f.key, aantal: f.count, hasChildren: f.has_children === true }];
  });
}

/** Every facet of an answer, count 0 left out (a facet lists values the filters exclude). */
export function countsOf(a: Answer, body: Body): Counts {
  return { ...metaOf(a, body), facets: Object.fromEntries(Object.entries(a.filter_data ?? {}).map(([k, v]) => [k, groupsOf(v ?? [])])) };
}

export function orgMeta(rows: readonly Group[], key: string | undefined): OrgMeta | undefined {
  const own = key === undefined ? undefined : rows.find((r) => r.waarde === key);
  return own && { naam: own.label, heeftOnderdelen: own.hasChildren };
}

export function pageOf(a: Answer, body: Body): Page {
  const org = orgMeta(groupsOf(a.filter_data?.organisation ?? []), body.organisation);
  return { ...metaOf(a, body), rows: (a.results ?? []).map(summaryRow), ...(org ? { org } : {}) };
}

/** The organisation facet as rows for name resolution. */
export function orgRows(c: Counts): OrgRow[] {
  return (c.facets.organisation ?? []).map((f) => ({ key: f.waarde, label: f.label, aantal: f.aantal, heeftOnderdelen: f.hasChildren }));
}

export function providerRows(c: Counts): ProviderRow[] {
  return (c.facets.provider ?? []).map((f) => ({ key: f.waarde, aantal: f.aantal }));
}

function links(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => {
    const o = x as Obj | null;
    const title = plain(o?.title);
    const link = plain(o?.link);
    if (title === null && link === null) return [];
    return [link === null ? (title as string) : `${title ?? "link"}: ${link}`];
  });
}

interface Section {
  key: string;
  text: string | null;
  /** Lines that stay whole when the text is cut. */
  links?: string[];
}

/** Long text sections of a record, in reading order. */
function sections(r: Obj): Section[] {
  return [
    { key: "doel", text: textOf(r.goal) },
    { key: "proportionaliteit", text: textOf(r.proportionality) },
    { key: "wettelijkeGrondslag", text: textOf(r.lawful_basis), links: links(r.lawful_basis_grouping) },
    { key: "impacttoetsen", text: textOf(r.impacttoetsen), links: links(r.impacttoetsen_grouping) },
    { key: "bronnen", text: textOf(r.source_data), links: links(r.source_data_grouping) },
    { key: "methodenEnModellen", text: textOf(r.methods_and_models) },
    { key: "menselijkeTussenkomst", text: textOf(r.human_intervention) },
    { key: "risicobeheer", text: textOf(r.risks) },
    { key: "leverancier", text: textOf(r.provider) },
    { key: "tags", text: textOf(r.tags) },
  ];
}

function sectionText(s: Section): string | null {
  const parts = [cut(s.text, SECTION_CHARS), ...(s.links ?? [])].filter((p) => p !== null);
  return parts.length ? parts.join("\n") : null;
}

function identity(r: Obj, lars: string): Obj {
  return {
    lars,
    naam: plain(r.name),
    organisatie: plain(r.organization),
    orgId: plain(r.org_id),
    status: plain(r.status),
    publicatiecategorie: plain(r.publication_category),
    categorie: categories(r.category),
    begin: begin(r.begin_date),
    einde: plain(r.end_date),
    geregistreerd: day(r.create_dt),
    url: publicUrl(lars),
    eigenPagina: plain(r.url),
    website: plain(r.website),
    broncode: plain(r.publiccode),
    verwerkingsregister: plain(r.process_index_url),
    contact: plain(r.contact_email),
  };
}

/** One record in full: identity plus the sections as text, each capped (the names of cut sections are in `notities`). */
export function detailOf(r: Obj): Obj {
  const lars = String(r.lars ?? "");
  const out = Object.fromEntries(Object.entries(identity(r, lars)).filter(([, v]) => v !== null));
  const capped: string[] = [];
  for (const s of sections(r)) {
    const text = sectionText(s);
    if (text === null) continue;
    if (s.text !== null && s.text.length > SECTION_CHARS) capped.push(s.key);
    out[s.key] = text;
  }
  if (capped.length) out.notities = [`Cut at ${SECTION_CHARS} characters: ${capped.join(", ")}. Full text: ${publicUrl(lars)}`];
  return out;
}
