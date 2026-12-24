/** dso_zoning: bestemming, bouwvlak and maten of the old plans in force at a place. */
import { Clock, Effect, Result } from "effect";
import { inputError, UpstreamError } from "../../core/errors.ts";
import { dayAt } from "../../lib/dates.ts";
import { uniformRows } from "../../lib/output.ts";
import { approximate, header, LOCATION_HINT, NO_ADVICE, part, sentences, why } from "./answer.ts";
import { documentsAt, geometryOf, type DsoError } from "./client.ts";
import { documentList, planById, planList, planObjects, type DsoFn, type Listed } from "./data.ts";
import { PRESENTEREN_KEY } from "./keys.ts";
import { planRow, ponsNotesForOne, splitByPons, type OldPlans } from "./old-plans.ts";
import { resolvePlace, type Place } from "./place.ts";
import { planGroups, type Plan, type PlanGroups } from "./plans.ts";
import { mergeObjects, type Maat, type Zoning } from "./zoning.ts";

const MAX_PLANS = 15;
const PARAPLU = /paraplu/i;

const NOTES = {
  none: "No old plan was found here. That does not mean that anything may be built: the omgevingsplan and verordeningen apply (dso_rules, dso_documents).",
  noneInForce: "No old plan in force was found here. That does not mean that anything may be built: the omgevingsplan and verordeningen apply (dso_rules, dso_documents).",
  morePlans: "More old plans than were read: the list is not complete.",
  moreDocuments: "Not every document was read, so a pons can be missed.",
  pdf: "This plan is only a PDF: it says nothing here about bestemming or height.",
  readPdf: "This plan is only a PDF: it says nothing here about bestemming or height. Read it at link.",
  noLink: "This plan gives no usable link.",
  heights: "The plans give different heights here: report the value per plan.",
  noObjects: "The plan returned no objects here: that is not the same as no bestemming.",
  noBestemming: "This plan has no bestemming at this place.",
} as const;

const unplaced = (reason: string) => `Where on the parcel these lie was not checked. ${reason}`;

function noHeight(zoning: Zoning, place: Place): string {
  const here = zoning.bestemmingen.filter((b) => b.op !== "deel van perceel");
  const artikelen = [...new Set((here.length ? here : zoning.bestemmingen).flatMap((b) => b.artikel ?? []))];
  const point = place.vlak ? "the address point" : "this point";
  const where = artikelen.length ? ` (artikel ${artikelen.join(", ")})` : "";
  return `No bouwhoogte in this plan at ${point} does not mean there is no limit: the rules can set one${where}, see dso_text.`;
}

function remarks(plan: Plan, zoning: Zoning, place: Place): string[] {
  const unlinked = plan.link ? [] : [NOTES.noLink];
  if (zoning.geenObjecten) {
    const pdf = plan.link ? NOTES.readPdf : NOTES.pdf;
    return [plan.alleenPdf ? pdf : NOTES.noObjects, ...unlinked];
  }
  return [...(zoning.geenBestemming ? [NOTES.noBestemming] : []), ...(zoning.geenBouwhoogteOpPunt ? [noHeight(zoning, place)] : []), ...unlinked];
}

/** One row per value; `vlak` tells the values of one maatvoering from those of the next. */
function measures(maten: readonly Maat[]) {
  return maten.flatMap(({ waarden, op }, i) => waarden.map((w) => ({ ...(maten.length > 1 ? { vlak: i + 1 } : {}), ...w, ...(op ? { op } : {}) })));
}

/** The objects of one plan. The two `contains` searches of a parcel count together or not at all. */
const zoningOf = Effect.fn("dso.zoningOf")(function* (plan: Plan, place: Place, now: number): DsoFn<{ zoning: Zoning; notes: string[] }> {
  const geometry = geometryOf(place.vlak ?? [place.punt]);
  // a PDF has no objects: not asked
  if (plan.alleenPdf) return { zoning: mergeObjects({ any: undefined }), notes: [] };
  const any = yield* planObjects(plan.id, "intersects", geometry);
  const zoning = mergeObjects({ any });
  if (!place.vlak || zoning.geenObjecten) return { zoning, notes: [] };
  const both = yield* Effect.result(Effect.all([planObjects(plan.id, "contains", geometry), planObjects(plan.id, "contains", geometryOf([place.punt]))], { concurrency: 2 }));
  if (Result.isFailure(both)) return { zoning, notes: [unplaced(why(both.failure, now))] };
  const [all, atPoint] = both.success;
  return { zoning: mergeObjects({ any, perceel: { all, atPoint } }), notes: [] };
});

/** One plan as the answer shows it, and the zoning behind it. */
interface ReadPlan {
  row: object;
  zoning: Zoning;
}

/** Without objects nothing is known about the zoning: they are left out, never "none". */
function shownZoning({ geenObjecten, bestemmingen, bouwvlak, maten, aanduidingen, besluitvlakken }: Zoning): object {
  if (geenObjecten) return {};
  return {
    bestemming: uniformRows(bestemmingen),
    bouwvlak: bouwvlak ? (bouwvlak.op ?? true) : false,
    maten: uniformRows(measures(maten)),
    aanduidingen: uniformRows(aanduidingen),
    besluitvlakken: uniformRows(besluitvlakken),
  };
}

const readPlan = Effect.fn("dso.readPlan")(function* (plan: Plan, place: Place, now: number): DsoFn<ReadPlan> {
  const { zoning, notes } = yield* zoningOf(plan, place, now);
  const row = {
    ...planRow(plan),
    ...(plan.link ? { link: plan.link } : {}),
    ...shownZoning(zoning),
    opmerking: sentences([...remarks(plan, zoning, place), ...notes]),
  };
  return { row, zoning };
});

const HEIGHT = /hoogte/i;

/** Per kind of height that a plan gives, its values. */
function heightsOf({ maten }: Zoning): Map<string, string> {
  const values = new Map<string, Set<string>>();
  for (const { naam, waarde } of maten.flatMap((m) => m.waarden)) {
    if (HEIGHT.test(naam)) values.set(naam, (values.get(naam) ?? new Set()).add(waarde));
  }
  return new Map([...values].map(([naam, set]) => [naam, [...set].sort().join(", ")]));
}

function differentHeights(read: readonly ReadPlan[]): string[] {
  const seen = new Map<string, string>();
  for (const { zoning } of read) {
    for (const [naam, values] of heightsOf(zoning)) {
      if (seen.has(naam) && seen.get(naam) !== values) return [NOTES.heights];
      seen.set(naam, values);
    }
  }
  return [];
}

interface Chosen {
  plans: Plan[];
  notes: string[];
}

const notInForce = (id: string) => `${id} is not in force: it is a plan in development, and what it says does not apply yet.`;

/** A plan asked for by its id that is not among the plans at this place. */
const elsewhere = Effect.fn("dso.planElsewhere")(function* (id: string): DsoFn<Chosen> {
  const unknown = inputError(`No plan ${id} exists.`, "Take a plan id from dso_documents, or leave plan out.");
  const other = yield* planById(id).pipe(Effect.catch((e) => Effect.fail(e instanceof UpstreamError && e.status === 404 ? unknown : e)));
  const development = other.regelStatus === "in ontwikkeling" ? [notInForce(id)] : [];
  return { plans: [other], notes: [`${id} is not among the plans in force at this place: what it says here may not count.`, ...development] };
});

/** The plan that was asked for, also when it is replaced or not in force here: said so, not refused. */
const named = Effect.fn("dso.namedPlan")(function* (id: string, old: OldPlans, groups: PlanGroups): DsoFn<Chosen> {
  const found = (list: readonly Plan[]) => list.find((p) => p.id === id);
  const active = found(old.gelden);
  if (active) return { plans: [active], notes: [] };
  const replaced = found(old.vervangen);
  if (replaced) return { plans: [replaced], notes: [`${id} is replaced here by the omgevingsplan (pons): it no longer counts at this point.`] };
  const development = found(groups.ontwikkeling);
  if (development) return { plans: [development], notes: [notInForce(id)] };
  const policy = found(groups.beleid);
  if (policy) return { plans: [policy], notes: [`${id} is policy (${policy.regelBinding}): it binds no citizen.`, ...(policy.regelStatus === "in ontwikkeling" ? [notInForce(id)] : [])] };
  return yield* elsewhere(id);
});

/** The plans in development are named, not read: they do not apply. */
function inDevelopment({ ontwikkeling }: PlanGroups): string[] {
  if (!ontwikkeling.length) return [];
  return [`Plans in development at this place, not in force: ${ontwikkeling.map((p) => `${p.id} (${p.naam})`).join(", ")}. Ask for one with plan to read it.`];
}

/** What to say when no plan in force was found, or nothing. */
function noPlans(chosen: Chosen, old: OldPlans, groups: PlanGroups): string[] {
  if (chosen.plans.length || old.vervangen.length) return [];
  return [groups.ontwikkeling.length ? NOTES.noneInForce : NOTES.none];
}

/** Paraplu plans add to others, so they are the first to be left out. */
function capped({ gelden }: OldPlans): Chosen {
  const ordered = [...gelden.filter((p) => !PARAPLU.test(p.soort)), ...gelden.filter((p) => PARAPLU.test(p.soort))];
  const left = ordered.slice(MAX_PLANS);
  const note = left.length ? [`Only ${MAX_PLANS} of ${ordered.length} plans were read. Not read: ${left.map((p) => p.id).join(", ")}. Ask for one with plan.`] : [];
  return { plans: ordered.slice(0, MAX_PLANS), notes: note };
}

/** Every plan read, the failed ones named; fails when none could be read. */
const readAll = Effect.fn("dso.readPlans")(function* (plans: readonly Plan[], place: Place, now: number): DsoFn<{ rows: object[]; notes: string[] }> {
  const results = yield* Effect.forEach(plans, (plan) => Effect.result(readPlan(plan, place, now)), { concurrency: 3 });
  const read: ReadPlan[] = [];
  const notes: string[] = [];
  const errors: DsoError[] = [];
  results.forEach((result, i) => {
    if (Result.isSuccess(result)) return read.push(result.success);
    errors.push(result.failure);
    return notes.push(`Not checked: plan ${plans[i]?.id} (${plans[i]?.naam}). ${why(result.failure, now)}`);
  });
  // a PDF plan is answered without a request: alone it does not make up for the plans that failed
  const asked = results.some((r, i) => Result.isSuccess(r) && !plans[i]?.alleenPdf);
  if (errors[0] && !asked) return yield* Effect.fail(errors[0]);
  return { rows: read.map((r) => r.row), notes: [...notes, ...differentHeights(read)] };
});

function completeness(plans: Listed<Plan>, documentsComplete: boolean): string[] {
  return [...(plans.compleet ? [] : [NOTES.morePlans]), ...(documentsComplete ? [] : [NOTES.moreDocuments])];
}

/**
 * The pons notes are about old plans that apply here. A plan that was asked for and is not one of them (in development,
 * policy, replaced or elsewhere) has its own note, which they would contradict.
 */
function besides(asked: string | undefined, old: OldPlans): string[] {
  if (asked === undefined) return old.notes;
  const plan = old.gelden.find((p) => p.id === asked);
  return plan ? ponsNotesForOne(old, plan) : [];
}

export const dsoZoning = Effect.fn("dso.zoning")(function* (input: { locatie: string; plan?: string }): DsoFn<object> {
  const place = yield* resolvePlace(input.locatie);
  if (place.soort === "gemeente") return yield* Effect.fail(inputError("dso_zoning needs a place, not a gemeente.", LOCATION_HINT));
  const now = yield* Clock.currentTimeMillis;
  const geometry = geometryOf(place.vlak ?? [place.punt]);
  const [plans, documents] = yield* Effect.all(
    [planList(geometry), part(PRESENTEREN_KEY, "the omgevingsplan", documentList(documentsAt(geometry), dayAt(now)))],
    { concurrency: 2 },
  );
  const groups = planGroups(plans.rows);
  const old = yield* splitByPons(place, { rows: groups.oud, compleet: plans.compleet }, documents, now);
  const chosen = input.plan ? yield* named(input.plan, old, groups) : capped(old);
  const read = yield* readAll(chosen.plans, place, now);
  const pons = besides(input.plan || undefined, old);
  return {
    ...header(place, dayAt(now)),
    ...(read.rows.length ? { plannen: read.rows } : {}),
    ...(!input.plan && old.vervangen.length ? { vervangen_plannen: uniformRows(old.vervangen.map(planRow)) } : {}),
    let_op: sentences([
      ...read.notes,
      ...chosen.notes,
      ...noPlans(chosen, old, groups),
      ...(input.plan ? [] : inDevelopment(groups)),
      ...pons,
      ...completeness(plans, !documents.ok || documents.value.compleet),
      ...approximate(place),
      ...place.notities,
      NO_ADVICE,
    ]),
  };
});
