/** dso_documents: the documents of the Omgevingswet, the old plans and the drafts that cover a place. */
import { Clock, Effect } from "effect";
import { dayAt } from "../../lib/dates.ts";
import { uniformRows } from "../../lib/output.ts";
import { AppConfig } from "../../core/config.ts";
import { keyNeeded, keyUsable } from "../../core/keys.ts";
import { approximate, gapsOf, geometryAt, header, NO_ADVICE, part, sentences, unlessAllFailed, type Part } from "./answer.ts";
import { documentsAt, documentsOf } from "./client.ts";
import { documentList, draftList, laterList, planList, type Doc, type DocList, type DsoFn, type Listed } from "./data.ts";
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
  const hidden = soort === "alles" ? [] : list.docs.filter((d) => !shown.regels.includes(d) && !shown.beleid.includes(d));
  return {
    fields: { ...rowsIf("regels", shown.regels.map(docRow)), ...rowsIf("beleid", shown.beleid.map(docRow)), ...rowsIf("overig", shown.overig.map(docRow)) },
    hidden: hidden.length ? [counted(hidden)] : [],
  };
}

function draftRow({ id, technischId, soort, titel, eigenaar, besluitTitel, begin, einde, staat, publicatie }: Draft) {
  return { id, technischId, soort, titel, van: eigenaar, ...(besluitTitel ? { besluit: besluitTitel } : {}), ...(begin ? { begin } : {}), ...(einde ? { einde } : {}), staat, ...(publicatie ? { publicatie } : {}) };
}

const ORDER = ["ter inzage", "nog niet begonnen", "termijn onbekend"] as const;

/** Open drafts first, then those that can not be judged; of the closed ones the latest. */
function draftFields(drafts: Listed<Draft>, place: Place, datum: string) {
  const wro = place.soort === "gemeente" ? NOTES.wroGemeente : NOTES.wro;
  const open = ORDER.flatMap((staat) => drafts.rows.filter((d) => d.staat === staat));
  const closed = drafts.rows.filter((d) => d.staat === "gesloten").sort((a, b) => (b.einde ?? "").localeCompare(a.einde ?? ""));
  const notes = [
    place.soort === "gemeente" ? NOTES.searchedGemeente : NOTES.searched,
    ...(open.some((d) => d.staat === "ter inzage") ? [] : [`No draft is open for inzage on ${datum}.`]),
    ...(drafts.compleet ? [] : [NOTES.moreDrafts]),
    wro,
  ];
  const fields = { ...rowsIf("ontwerp", [...open, ...closed.slice(0, CLOSED_SHOWN)].map(draftRow)), ...(closed.length ? { ontwerp_gesloten: closed.length } : {}) };
  return { fields, notes };
}

interface Parts {
  documents?: Part<DocList>;
  plans?: Part<Listed<Plan>>;
  drafts?: Part<Listed<Draft>>;
  later?: Part<Listed<Doc>>;
}

function search(place: Place) {
  return place.soort === "gemeente" && place.gemeente ? documentsOf(place.gemeente.code) : documentsAt(geometryAt(place));
}

/** Documents that the list of today does not hold; without that list none of them can be told apart. */
function notToday(later: Part<Listed<Doc>> | undefined, documents: Part<DocList> | undefined): Part<Listed<Doc>> | undefined {
  if (!later || !documents) return undefined;
  if (!documents.ok) return { ...documents, name: LATER, why: "" };
  if (!later.ok) return later;
  const now = new Set(documents.value.docs.map((d) => d.id));
  return { ok: true, value: { ...later.value, rows: later.value.rows.filter((d) => !now.has(d.id)) } };
}

const parts = Effect.fn("dso.documentParts")(function* (place: Place, soort: Soort, datum: string) {
  const address = place.soort !== "gemeente";
  const upcoming = soort === "ontwerp" || soort === "alles";
  // the list of today tells the pons of the old plans, and which documents of later are new
  const asked = {
    documents: part(PRESENTEREN_KEY, soort === "ontwerp" ? LATER : NAMES[soort], documentList(search(place))),
    plans: address ? part(PLANNEN_KEY, PLAN_NAMES[soort], planList(geometryAt(place))) : Effect.succeed(undefined),
    drafts: upcoming ? part(PRESENTEREN_KEY, NAMES.ontwerp, draftList(search(place), datum)) : Effect.succeed(undefined),
    later: upcoming ? part(PRESENTEREN_KEY, LATER, laterList(search(place), datum)) : Effect.succeed(undefined),
  };
  const got = yield* Effect.all(asked, { concurrency: 4 });
  return { ...got, later: notToday(got.later, got.documents) };
});

function laterFields(later: Parts["later"]): { fields: Record<string, unknown>; notes: string[] } {
  if (!later?.ok) return { fields: {}, notes: [] };
  const rows = later.value.rows.map((d) => {
    const { sinds, tot: _tot, ...row } = docRow(d) as ReturnType<typeof docRow> & { sinds?: string; tot?: string };
    return { ...row, ...(sinds ? { vanaf: sinds } : {}) };
  });
  return { fields: rowsIf("nog_niet_in_werking", rows), notes: later.value.compleet ? [] : [NOTES.moreLater] };
}

function placeNotes(place: Place, soort: Soort): string[] {
  const gemeente = place.soort === "gemeente" && soort !== "ontwerp" ? [NOTES.gemeente, NOTES.gemeentePlans] : [];
  return [...approximate(place), ...gemeente, ...place.notities];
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

/** Whether no part that answered holds anything; a part that failed has its own note. */
function foundNothing({ documents, plans }: Parts): boolean {
  if (!documents) return false;
  const empty = (p: Parts["documents"] | Parts["plans"]) => !p || !p.ok || ("docs" in p.value ? p.value.docs : p.value.rows).length === 0;
  return empty(documents) && empty(plans);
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
  const drafts = got.drafts?.ok ? draftFields(got.drafts.value, place, datum) : undefined;
  const later = laterFields(got.later);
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
      ...(foundNothing({ documents: listed, plans: got.plans }) ? [NOTES.nothing] : []),
      ...plans.notes,
      ...incomplete({ documents: listed, plans: got.plans }),
      ...later.notes,
      ...(drafts?.notes ?? []),
      ...placeNotes(place, soort),
      NO_ADVICE,
    ]),
  };
});
