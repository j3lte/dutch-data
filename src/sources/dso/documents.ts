/** dso_documents: the documents of the Omgevingswet, the old plans and the drafts that cover a place. */
import { Clock, Effect } from "effect";
import { AppConfig } from "../../core/config.ts";
import { keyNeeded, keyUsable } from "../../core/keys.ts";
import { dayAt } from "../../lib/dates.ts";
import { uniformRows } from "../../lib/output.ts";
import { approximate, gapsOf, geometryAt, header, NO_ADVICE, part, unlessAllFailed, type Part } from "./answer.ts";
import { documentsAt, documentsOf } from "./client.ts";
import { documentList, draftList, planList, type Doc, type DocList, type DsoFn, type Listed } from "./data.ts";
import type { Draft } from "./drafts.ts";
import { PLANNEN_KEY, PRESENTEREN_KEY } from "./keys.ts";
import { planRow, splitByPons, type OldPlans } from "./old-plans.ts";
import { resolvePlace, type Place } from "./place.ts";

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
const OLD_PLANS = "old plans (bestemmingsplannen) at this place, which may apply";

const NOTES = {
  nothing: "Nothing was found here. That does not mean that no rules apply: check the place (at sea or outside the Netherlands there is often nothing).",
  gemeente: "For a gemeente name only the documents of the gemeente itself are listed, not those of the provincie, waterschap or Rijk.",
  gemeentePlans: "Old plans are listed per address only: give an address or a coordinate.",
  moreDocuments: "More documents than were read: the list is not complete.",
  morePlans: "More old plans than were read: the list is not complete.",
  moreDrafts: "More drafts than were read: the list is not complete.",
  searched: "Searched: drafts of every kind (omgevingsplan, verordeningen, visies, programma's, projectbesluiten).",
  searchedGemeente: "Searched: drafts of every kind that the gemeente itself published, not those of the provincie, waterschap or Rijk.",
  wro: "Old-style (Wro) draft plans are not searched.",
} as const;

function docRow({ id, soort, titel, van, versie, sinds }: Doc) {
  return { id, soort, titel, van, ...(versie === undefined ? {} : { versie }), ...(sinds ? { sinds } : {}) };
}

function counted(docs: readonly Doc[]): string {
  const counts = new Map<string, number>();
  for (const d of docs) counts.set(d.soort, (counts.get(d.soort) ?? 0) + 1);
  return [...counts].map(([soort, n]) => `${soort} ${n}`).join(", ");
}

function rowsIf<T extends object>(key: string, rows: readonly T[]): Record<string, unknown> {
  return rows.length ? { [key]: uniformRows(rows) } : {};
}

function documentFields(soort: Soort, list: DocList): Record<string, unknown> {
  const rules = list.docs.filter((d) => RULES.test(d.soort));
  const policy = list.docs.filter((d) => POLICY.test(d.soort));
  const other = list.docs.filter((d) => !RULES.test(d.soort) && !POLICY.test(d.soort));
  const shown = { regels: soort === "regels" || soort === "alles" ? rules : [], beleid: soort === "beleid" || soort === "alles" ? policy : [], overig: soort === "alles" ? other : [] };
  const hidden = soort === "alles" ? [] : list.docs.filter((d) => !shown.regels.includes(d) && !shown.beleid.includes(d));
  return {
    ...rowsIf("regels", shown.regels.map(docRow)),
    ...rowsIf("beleid", shown.beleid.map(docRow)),
    ...rowsIf("overig", shown.overig.map(docRow)),
    ...(hidden.length ? { niet_getoond: counted(hidden) } : {}),
  };
}

function draftRow({ id, technischId, soort, titel, eigenaar, besluitTitel, begin, einde, staat, publicatie }: Draft) {
  return { id, technischId, soort, titel, van: eigenaar, ...(besluitTitel ? { besluit: besluitTitel } : {}), ...(begin ? { begin } : {}), ...(einde ? { einde } : {}), staat, ...(publicatie ? { publicatie } : {}) };
}

const ORDER = ["ter inzage", "nog niet begonnen", "termijn onbekend"] as const;

/** Open drafts first, then those that can not be judged; of the closed ones the latest. */
function draftFields(drafts: Listed<Draft>, place: Place, datum: string) {
  const open = ORDER.flatMap((staat) => drafts.rows.filter((d) => d.staat === staat));
  const closed = drafts.rows.filter((d) => d.staat === "gesloten").sort((a, b) => (b.einde ?? "").localeCompare(a.einde ?? ""));
  const notes = [
    place.soort === "gemeente" ? NOTES.searchedGemeente : NOTES.searched,
    ...(open.some((d) => d.staat === "ter inzage") ? [] : [`No draft is open for inzage on ${datum}.`]),
    ...(drafts.compleet ? [] : [NOTES.moreDrafts]),
    NOTES.wro,
  ];
  const fields = { ...rowsIf("ontwerp", [...open, ...closed.slice(0, CLOSED_SHOWN)].map(draftRow)), ...(closed.length ? { ontwerp_gesloten: closed.length } : {}) };
  return { fields, notes };
}

interface Parts {
  documents?: Part<DocList>;
  plans?: Part<Listed<OldPlans["gelden"][number]>>;
  drafts?: Part<Listed<Draft>>;
}

function search(place: Place) {
  return place.soort === "gemeente" && place.gemeente ? documentsOf(place.gemeente.code) : documentsAt(geometryAt(place));
}

const parts = Effect.fn("dso.documentParts")(function* (place: Place, soort: Soort, datum: string) {
  const address = place.soort !== "gemeente";
  const rules = soort === "regels" || soort === "alles";
  // the pons of the old plans is read from the documents, so they are asked for whenever the old plans are
  const asked = {
    documents: soort === "ontwerp" ? Effect.succeed(undefined) : part(PRESENTEREN_KEY, NAMES[soort], documentList(search(place))),
    plans: rules && address ? part(PLANNEN_KEY, OLD_PLANS, planList(geometryAt(place))) : Effect.succeed(undefined),
    drafts: soort === "ontwerp" || soort === "alles" ? part(PRESENTEREN_KEY, NAMES.ontwerp, draftList(search(place), datum)) : Effect.succeed(undefined),
  };
  return yield* Effect.all(asked, { concurrency: 3 });
});

function placeNotes(place: Place, soort: Soort): string[] {
  const gemeente = place.soort === "gemeente" && soort !== "ontwerp" ? [NOTES.gemeente, ...(soort === "beleid" ? [] : [NOTES.gemeentePlans])] : [];
  return [...approximate(place), ...gemeente, ...place.notities];
}

function planFields(old: OldPlans) {
  return { ...rowsIf("oude_plannen", old.gelden.map(planRow)), ...rowsIf("vervangen_plannen", old.vervangen.map(planRow)) };
}

function incomplete({ documents, plans }: Parts): string[] {
  return [...(documents?.ok && !documents.value.compleet ? [NOTES.moreDocuments] : []), ...(plans?.ok && !plans.value.compleet ? [NOTES.morePlans] : [])];
}

/** Whether no part that answered holds anything; a part that failed has its own note. */
function foundNothing({ documents, plans }: Parts): boolean {
  if (!documents && !plans) return false;
  const empty = (p: Parts["documents"] | Parts["plans"]) => !p || !p.ok || ("docs" in p.value ? p.value.docs : p.value.rows).length === 0;
  return empty(documents) && empty(plans);
}

/** With neither key nothing can be asked: say which keys, rather than the first part's gap. */
const needKeys = Effect.fn("dso.needKeys")(function* (soort: Soort) {
  const config = yield* AppConfig;
  if (soort === "ontwerp" && !keyUsable(config, PRESENTEREN_KEY.name)) return yield* Effect.fail(keyNeeded(config, [PRESENTEREN_KEY], "Looking for drafts (soort=ontwerp)"));
});

export const dsoDocuments = Effect.fn("dso.documents")(function* (input: { locatie: string; soort: Soort }): DsoFn<object> {
  const { soort } = input;
  yield* needKeys(soort);
  const place = yield* resolvePlace(input.locatie);
  const now = yield* Clock.currentTimeMillis;
  const datum = dayAt(now);
  const got = yield* parts(place, soort, datum);
  yield* unlessAllFailed([got.documents, got.plans, got.drafts]);
  const old = got.plans?.ok && got.documents ? yield* splitByPons(place, got.plans.value, got.documents, now) : undefined;
  const drafts = got.drafts?.ok ? draftFields(got.drafts.value, place, datum) : undefined;
  return {
    ...header(place, datum),
    ...(got.documents?.ok ? documentFields(soort, got.documents.value) : {}),
    ...(old ? planFields(old) : {}),
    ...drafts?.fields,
    let_op: [
      ...gapsOf([got.documents, got.plans, got.drafts]),
      ...(foundNothing(got) ? [NOTES.nothing] : []),
      ...(old?.notes ?? []),
      ...incomplete(got),
      ...(drafts?.notes ?? []),
      ...placeNotes(place, soort),
      NO_ADVICE,
    ],
  };
});
