/**
 * Register records → what the tools return. Search answers carry the FULL record (~12 KB each, HTML strings), so rows
 * are cut down to a summary here, before anything is cached. Quirks (probed 2026-12-21): `name` has zero-width spaces
 * and trailing blanks; `url` is always null (the public page is built from `lars`); `create_dt` is the registration
 * time; `description` is null while `description_short` holds the summary; most long fields are HTML or null.
 */
import { htmlToText } from "../../lib/html-text.ts";
import { ORIGIN } from "./client.ts";
import type { OrgRow } from "./filters.ts";

export type Obj = Record<string, unknown>;

const SUMMARY_CHARS = 300;
const SECTION_CHARS = 4000;
const ZERO_WIDTH = /[\u200b\u200c\u200d\ufeff]/g;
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
    begin: plain(r.begin_date),
    geregistreerd: day(r.create_dt),
    samenvatting: cut(textOf(r.description_short) ?? textOf(r.description), SUMMARY_CHARS),
    url: publicUrl(lars),
  };
}

export interface Page {
  totaal: number;
  rows: Row[];
}

export interface Answer {
  results?: Obj[];
  total_count?: number;
  filter_data?: Record<string, FacetRow[] | undefined>;
}

interface FacetRow {
  label?: string;
  key?: string;
  count?: number;
  has_children?: boolean | null;
}

export function pageOf(a: Answer): Page {
  const rows = (a.results ?? []).map(summaryRow);
  return { totaal: a.total_count ?? rows.length, rows };
}

export interface Group {
  waarde: string;
  label: string;
  aantal: number;
  heeftOnderdelen?: boolean;
}

/** The counted values of one facet, count 0 left out (a facet lists values the filters exclude). */
export function facetRows(a: Answer, facet: string): { waarde: string; label: string; aantal: number; hasChildren: boolean }[] {
  return (a.filter_data?.[facet] ?? []).flatMap((f) => {
    const waarde = plain(f.key);
    if (waarde === null || !f.count) return [];
    return [{ waarde, label: plain(f.label) ?? waarde, aantal: f.count, hasChildren: f.has_children === true }];
  });
}

/** The organisation facet as rows for name resolution. */
export function orgRows(a: Answer): OrgRow[] {
  return facetRows(a, "organisation").map((f) => ({ key: f.waarde, label: f.label, aantal: f.aantal, heeftOnderdelen: f.hasChildren }));
}

export function providerNames(a: Answer): string[] {
  return facetRows(a, "provider").map((f) => f.waarde);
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

function withLinks(text: string | null, list: readonly string[]): string | null {
  if (!list.length) return text;
  return `${text === null ? "" : `${text}\n`}${list.join("\n")}`;
}

function labelled(label: string, ...parts: (string | null)[]): string | null {
  const text = parts.filter((p) => p !== null).join("\n");
  return text === "" ? null : `${label}: ${text}`;
}

interface Section {
  key: string;
  text: string | null;
}

/** Long text sections of a record, in reading order. */
function sections(r: Obj): Section[] {
  const impacttoetsen = [
    textOf(r.impacttoetsen),
    labelled("IAMA", textOf(r.iama), textOf(r.iama_description)),
    labelled("DPIA", textOf(r.dpia), textOf(r.dpia_description)),
  ].filter((p) => p !== null);
  const toetsen = withLinks(impacttoetsen.length ? impacttoetsen.join("\n") : null, links(r.impacttoetsen_grouping));
  return [
    { key: "doel", text: textOf(r.goal) },
    { key: "impact", text: textOf(r.impact) },
    { key: "proportionaliteit", text: textOf(r.proportionality) },
    { key: "besluitvorming", text: textOf(r.decision_making_process) },
    { key: "wettelijkeGrondslag", text: withLinks(textOf(r.lawful_basis), [...links(r.lawful_basis_grouping), ...(plain(r.lawful_basis_link) ? [plain(r.lawful_basis_link) as string] : [])]) },
    { key: "impacttoetsen", text: toetsen },
    { key: "bronnen", text: withLinks(textOf(r.source_data), [...links(r.source_data_grouping), ...(plain(r.source_data_link) ? [plain(r.source_data_link) as string] : [])]) },
    { key: "methodenEnModellen", text: textOf(r.methods_and_models) },
    { key: "menselijkeTussenkomst", text: textOf(r.human_intervention) },
    { key: "risicobeheer", text: textOf(r.risks) },
    { key: "monitoring", text: textOf(r.monitoring) },
    { key: "bezwaarprocedure", text: textOf(r.objection_procedure) },
    { key: "leverancier", text: textOf(r.provider) },
    { key: "documentatie", text: textOf(r.documentation) },
    { key: "tags", text: textOf(r.tags) },
  ];
}

function identity(r: Obj, lars: string): Obj {
  return {
    lars,
    naam: plain(r.name),
    organisatie: plain(r.organization),
    orgId: plain(r.org_id),
    afdeling: plain(r.department),
    status: plain(r.status),
    publicatiecategorie: plain(r.publication_category),
    categorie: categories(r.category),
    begin: plain(r.begin_date),
    einde: plain(r.end_date),
    geregistreerd: day(r.create_dt),
    herzien: day(r.revision_date),
    url: publicUrl(lars),
    website: plain(r.website),
    contact: plain(r.contact_email),
  };
}

/** One record in full: identity plus the sections as text, each capped (the names of cut sections are in `notities`). */
export function detailOf(r: Obj): Obj {
  const lars = String(r.lars ?? "");
  const out = Object.fromEntries(Object.entries(identity(r, lars)).filter(([, v]) => v !== null));
  const capped: string[] = [];
  for (const s of sections(r)) {
    if (s.text === null) continue;
    if (s.text.length > SECTION_CHARS) capped.push(s.key);
    out[s.key] = cut(s.text, SECTION_CHARS);
  }
  if (capped.length) out.notities = [`Cut at ${SECTION_CHARS} characters: ${capped.join(", ")}. Full text: ${publicUrl(lars)}`];
  return out;
}
