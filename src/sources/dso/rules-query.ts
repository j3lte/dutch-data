/** dso_rules: the articles of one document that apply at a point. */
import { Clock, Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import { dayAt } from "../../lib/dates.ts";
import { uniformRows } from "../../lib/output.ts";
import { approximate, header, LOCATION_HINT, NO_ADVICE, sentences } from "./answer.ts";
import { documentsAt, geometryOf, NO_ARTICLES } from "./client.ts";
import { annotationsAt, docFields, documentList, structureOf, validUntil, type Doc, type DocList, type DsoFn } from "./data.ts";
import { OFF_PARCEL, resolvePlace, SWAPPED_NOTE, type Place } from "./place.ts";
import { selectRules, type ActivityRuleRow, type RuleRow, type Selection } from "./rules.ts";

export interface RulesInput {
  locatie: string;
  document: string;
  zoek?: string;
  max: number;
}

const KINDS: Record<string, string> = {
  omgevingsplan: "Omgevingsplan",
  omgevingsverordening: "Omgevingsverordening",
  waterschapsverordening: "Waterschapsverordening",
};
const PROTECTING = /^Voorbeschermingsregels/;

const NOTES = {
  point: "Checked at this one point: a few metres further other rules can apply.",
  address: "Checked at the address point only: elsewhere on the parcel other rules can apply.",
  activity: "By its own location a rule in alleen_activiteit does not apply at this point; it is listed because a location of one of its activities does.",
  cut: "Not every article is shown (niet_getoond): raise max, or narrow with zoek.",
  noTie: "The API ties no article of this document to this point. That is not proof that nothing applies: read the document with dso_text.",
  noHit: "No rule at this point matched zoek. That does not mean no rule covers it: try another word, or leave zoek out.",
  oldPlans: "Old plans (bestemmingsplannen) can apply here as well, and are not in this answer: see dso_documents and dso_zoning.",
  pons: "This point is in a pons: the omgevingsplan has replaced old plans here, but some, such as TAM plans, still count: see dso_documents and dso_zoning.",
  ponsUnknown: "It could not be told whether this point is in a pons: old plans (bestemmingsplannen) can apply here as well, see dso_documents and dso_zoning.",
} as const;

const NOT_YET = "A document in nog_niet_in_werking is not in force yet: dso_rules does not answer for it, read it with dso_text.";

function listed(docs: readonly Doc[]): string {
  return docs.map((d) => `${d.id} (${d.soort})`).join(", ") || "none";
}

function choose(list: DocList, document: string) {
  const kind = KINDS[document.toLowerCase()];
  const doc = list.docs.find((d) => (kind ? d.soort === kind : d.id === document));
  if (doc) return Effect.succeed(doc);
  const rest = list.compleet ? "" : " (not every document was read)";
  const there = list.docs.length ? `At this point there is: ${listed(list.docs)}${rest}.` : "Nothing at all was found at this point: check the place (at sea or outside the Netherlands there is often nothing).";
  const hint = kind ? there : `${there} ${NOT_YET}`;
  return Effect.fail(inputError(`No ${kind ? document.toLowerCase() : `document ${document}`} was found at this point. That does not mean no rules apply.`, hint));
}

const pointPlace = Effect.fn("dso.pointPlace")(function* (locatie: string) {
  const place = yield* resolvePlace(locatie);
  if (place.soort === "gemeente") return yield* Effect.fail(inputError("dso_rules needs a place, not a gemeente.", LOCATION_HINT));
  return place;
});

/** The document and what it says at the address point. */
const read = Effect.fn("dso.readRules")(function* (place: Place, document: string, today: string): DsoFn<{ list: DocList; doc: Doc; selection: (o: { zoek?: string; max: number }) => Selection; annotations: Effect.Success<ReturnType<typeof annotationsAt>> }> {
  const point = geometryOf([place.punt]);
  const list = yield* documentList(documentsAt(point), today);
  const doc = yield* choose(list, document);
  const noArticles = inputError(`${doc.id} (${doc.soort}) has no articles.`, "Read its text with dso_text.");
  const annotations = yield* annotationsAt(doc, point, today).pipe(Effect.catch((e) => Effect.fail(e.message.includes(NO_ARTICLES) ? noArticles : e)));
  const structure = yield* structureOf(doc, today);
  return { list, doc, annotations, selection: (options) => selectRules(annotations, structure, options) };
});

function ruleRow(r: RuleRow) {
  return {
    artikel: r.artikel,
    titel: r.titel,
    geldt_op: r.geldtOp.join("; "),
    tekens: r.tekens,
    ...(r.leden ? { leden: r.leden.join(", ") } : {}),
    ...(r.ledenHeleGebied ? { leden_hele_gebied: r.ledenHeleGebied.join(", ") } : {}),
    ...(r.ledenNietHier ? { leden_niet_hier: r.ledenNietHier.join(", ") } : {}),
    ...(r.ledenAlleenActiviteit ? { leden_alleen_activiteit: r.ledenAlleenActiviteit.join(", ") } : {}),
    ...(r.ledenZonderPlaats ? { leden_zonder_plaats: r.ledenZonderPlaats.join(", ") } : {}),
    ...(r.kwalificaties ? { kwalificaties: r.kwalificaties.join("; ") } : {}),
    ...(r.gereserveerd ? { gereserveerd: true } : {}),
    ...(r.vervallen ? { vervallen: true } : {}),
  };
}

function activityRow(r: ActivityRuleRow) {
  return { ...ruleRow(r), eigen_locaties: r.eigenLocaties.join("; "), activiteit_op: r.activiteitOp.join("; ") };
}

function rows<T extends object>(key: string, list: readonly T[] | undefined): Record<string, unknown> {
  return list?.length ? { [key]: uniformRows(list) } : {};
}

/** The counts that are not zero, under the names of the lists. */
function leftOut({ hierSpecifiek, heleGebied, alleenActiviteit }: Selection["nietGetoond"]) {
  const counts = Object.entries({ hier_specifiek: hierSpecifiek, hele_gebied_treffers: heleGebied, alleen_activiteit: alleenActiviteit }).filter(([, n]) => n > 0);
  return counts.length ? { niet_getoond: Object.fromEntries(counts) } : {};
}

function selectionFields(s: Selection) {
  return {
    ...(s.gezochtOp ? { gezocht_op: s.gezochtOp } : {}),
    ...rows("hier_specifiek", s.hierSpecifiek.map(ruleRow)),
    ...rows("hele_gebied", s.heleGebied),
    ...rows("hele_gebied_treffers", s.heleGebiedTreffers?.map(ruleRow)),
    ...rows("alleen_activiteit", s.alleenActiviteit.map(activityRow)),
    ...rows(
      "normen",
      s.normen.map((n) => ({ naam: n.naam, waarde: n.waarde, ...(n.eenheid ? { eenheid: n.eenheid } : {}), locaties: n.locaties.join("; "), artikelen: n.artikelen.join(", ") })),
    ),
    ...leftOut(s.nietGetoond),
    ...(s.zonderTekst ? { zonder_tekst: s.zonderTekst } : {}),
    ...(s.zonderPlaats ? { zonder_plaats: s.zonderPlaats } : {}),
  };
}

function findings(s: Selection, searched: boolean): string[] {
  const shown = [s.hierSpecifiek, s.alleenActiviteit, s.heleGebiedTreffers ?? []].some((l) => l.length);
  const tied = shown || s.heleGebied.length > 0;
  return [
    ...(!tied && !searched ? [NOTES.noTie] : []),
    ...(!shown && searched ? [NOTES.noHit] : []),
    ...(s.alleenActiviteit.length ? [NOTES.activity] : []),
    ...(Object.values(s.nietGetoond).some((n) => n > 0) ? [NOTES.cut] : []),
    ...(s.zonderTekst ? [`${s.zonderTekst} rules at this point have no text in the document (zonder_tekst) and are not shown.`] : []),
    ...(s.zonderPlaats ? [`${s.zonderPlaats} articles are not tied to any location (zonder_plaats) and are not shown.`] : []),
  ];
}

/** A kind can have more than one document at a point, of which one was read. */
function sameKind(list: DocList, doc: Doc, asked: string): string[] {
  if (!KINDS[asked.toLowerCase()]) return [];
  const others = list.docs.filter((d) => d.soort === doc.soort && d.id !== doc.id);
  if (!others.length) return [];
  return [`There is more than one ${doc.soort} at this point; also here: ${others.map((d) => `${d.id} (${d.titel})`).join(", ")}. Give document an id to read another.`];
}

/** What the old plans are to this document. */
function oldPlanNote(doc: Doc, inPons: string): string {
  if (doc.soort !== "Omgevingsplan" || inPons === "nee") return NOTES.oldPlans;
  return inPons === "ja" ? NOTES.pons : NOTES.ponsUnknown;
}

/** Voorbeschermingsregels change the answer, so they are named even when another document was asked. */
function protecting(list: DocList, doc: Doc): string[] {
  const others = list.docs.filter((d) => PROTECTING.test(d.soort) && d.id !== doc.id);
  return others.length ? [`Voorbeschermingsregels apply here too and can override this document: ${others.map((d) => d.id).join(", ")}.`] : [];
}

/** Of the notes of the place, those that bear on its one point. */
function pointNotes(place: Place): string[] {
  const own = place.notities.filter((n) => n === OFF_PARCEL || n === SWAPPED_NOTE);
  return [...approximate(place), place.soort === "punt" ? NOTES.point : NOTES.address, ...own];
}

export const dsoRules = Effect.fn("dso.rules")(function* (input: RulesInput): DsoFn<object> {
  const { locatie, document, zoek, max } = input;
  if (document.startsWith("NL.IMRO."))
    return yield* Effect.fail(inputError(`${document} is an old plan: it has no articles that are tied to a point.`, "Use dso_zoning for what it allows at a place, or dso_text for its rules."));
  const place = yield* pointPlace(locatie);
  const datum = dayAt(yield* Clock.currentTimeMillis);
  const { list, doc, annotations, selection } = yield* read(place, document, datum);
  const selected = selection({ max, ...(zoek ? { zoek } : {}) });
  const isPlan = doc.soort === "Omgevingsplan";
  return {
    ...header(place, datum),
    document: docFields(doc),
    ...(isPlan ? { pons: annotations.inPons } : {}),
    ...selectionFields(selected),
    ...rows("aanwijzingen", annotations.aanwijzingen),
    let_op: sentences([
      ...findings(selected, selected.gezochtOp !== undefined),
      ...validUntil(doc),
      ...sameKind(list, doc, document),
      ...protecting(list, doc),
      oldPlanNote(doc, annotations.inPons),
      ...pointNotes(place),
      NO_ADVICE,
    ]),
  };
});
