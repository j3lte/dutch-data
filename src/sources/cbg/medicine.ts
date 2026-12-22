/** cbg_medicine: one product by registration number or name; a number shared by strengths gives all of them. */
import { Effect } from "effect";
import { AVAILABILITY, fileOf, frame, homeopathic, kind, monitoring, numberNote, sameName, substances, url, value, values } from "./answer.ts";
import type { Register } from "./file.ts";
import { vocabulary } from "./filters.ts";
import { askedNumber, euParts, looksLikeNumber, parts, type Asked } from "./numbers.ts";
import { register } from "./register.ts";
import { closest } from "../../lib/closest.ts";
import { norm } from "../../lib/text.ts";
import { amounts, fits, hasAll, haystack, haystacks, orderNote, readings, startsAs, strengthOf, withoutAmounts, words } from "./words.ts";

/** Full records up to this many rows; more (16 strengths of one name, 31 of one EU number) are listed short. */
const FULL = 4;
const MAX_LISTED = 40;
const MAX_CANDIDATES = 10;
const MAX_IMPORTS = 10;

interface Found {
  rows: number[];
  melding?: string;
}

function where(reg: Register, test: (i: number) => boolean): number[] {
  const out: number[] = [];
  for (let i = 0; i < reg.nummer.length; i++) if (test(i)) out.push(i);
  return out;
}

/** The rows of an EU number; a presentation the file lists narrows them, another one is said to be unknown. */
function byEu(reg: Register, asked: Extract<Asked, { kind: "eu" }>): Found {
  const rows: number[] = [];
  const listed: number[] = [];
  const { part } = asked;
  const last = asked.to ?? part;
  reg.nummer.forEach((nummer, i) => {
    const eu = euParts(nummer);
    if (eu?.base !== asked.base) return;
    rows.push(i);
    if (part !== null && last !== null && eu.from <= last && part <= eu.to) listed.push(i);
  });
  if (listed.length) return { rows: listed };
  if (part === null || rows.length === 0) return { rows };
  return { rows, melding: `The register does not say which strength or pack presentation ${String(part).padStart(3, "0")} is: every row of ${asked.base} is given.` };
}

/** The row's own number is enough; a reference typed along that is not the file's is pointed out. */
function byNational(reg: Register, asked: Extract<Asked, { kind: "national" }>): Found {
  const all = where(reg, (i) => reg.soort[i] !== "EU" && Number(parts(reg.nummer[i] as string).own) === asked.own);
  const sameKind = all.filter((i) => asked.soort === undefined || reg.soort[i]?.trim() === asked.soort);
  const rows = sameKind.length ? sameKind : all;
  const notes = [sameKind.length ? undefined : otherKind(reg, rows, asked), otherReference(reg, rows, asked)].filter(Boolean);
  return notes.length ? { rows, melding: notes.join(" ") } : { rows };
}

/** RVH asked, RVG found, or the other way round. */
function otherKind(reg: Register, [first]: readonly number[], asked: Extract<Asked, { kind: "national" }>): string | undefined {
  if (first === undefined) return undefined;
  return `The register has ${reg.soort[first]?.trim() as string} ${reg.nummer[first] as string}, not ${asked.soort as string}.`;
}

function otherReference(reg: Register, [first]: readonly number[], asked: Extract<Asked, { kind: "national" }>): string | undefined {
  if (first === undefined || asked.reference === null || Number(parts(reg.nummer[first] as string).reference) === asked.reference) return undefined;
  return `The register has this number as ${reg.nummer[first] as string}.`;
}

function byNumber(reg: Register, asked: Asked): Found {
  if (asked.kind === "eu") return byEu(reg, asked);
  if (asked.kind === "national") return byNational(reg, asked);
  return { rows: where(reg, (i) => reg.pagina[i] === `~nl/${asked.id}`) };
}

/** The registration number without the presentation and parallel-import parts: rows that share it are one product. */
function product(reg: Register, i: number): string {
  const nummer = reg.nummer[i] as string;
  return euParts(nummer)?.base ?? nummer;
}

interface Named extends Found {
  kandidaten: number[];
  /** The asked strength no name with these words has; the candidates are its other strengths. */
  sterkte?: string;
}

function registrations(n: number): string {
  return `${n} ${n === 1 ? "registration" : "registrations"}`;
}

/** The names that start with the asked words are the answer; what has them further on is only said to exist. */
function byStart(reg: Register, name: string, asked: readonly string[][], loose: readonly number[]): Named | undefined {
  const rows = loose.filter((i) => startsAs(haystacks(reg.naam[i] as string), asked));
  if (rows.length === 0) return undefined;
  const more = loose.length - rows.length;
  const elsewhere = more ? ` ${more} more have these words elsewhere in their name (cbg_search tekst).` : "";
  const differ = rows.length > 1 ? " They can differ in strength, form, holder or substances." : "";
  return { rows, kandidaten: [], melding: `${registrations(rows.length)} with this name "${name.trim()}".${differ}${elsewhere}` };
}

/** The names that have all words and write every asked amount the asked way. */
function having(reg: Register, asked: readonly string[][]): number[] {
  if (asked[0]?.length === 0) return [];
  return where(reg, (i) => fits(haystacks(reg.naam[i] as string), asked));
}

/** Nothing has the asked strength: the names that have the rest, to choose from. */
function otherStrengths(reg: Register, asked: readonly string[]): Named | undefined {
  const strengths = amounts(asked);
  const name = withoutAmounts(asked);
  if (strengths.length === 0 || name.length === 0) return undefined;
  const all = where(reg, (i) => hasAll(haystack(reg.naam[i] as string), name));
  const started = all.filter((i) => haystack(reg.naam[i] as string).startsWith(` ${name.join(" ")} `));
  const kandidaten = started.length ? started : all;
  return kandidaten.length ? { rows: [], kandidaten, sterkte: strengths.map((a) => a.text).join(", ") } : undefined;
}

/** The exact name; else the names it starts; else all words, and only when those fit one registration number. */
function byName(reg: Register, name: string): Named {
  const wanted = norm(name);
  const exact = where(reg, (i) => norm(reg.naam[i] as string) === wanted);
  if (exact.length) return { rows: exact, kandidaten: [] };
  const asked = readings(name);
  const loose = having(reg, asked);
  const started = byStart(reg, name, asked, loose);
  if (started) return started;
  if (loose.length && new Set(loose.map((i) => product(reg, i))).size === 1) return { rows: loose, kandidaten: [], melding: `"${name}" is not an exact name in the register; these are the registrations whose name has all its words.` };
  return (loose.length ? undefined : otherStrengths(reg, words(name))) ?? { rows: [], kandidaten: loose };
}

/** Which other rows are a copy of this one. */
function imports(reg: Register, i: number) {
  if (reg.soort[i] === "EU") return {};
  const own = Number(parts(reg.nummer[i] as string).own);
  const rows = where(reg, (j) => (reg.nummer[j] as string).includes("//") && Number(parts(reg.nummer[j] as string).reference) === own);
  if (rows.length === 0) return {};
  return { parallelImports: { uitleg: "The same medicine, imported from another EU country by other companies, each with its own registration.", aantal: rows.length, nummers: rows.slice(0, MAX_IMPORTS).map((j) => reg.nummer[j] as string) } };
}

function reference(reg: Register, i: number) {
  const number = parts(reg.nummer[i] as string);
  if (number.reference === null) return {};
  const found = where(reg, (j) => reg.soort[j] !== "EU" && j !== i && Number(parts(reg.nummer[j] as string).own) === Number(number.reference))[0];
  const of = { nummer: number.reference, naam: found === undefined ? null : (reg.naam[found] as string) };
  if (number.duplicate) return { duplicaatVan: { ...of, uitleg: "This is a second registration that is a copy of that one, often sold under a store's own brand. It is not an import." } };
  return { parallelImportVan: { ...of, uitleg: "Another company imported from another EU country the medicine that is registered in the Netherlands under that number; it sells it under this registration, with its own leaflet." } };
}

/** "N02BE01 - Paracetamol" as code and name. */
function atc(entry: string): { code: string; naam: string } {
  const [code = entry, ...name] = entry.split(" - ");
  return { code, naam: name.join(" - ") };
}

/**
 * The leaflet and SmPC. A centrally registered (EU) product has neither on its own: the file links EMA's product
 * information, one PDF with both, which must not read as "no leaflet".
 */
function leaflet(reg: Register, i: number): Record<string, string | null> {
  const smpc = url(reg.smpc[i] as string);
  if (reg.soort[i] === "EU" && !reg.bijsluiter[i]) return { productinformatie: smpc };
  return { bijsluiter: url(reg.bijsluiter[i] as string), smpc };
}

function documents(reg: Register, i: number) {
  const extra = { beoordelingsrapport: url(reg.par[i] as string), beoordelingsrapportSamenvatting: url(reg.spar[i] as string), risicomateriaal: url(reg.armm[i] as string) };
  const news = reg.nieuws.find((n) => n[0] === i);
  return {
    pagina: url(reg.pagina[i] as string),
    ...leaflet(reg, i),
    ...(reg.bijsluiterDatum[i] ? { bijsluiterGewijzigd: reg.bijsluiterDatum[i] } : {}),
    ...(reg.smpcDatum[i] ? { smpcGewijzigd: reg.smpcDatum[i] } : {}),
    ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== null)),
    ...(news ? { nieuws: { url: news[1], datum: news[2] } } : {}),
  };
}

function full(reg: Register, i: number) {
  const potentie = reg.potentie[i] as string;
  const hulp = reg.hulp[i];
  return {
    nummer: reg.nummer[i] as string,
    ...kind(reg, i),
    naam: reg.naam[i] as string,
    houder: value(reg, "houder", reg.houder[i]),
    ingeschreven: reg.ingeschreven[i] as string,
    aflevering: (value(reg, "aflevering", reg.aflevering[i]) ?? "").split("; "),
    vorm: value(reg, "vorm", reg.vorm[i]),
    toediening: value(reg, "route", reg.route[i]),
    werkzameStoffen: values(reg, "stof", reg.stof[i] ?? []),
    ...(potentie ? { potentie: potentie.split("#").map((p) => p.trim()).filter(Boolean) } : {}),
    atc: values(reg, "atc", reg.atc[i] ?? []).map(atc),
    hulpstoffen: hulp ? values(reg, "hulp", hulp) : null,
    extraMonitoring: monitoring(reg, i),
    procedurenummer: reg.procedure[i] || null,
    ...reference(reg, i),
    ...sameName(reg, i),
    ...imports(reg, i),
    ...documents(reg, i),
  };
}

function brief(reg: Register, i: number) {
  return {
    nummer: reg.nummer[i] as string,
    naam: reg.naam[i] as string,
    ...homeopathic(reg, i),
    stoffen: substances(reg, i),
    vorm: value(reg, "vorm", reg.vorm[i]),
    aflevering: value(reg, "aflevering", reg.aflevering[i]),
    pagina: url(reg.pagina[i] as string),
    ...leaflet(reg, i),
    ...sameName(reg, i),
  };
}

function hit(reg: Register, found: Found) {
  const { rows, melding } = found;
  const short = rows.length > FULL;
  const notes = [melding, short ? numberNote(rows.map((i) => reg.nummer[i] as string)) : undefined, short ? `${rows.length} registrations${rows.length > MAX_LISTED ? `, ${MAX_LISTED} listed` : ""}: ask one by its exact name for the full record.` : undefined].filter(Boolean);
  return {
    gevonden: true,
    totaal: rows.length,
    ...(notes.length ? { melding: notes.join(" ") } : {}),
    registraties: short ? rows.slice(0, MAX_LISTED).map((i) => brief(reg, i)) : rows.map((i) => full(reg, i)),
    ...frame(reg),
    letOp: `${frame(reg).letOp} ${AVAILABILITY}`,
  };
}

function whyMissed(reg: Register, asked: string, found: Named, isNumber: boolean): string {
  if (found.sterkte) return `The strength ${found.sterkte} was not found under that name in ${fileOf(reg)}. The candidates have the name, each with its own strength; an amount per ml, dose, hour or gram is another strength. Ask one by number.`;
  if (found.kandidaten.length) return `No single product is named "${asked}". Ask one of the candidates by number.`;
  if (!isNumber && looksLikeNumber(asked)) return `"${asked}" could not be read as a registration number: write it like RVG 12345, RVH 12345 or EU/1/17/1251, or give the name.`;
  return `"${asked}" is not in ${fileOf(reg)}: it may be withdrawn (withdrawn products are removed), newer than the file${isNumber ? " or mistyped" : " or spelled differently"}.`;
}

function candidates(reg: Register, rows: readonly number[]) {
  const shown = rows.slice(0, MAX_CANDIDATES).map((i) => ({ nummer: reg.nummer[i] as string, naam: reg.naam[i] as string, sterkte: strengthOf(reg.naam[i] as string), ...homeopathic(reg, i) }));
  return rows.length ? { totaalKandidaten: rows.length, kandidaten: shown } : {};
}

function miss(reg: Register, asked: string, found: Named, isNumber: boolean) {
  const near = isNumber || found.kandidaten.length || looksLikeNumber(asked) ? [] : closest(words(asked)[0] ?? "", vocabulary(reg.naam));
  return {
    gevonden: false,
    totaal: 0,
    melding: whyMissed(reg, asked, found, isNumber),
    registraties: [],
    ...candidates(reg, found.kandidaten),
    ...(near.length ? { bedoelde: near } : {}),
    ...frame(reg),
    letOp: `${frame(reg).letOp} ${AVAILABILITY}`,
  };
}

export const medicine = Effect.fn("cbg.medicine")(function* (middel: string) {
  const reg = yield* register();
  const asked = askedNumber(middel);
  const found = asked ? { ...byNumber(reg, asked), kandidaten: [] } : byName(reg, middel);
  const out = found.rows.length ? hit(reg, found) : miss(reg, middel.trim(), found, asked !== undefined);
  // over every name that has the words, not only those shown: the other order may be the one meant
  const order = asked ? undefined : orderNote(middel, having(reg, readings(middel)).map((i) => reg.naam[i] as string));
  return order ? { ...out, melding: [(out as { melding?: string }).melding, order].filter(Boolean).join(" ") } : out;
});
