/**
 * The old plans at a place and the pons: the area where the omgevingsplan has replaced them. A box around each pons comes
 * with the documents; only a point inside one is asked in the annotations of the omgevingsplan, first all points of the
 * place and, when a parcel is partly in it, the address point. Anything that can not be told keeps every plan listed.
 */
import { Effect } from "effect";
import { dayAt } from "../../lib/dates.ts";
import { pointsOf, geometryAt, why, type Part } from "./answer.ts";
import { geometryOf, type DsoError } from "./client.ts";
import { annotationsAt, planList, type Doc, type DocList, type DsoFn, type Listed } from "./data.ts";
import { inPonsBox, replacedByPons, type Plan } from "./plans.ts";
import type { Place } from "./place.ts";

export type Pons = "ja" | "nee" | "elders op het perceel" | "onbekend" | "niet gecontroleerd";

export interface OldPlans {
  gelden: Plan[];
  vervangen: Plan[];
  pons: Pons;
  notes: string[];
  /** Not every replaced plan was read, so one that applies can still be replaced. */
  afgekapt?: boolean;
  /** Every document was read and none is an omgevingsplan: nothing to take precedence. */
  geenPlan?: boolean;
}

const PRECEDENCE = "A rule in the omgevingsplan can take precedence over these old plans: see dso_rules.";
const CAN_APPLY = "The old plans listed can apply here next to the omgevingsplan (no pons at this place), but a rule in it can take precedence: see dso_rules.";
const PONS_NOTE: Record<Exclude<Pons, "niet gecontroleerd">, string> = {
  ja: "This point is in a pons: the plans in vervangen_plannen no longer count here, the omgevingsplan has replaced them.",
  nee: CAN_APPLY,
  "elders op het perceel": "Part of the parcel is in a pons, the address point is not: all plans are listed, and on that part some of them no longer count.",
  onbekend: "It could not be told whether the omgevingsplan has replaced any of these old plans here (pons): all are listed.",
};
/** The same for one plan that was asked for and applies here: there is no list of plans to point at. */
const PONS_NOTE_ONE: Record<Exclude<Pons, "niet gecontroleerd">, string> = {
  ja: "This point is in a pons: the omgevingsplan has replaced some old plans here, but not this one.",
  nee: "This old plan can apply here next to the omgevingsplan (no pons at this place), but a rule in it can take precedence: see dso_rules.",
  "elders op het perceel": "Part of the parcel is in a pons, the address point is not: on that part this plan may no longer count.",
  onbekend: "It could not be told whether the omgevingsplan has replaced this old plan here (pons).",
};
const NONE_REPLACED = "This point is in a pons, which replaces none of the old plans listed here.";
const IN_PONS = "This point is in a pons.";
const UNTOLD_ONE = "This point is in a pons, but not every replaced plan was read: whether it has replaced this old plan could not be told.";
const CUT_REPLACED = "Not every replaced plan was read (pons): a plan listed as applying can be replaced.";
const PARCEL_NOTE = "On another part of the parcel a plan in vervangen_plannen can still count.";

const inPons = Effect.fn("dso.inPons")(function* (plans: readonly Doc[], points: ReadonlyArray<readonly [number, number]>, day: string): DsoFn<"ja" | "nee" | "onbekend"> {
  const answers = yield* Effect.forEach(plans, (doc) => Effect.map(annotationsAt(doc, geometryOf(points), day), (a) => a.inPons), { concurrency: 2 });
  if (answers.includes("ja")) return "ja";
  return answers.includes("onbekend") || answers.length === 0 ? "onbekend" : "nee";
});

const ponsAt = Effect.fn("dso.pons")(function* (place: Place, list: DocList, day: string): DsoFn<Exclude<Pons, "niet gecontroleerd">> {
  const points = pointsOf(place);
  if (inPonsBox(points, list.pons) === "nee") return "nee";
  const plans = list.docs.filter((d) => d.soort === "Omgevingsplan");
  const anywhere = yield* inPons(plans, points, day);
  if (anywhere !== "ja" || !place.vlak) return anywhere;
  const atPoint = yield* inPons(plans, [place.punt], day);
  return atPoint === "nee" ? "elders op het perceel" : atPoint;
});

/** Plans that are listed as applying come with the precedence of the omgevingsplan, said once. */
function withPrecedence(notes: string[], gelden: readonly Plan[]): string[] {
  return !gelden.length || notes.includes(CAN_APPLY) ? notes : [...notes, PRECEDENCE];
}

function all(rows: Plan[], pons: Pons, note: string): OldPlans {
  return { gelden: rows, vervangen: [], pons, notes: withPrecedence(rows.length && note ? [note] : [], rows) };
}

/** "No pons" rests on every document having been read, the omgevingsplan among them. */
function ponsNote(pons: Exclude<Pons, "niet gecontroleerd">, list: DocList): string {
  const told = list.compleet && list.docs.some((d) => d.soort === "Omgevingsplan");
  return pons === "nee" && !told ? "" : PONS_NOTE[pons];
}

/** In a pons: the plans it has replaced apart from those that still count. */
const replacedAt = Effect.fn("dso.replaced")(function* (place: Place, rows: Plan[]): DsoFn<OldPlans> {
  const replaced = yield* planList(geometryAt(place), true);
  const split = replacedByPons(rows, replaced.rows.map((p) => p.id));
  const cut = replaced.compleet ? [] : [CUT_REPLACED];
  const none = replaced.compleet ? NONE_REPLACED : IN_PONS;
  const said = split.vervangen.length ? [PONS_NOTE.ja, ...(place.vlak ? [PARCEL_NOTE] : [])] : [none];
  return { ...split, pons: "ja", notes: withPrecedence([...said, ...cut], split.gelden), afgekapt: !replaced.compleet };
});

/** The pons decision for the plans found: `documents` are those at the same place. */
export const splitByPons = Effect.fn("dso.splitByPons")(function* (place: Place, plans: Listed<Plan>, documents: Part<DocList>, now: number): Effect.fn.Return<OldPlans, never, Effect.Services<ReturnType<typeof ponsAt>>> {
  const { rows } = plans;
  const unchecked = (reason: string): OldPlans =>
    all(rows, "niet gecontroleerd", `Not checked: the pons, so the omgevingsplan may have replaced some of these old plans. ${reason}`.trimEnd());
  if (!rows.length) return all(rows, "niet gecontroleerd", "");
  if (!documents.ok) return unchecked(documents.why);
  const failed = (error: DsoError) => Effect.succeed(unchecked(why(error, now)));
  const split = yield* Effect.gen(function* () {
    const pons = yield* ponsAt(place, documents.value, dayAt(now));
    return pons === "ja" ? yield* replacedAt(place, rows) : all(rows, pons, ponsNote(pons, documents.value));
  }).pipe(Effect.catch(failed));
  return hasNoPlan(documents.value) ? withoutPlan(split) : split;
});

function hasNoPlan({ compleet, docs }: DocList): boolean {
  return compleet && !docs.some((d) => d.soort === "Omgevingsplan");
}

function withoutPlan(old: OldPlans): OldPlans {
  return { ...old, geenPlan: true, notes: old.notes.filter((n) => n !== PRECEDENCE) };
}

function oneNote({ pons, notes, vervangen, afgekapt }: OldPlans, plan: Plan): string[] {
  if (pons === "niet gecontroleerd") return notes;
  if (pons === "nee") return notes.includes(CAN_APPLY) ? [PONS_NOTE_ONE.nee] : [PRECEDENCE];
  // a TAM plan is never replaced; of another one a cut list does not tell
  if (pons === "ja" && afgekapt && !plan.tam) return [UNTOLD_ONE, PRECEDENCE];
  const none = pons === "ja" && !vervangen.length;
  return [none ? "This point is in a pons, which does not replace this plan." : PONS_NOTE_ONE[pons], PRECEDENCE];
}

/** The pons notes about one plan that was asked for and applies here. */
export function ponsNotesForOne(old: OldPlans, plan: Plan): string[] {
  const notes = oneNote(old, plan);
  return old.geenPlan ? notes.filter((n) => n !== PRECEDENCE) : notes;
}

export function planRow(p: Plan) {
  return {
    id: p.id,
    naam: p.naam,
    soort: p.soort,
    status: p.status,
    datum: p.datum,
    ...(p.alleenPdf ? { alleen_pdf: true } : {}),
    ...(p.isHistorisch ? { historisch: true } : {}),
    ...(p.regelStatus && p.regelStatus !== "geldend" ? { regel_status: p.regelStatus } : {}),
  };
}

/** A plan that binds no citizen: the status is always told, and the binding when it is not plain policy. */
export function policyRow(p: Plan) {
  return {
    ...planRow(p),
    regel_status: p.regelStatus ?? "onbekend",
    ...(p.regelBinding && p.regelBinding !== "beleid" ? { regel_binding: p.regelBinding } : {}),
  };
}
