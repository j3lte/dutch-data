/** dso_documents: the documents of the Omgevingswet, the old plans and the drafts that cover a place. */
import { Clock, Effect } from "effect";
import { dayAt } from "../../lib/dates.ts";
import { uniformRows } from "../../lib/output.ts";
import { AppConfig } from "../../core/config.ts";
import { keyNeeded, keyUsable } from "../../core/keys.ts";
import { approximate, gapsOf, geometryAt, header, NO_ADVICE, part, sentences, unlessAllFailed, type Part } from "./answer.ts";
import { documentsAt, documentsOf } from "./client.ts";
import { documentList, draftList, laterList, planList, twoYearsOn, versionOf, type Doc, type DocList, type DsoFn, type Listed } from "./data.ts";
import type { Draft } from "./drafts.ts";
import { PLANNEN_KEY, PRESENTEREN_KEY } from "./keys.ts";
import { planRow, policyRow, splitByPons, type OldPlans } from "./old-plans.ts";
import { resolvePlace, type Place } from "./place.ts";
import { planGroups, type Plan, type PlanGroups } from "./plans.ts";

export const SOORTEN = ["regels", "beleid", "ontwerp", "alles"] as const;
export type Soort = (typeof SOORTEN)[number];

const RULES = /^(Omgevingsplan|Omgevingsverordening|Waterschapsverordening|Voorbeschermingsregels.*|Projectbesluit)$/;
const POLICY = /^(Omgevingsvisie|Programma)$/;
const CLOSED_SHOWN = 3;

const NAMES: Record<Soort, string> = {
  regels: "the omgevingsplan, verordeningen and other documents of the Omgevingswet at this place",
  beleid: "visies and programma's at this place",
  ontwerp: "drafts (ontwerpregelingen) at this place",
  alles: "the documents of the Omgevingswet at this place",
};
const LATER = "documents that are decided but not in force yet";
const OLD_PLANS = "old plans (bestemmingsplannen) at this place, which may apply";
const PLAN_NAMES: Record<Soort, string> = {
  regels: OLD_PLANS,
  beleid: "old-style (Wro) policy such as a structuurvisie at this place",
  ontwerp: "old-style (Wro) plans in development at this place",
  alles: OLD_PLANS,
};
type Group = "oude_plannen" | "plannen_in_ontwikkeling" | "oud_beleid";
/** Which groups of old plans each soort lists; the others are counted. */
const LISTED: Record<Soort, readonly Group[]> = {
  regels: ["oude_plannen", "plannen_in_ontwikkeling"],
  beleid: ["oud_beleid"],
  ontwerp: ["plannen_in_ontwikkeling"],
  alles: ["oude_plannen", "plannen_in_ontwikkeling", "oud_beleid"],
};

const NOTES = {
  nothing: "Nothing was found here. That does not mean that no rules apply: check the place (at sea or outside the Netherlands there is often nothing).",
  gemeente: "For a gemeente name only the documents of the gemeente itself are listed, not those of the provincie, waterschap or Rijk.",
  gemeentePlans: "Old plans and old-style policy are listed per address only: give an address or a coordinate.",
  moreDocuments: "More documents than were read: the list is not complete.",
  morePlans: "More old plans than were read: the list is not complete.",
  moreDrafts: "More drafts than were read: the list is not complete.",
  searched: "Searched: drafts of every kind (omgevingsplan, verordeningen, visies, programma's, projectbesluiten).",
  searchedGemeente: "Searched: drafts of every kind that the gemeente itself published, not those of the provincie, waterschap or Rijk.",
  wro: "Old-style (Wro) plans that are not in force yet are in plannen_in_ontwikkeling.",
  moreLater: "More documents that are not in force yet than were read: the list is not complete.",
  wroGemeente: "Old-style (Wro) draft plans are searched per address only.",
  noPublication: "A draft without publicatie gives no usable link.",
  parcel: "Checked on the parcel, not only the address point: a listed document or plan can cover only a part of it (dso_zoning says where for old plans; dso_rules checks the address point).",
  notLooked: "Documents that are decided but not in force yet are not in this answer: soort=ontwerp looks for them on one day, two years ahead.",
  newVersion: "For nieuwe_versie, dso_text and dso_rules give today's version: the coming text is at the row's link.",
  newUnlinked: "For nieuwe_versie, dso_text and dso_rules give today's version: look for the coming text at kaart.",
  sameChange: "A tot that equals the vanaf of a nieuwe_versie row is that same change.",
  cutToday: "Not every document in force today was read, so a row in nog_niet_in_werking can be a new version without nieuwe_versie.",
} as const;

function docRow({ id, soort, titel, van, versie, sinds, tot }: Doc) {
  return { id, soort, titel, van, ...(versie === undefined ? {} : { versie }), ...(sinds ? { sinds } : {}), ...(tot ? { tot } : {}) };
}

function counted(docs: readonly Doc[]): string {
  const counts = new Map<string, number>();
  for (const d of docs) counts.set(d.soort, (counts.get(d.soort) ?? 0) + 1);
  return [...counts].map(([soort, n]) => `${soort} ${n}`).join(", ");
}

function rowsIf<T extends object>(key: string, rows: readonly T[]): Record<string, unknown> {
  return rows.length ? { [key]: uniformRows(rows) } : {};
}

function documentFields(soort: Soort, list: DocList): { fields: Record<string, unknown>; hidden: string[] } {
  const rules = list.docs.filter((d) => RULES.test(d.soort));
  const policy = list.docs.filter((d) => POLICY.test(d.soort));
  const other = list.docs.filter((d) => !RULES.test(d.soort) && !POLICY.test(d.soort));
  const shown = { regels: soort === "regels" || soort === "alles" ? rules : [], beleid: soort === "beleid" || soort === "alles" ? policy : [], overig: soort === "alles" ? other : [] };
  const listed = new Set([...shown.regels, ...shown.beleid]);
  const hidden = soort === "alles" ? [] : list.docs.filter((d) => !listed.has(d));
  return {
    fields: { ...rowsIf("regels", shown.regels.map(docRow)), ...rowsIf("beleid", shown.beleid.map(docRow)), ...rowsIf("overig", shown.overig.map(docRow)) },
    hidden: hidden.length ? [counted(hidden)] : [],
  };
}

function draftRow({ id, technischId, soort, titel, eigenaar, besluitTitel, begin, einde, staat, publicatie }: Draft) {
  return { id, technischId, soort, titel, van: eigenaar, ...(besluitTitel ? { besluit: besluitTitel } : {}), ...(begin ? { begin } : {}), ...(einde ? { einde } : {}), staat, ...(publicatie ? { publicatie } : {}) };
}

const ORDER = ["ter inzage", "nog niet begonnen", "termijn onbekend"] as const;

/** Whether any draft is open today; said only of a whole list, and a term that is unknown is not a closed one. */
function openNotes({ rows, compleet }: Listed<Draft>, datum: string): string[] {
  if (!compleet || !rows.length || rows.some((d) => d.staat === "ter inzage")) return [];
  const unknown = rows.filter((d) => d.staat === "termijn onbekend").length;
  return [unknown ? `No draft is known to be open for inzage on ${datum}; for ${unknown} the term is unknown.` : `No draft is open for inzage on ${datum}.`];
}

/** Open drafts first, then those that can not be judged; of the closed ones the latest. `wro`: the note on old-style drafts. */
function draftFields(drafts: Listed<Draft>, place: Place, datum: string, wro: readonly string[]) {
  const open = ORDER.flatMap((staat) => drafts.rows.filter((d) => d.staat === staat));
  const closed = drafts.rows.filter((d) => d.staat === "gesloten").sort((a, b) => (b.einde ?? "").localeCompare(a.einde ?? ""));
  const shown = [...open, ...closed.slice(0, CLOSED_SHOWN)];
  const notes = [
    place.soort === "gemeente" ? NOTES.searchedGemeente : NOTES.searched,
    ...openNotes(drafts, datum),
    ...(shown.some((d) => !d.publicatie) ? [NOTES.noPublication] : []),
    ...(drafts.compleet ? [] : [NOTES.moreDrafts]),
    ...wro,
  ];
  const fields = { ...rowsIf("ontwerp", shown.map(draftRow)), ...(closed.length ? { ontwerp_gesloten: closed.length } : {}) };
  return { fields, notes };
}

/** Old-style drafts are pointed at only when they are in the answer. */
function wroNotes(place: Place, plans: Parts["plans"]): string[] {
  if (place.soort === "gemeente") return [NOTES.wroGemeente];
  return plans?.ok && planGroups(plans.value.rows).ontwikkeling.length ? [NOTES.wro] : [];
}

interface Parts {
  documents?: Part<DocList>;
  plans?: Part<Listed<Plan>>;
  drafts?: Part<Listed<Draft>>;
  later?: Part<Listed<Coming>>;
}

function search(place: Place) {
  return place.soort === "gemeente" && place.gemeente ? documentsOf(place.gemeente.code) : documentsAt(geometryAt(place));
}

/** `zelfde`: the day it applies is the `tot` of today's version. */
type Coming = Doc & { nieuweVersie?: boolean; zelfde?: boolean };

/** The day a version starts to count; `sinds` can be earlier. */
const appliesFrom = ({ inwerking, sinds }: Doc) => inwerking ?? sinds;

/**
 * The documents of later that are not in force today: those of today's list in another version, and those it does not
 * hold. Without that list none of them can be told apart.
 */
function notToday(later: Part<Listed<Doc>> | undefined, documents: Part<DocList> | undefined, datum: string): Part<Listed<Coming>> | undefined {
  if (!later || !documents) return undefined;
  if (!documents.ok) return { ...documents, name: LATER };
  if (!later.ok) return later;
  const now = new Map(documents.value.docs.map((d) => [d.id, d]));
  // a row that applies before today is in force already: today's list was cut, or the reply is of an earlier day
  const rows = later.value.rows.filter((d) => {
    const current = now.get(d.id);
    return !((appliesFrom(d) ?? "9999") <= datum) && (!current || versionOf(current) !== versionOf(d));
  });
  return { ok: true, value: { ...later.value, rows: rows.map((d) => compared(d, now.get(d.id))) } };
}

function compared(d: Doc, current: Doc | undefined): Coming {
  return current ? { ...d, nieuweVersie: true, zelfde: current.tot !== undefined && current.tot === appliesFrom(d) } : d;
}

const parts = Effect.fn("dso.documentParts")(function* (place: Place, soort: Soort, datum: string) {
  const address = place.soort !== "gemeente";
  const upcoming = soort === "ontwerp" || soort === "alles";
  // the list of today tells the pons of the old plans, and which documents of later are new
  const asked = {
    documents: part(PRESENTEREN_KEY, soort === "ontwerp" ? LATER : NAMES[soort], documentList(search(place), datum)),
    plans: address ? part(PLANNEN_KEY, PLAN_NAMES[soort], planList(geometryAt(place))) : Effect.succeed(undefined),
    drafts: upcoming ? part(PRESENTEREN_KEY, NAMES.ontwerp, draftList(search(place), datum)) : Effect.succeed(undefined),
    later: upcoming ? part(PRESENTEREN_KEY, LATER, laterList(search(place), datum)) : Effect.succeed(undefined),
  };
  const got = yield* Effect.all(asked, { concurrency: 4 });
  return { ...got, later: notToday(got.later, got.documents, datum) };
});

/** A new version can not be read here by its id, so its row gives the publication. */
function comingRow(d: Coming) {
  const { sinds: _sinds, tot: _tot, ...row } = docRow(d) as ReturnType<typeof docRow> & { sinds?: string; tot?: string };
  const from = appliesFrom(d);
  return { ...row, ...(from ? { vanaf: from } : {}), ...(d.nieuweVersie ? { nieuwe_versie: true, ...(d.link ? { link: d.link } : {}) } : {}) };
}

/** What a row with nieuwe_versie does not tell by itself. */
function newVersionNotes(rows: readonly Coming[]): string[] {
  const versions = rows.filter((d) => d.nieuweVersie);
  if (!versions.length) return [];
  const where = versions.every((d) => d.link) ? NOTES.newVersion : NOTES.newUnlinked;
  return [where, ...(versions.some((d) => d.zelfde) ? [NOTES.sameChange] : [])];
}

function laterFields({ later }: Parts, datum: string): { fields: Record<string, unknown>; notes: string[] } {
  if (!later?.ok) return { fields: {}, notes: [] };
  const { rows, compleet } = later.value;
  // one day is looked at, not the whole period up to it
  const looked = `Looked at one day, ${twoYearsOn(datum)}, for nog_niet_in_werking: what applies only before that day is not seen.`;
  return { fields: rowsIf("nog_niet_in_werking", rows.map(comingRow)), notes: [looked, ...newVersionNotes(rows), ...(compleet ? [] : [NOTES.moreLater])] };
}

/** What the answer says about the documents that are not in force yet, beside their rows. */
function comingNotes(soort: Soort, { documents }: Parts): string[] {
  if (!documents?.ok) return [];
  if (soort === "regels" || soort === "beleid") return [NOTES.notLooked];
  return documents.value.compleet ? [] : [NOTES.cutToday];
}

function placeNotes(place: Place, soort: Soort): string[] {
  const gemeente = place.soort === "gemeente" && soort !== "ontwerp" ? [NOTES.gemeente, NOTES.gemeentePlans] : [];
  return [...approximate(place), ...gemeente, ...(place.vlak ? [NOTES.parcel] : []), ...place.notities];
}

/** The answer names the gap of the documents itself: the pons note does not repeat why. */
function told(documents: Part<DocList>): Part<DocList> {
  return documents.ok ? documents : { ...documents, why: "" };
}

/** The pons only matters for the plans that are listed as applying. */
const planFields = Effect.fn("dso.planFields")(function* (soort: Soort, place: Place, got: Parts, now: number) {
  if (!got.plans?.ok) return { fields: {}, hidden: [], notes: [] };
  const groups: PlanGroups = planGroups(got.plans.value.rows);
  const listed = LISTED[soort];
  const old: OldPlans | undefined =
    listed.includes("oude_plannen") && got.documents ? yield* splitByPons(place, { rows: groups.oud, compleet: got.plans.value.compleet }, told(got.documents), now) : undefined;
  const all = { oude_plannen: groups.oud, plannen_in_ontwikkeling: groups.ontwikkeling, oud_beleid: groups.beleid };
  const hidden = (Object.keys(all) as Group[]).filter((g) => !listed.includes(g) && all[g].length).map((g) => `${g} ${all[g].length}`);
  const fields = {
    ...rowsIf("oude_plannen", (old?.gelden ?? []).map(planRow)),
    ...rowsIf("vervangen_plannen", (old?.vervangen ?? []).map(planRow)),
    ...(listed.includes("plannen_in_ontwikkeling") ? rowsIf("plannen_in_ontwikkeling", groups.ontwikkeling.map(planRow)) : {}),
    ...(listed.includes("oud_beleid") ? rowsIf("oud_beleid", groups.beleid.map(policyRow)) : {}),
  };
  return { fields, hidden, notes: old?.notes ?? [] };
});

function incomplete({ documents, plans }: Parts): string[] {
  return [...(documents?.ok && !documents.value.compleet ? [NOTES.moreDocuments] : []), ...(plans?.ok && !plans.value.compleet ? [NOTES.morePlans] : [])];
}

/** Whether a part answered with its whole list, and that list is empty. */
function none(part: Part<Listed<unknown>> | undefined): boolean {
  return part?.ok === true && part.value.compleet && part.value.rows.length === 0;
}

/** Whether no part that answered holds anything; a part that failed has its own note. */
function foundNothing({ documents, plans, drafts, later }: Parts): boolean {
  if (!documents) return false;
  const empty = (p: Part<Listed<unknown>> | undefined) => !p || !p.ok || p.value.rows.length === 0;
  return (!documents.ok || documents.value.docs.length === 0) && [plans, drafts, later].every(empty);
}

function emptyDocuments(soort: Soort, documents: Parts["documents"]): string[] {
  if (!documents?.ok || !documents.value.compleet) return [];
  const { docs } = documents.value;
  const rules = soort === "regels" || soort === "alles";
  const policy = soort === "beleid" || soort === "alles";
  const searched: Array<[string, boolean, (d: Doc) => boolean]> = [
    ["omgevingsplan", rules, (d) => d.soort === "Omgevingsplan"],
    ["regels", rules, (d) => RULES.test(d.soort)],
    ["beleid", policy, (d) => POLICY.test(d.soort)],
  ];
  return searched.filter(([, asked, is]) => asked && !docs.some(is)).map(([name]) => name);
}

function emptyPlans(soort: Soort, plans: Parts["plans"]): string[] {
  if (!plans?.ok || !plans.value.compleet) return [];
  const { oud, ontwikkeling, beleid } = planGroups(plans.value.rows);
  const found: Record<Group, readonly Plan[]> = { oude_plannen: oud, plannen_in_ontwikkeling: ontwikkeling, oud_beleid: beleid };
  return LISTED[soort].filter((g) => found[g].length === 0);
}

/** One note that names every group that was searched and holds nothing. */
function emptyNotes(soort: Soort, got: Parts, listed: Parts["documents"]): string[] {
  if (foundNothing({ ...got, documents: listed })) return [NOTES.nothing];
  const today = got.documents?.ok === true && got.documents.value.compleet;
  const names = [...emptyDocuments(soort, listed), ...emptyPlans(soort, got.plans), ...(none(got.drafts) ? ["ontwerp"] : []), ...(today && none(got.later) ? ["nog_niet_in_werking"] : [])];
  return names.length ? [`Searched and nothing found: ${names.join(", ")}.`] : [];
}

/** With neither key nothing can be asked: say which keys, rather than the first part's gap. */
const needKeys = Effect.fn("dso.needKeys")(function* (place: Place) {
  const config = yield* AppConfig;
  // the old plans are listed per address, so for a gemeente only the key of the documents helps
  const keys = place.soort === "gemeente" ? [PRESENTEREN_KEY] : [PRESENTEREN_KEY, PLANNEN_KEY];
  if (!keys.some((k) => keyUsable(config, k.name))) return yield* Effect.fail(keyNeeded(config, keys, "This question", "one"));
});

export const dsoDocuments = Effect.fn("dso.documents")(function* (input: { locatie: string; soort: Soort }): DsoFn<object> {
  const { soort } = input;
  const place = yield* resolvePlace(input.locatie);
  yield* needKeys(place);
  const now = yield* Clock.currentTimeMillis;
  const datum = dayAt(now);
  const got = yield* parts(place, soort, datum);
  // the list of today is only shown for some soorten; the list of later never decides whether the tool failed
  const listed = soort === "ontwerp" ? undefined : got.documents;
  yield* unlessAllFailed([listed, got.plans, got.drafts]);
  const documents = listed?.ok ? documentFields(soort, listed.value) : undefined;
  const plans = yield* planFields(soort, place, got, now);
  const drafts = got.drafts?.ok ? draftFields(got.drafts.value, place, datum, wroNotes(place, got.plans)) : undefined;
  const later = laterFields(got, datum);
  const hidden = [...(documents?.hidden ?? []), ...plans.hidden];
  return {
    ...header(place, datum),
    ...documents?.fields,
    ...plans.fields,
    ...(hidden.length ? { niet_getoond: hidden.join(", ") } : {}),
    ...later.fields,
    ...drafts?.fields,
    let_op: sentences([
      ...gapsOf([listed, got.plans, got.drafts, got.later]),
      ...emptyNotes(soort, got, listed),
      ...plans.notes,
      ...incomplete({ documents: listed, plans: got.plans }),
      ...later.notes,
      ...comingNotes(soort, got),
      ...(drafts?.notes ?? []),
      ...placeNotes(place, soort),
      NO_ADVICE,
    ]),
  };
});
