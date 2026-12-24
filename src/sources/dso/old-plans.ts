/**
 * The old plans at a place and the pons: the area where the omgevingsplan has replaced them. A box around each pons comes
 * with the documents; only a point inside one is asked in the annotations of the omgevingsplan, first all points of the
 * place and, when a parcel is partly in it, the address point. Anything that can not be told keeps every plan listed.
 */
import { Effect } from "effect";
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
}

const PONS_NOTE: Record<Exclude<Pons, "niet gecontroleerd">, string> = {
  ja: "This point is in a pons: the plans in vervangen_plannen no longer count here, the omgevingsplan has replaced them.",
  nee: "The old plans listed apply here next to the omgevingsplan (no pons at this place).",
  "elders op het perceel": "Part of the parcel is in a pons, the address point is not: all plans are listed, and on that part some of them no longer count.",
  onbekend: "It could not be told whether the omgevingsplan has replaced any of these old plans here (pons): all are listed.",
};
/** The same for one plan that was asked for and applies here: there is no list of plans to point at. */
const PONS_NOTE_ONE: Record<Exclude<Pons, "niet gecontroleerd">, string> = {
  ja: "This point is in a pons: the omgevingsplan has replaced some old plans here, but not this one.",
  nee: "This old plan applies here next to the omgevingsplan (no pons at this place).",
  "elders op het perceel": "Part of the parcel is in a pons, the address point is not: on that part this plan may no longer count.",
  onbekend: "It could not be told whether the omgevingsplan has replaced this old plan here (pons).",
};
const PARCEL_NOTE = "On another part of the parcel a plan in vervangen_plannen can still count.";

const inPons = Effect.fn("dso.inPons")(function* (plans: readonly Doc[], points: ReadonlyArray<readonly [number, number]>): DsoFn<"ja" | "nee" | "onbekend"> {
  const answers = yield* Effect.forEach(plans, (doc) => Effect.map(annotationsAt(doc, geometryOf(points)), (a) => a.inPons), { concurrency: 2 });
  if (answers.includes("ja")) return "ja";
  return answers.includes("onbekend") || answers.length === 0 ? "onbekend" : "nee";
});

const ponsAt = Effect.fn("dso.pons")(function* (place: Place, list: DocList): DsoFn<Exclude<Pons, "niet gecontroleerd">> {
  const points = pointsOf(place);
  if (inPonsBox(points, list.pons) === "nee") return "nee";
  const plans = list.docs.filter((d) => d.soort === "Omgevingsplan");
  const anywhere = yield* inPons(plans, points);
  if (anywhere !== "ja" || !place.vlak) return anywhere;
  const atPoint = yield* inPons(plans, [place.punt]);
  return atPoint === "nee" ? "elders op het perceel" : atPoint;
});

function all(rows: Plan[], pons: Pons, note: string): OldPlans {
  return { gelden: rows, vervangen: [], pons, notes: rows.length && note ? [note] : [] };
}

/** The pons decision for the plans found: `documents` are those at the same place. */
export const splitByPons = Effect.fn("dso.splitByPons")(function* (place: Place, plans: Listed<Plan>, documents: Part<DocList>, now: number): Effect.fn.Return<OldPlans, never, Effect.Services<ReturnType<typeof ponsAt>>> {
  const { rows } = plans;
  const unchecked = (reason: string): OldPlans =>
    all(rows, "niet gecontroleerd", `Not checked: the pons, so the omgevingsplan may have replaced some of these old plans. ${reason}`.trimEnd());
  if (!rows.length) return all(rows, "niet gecontroleerd", "");
  if (!documents.ok) return unchecked(documents.why);
  const failed = (error: DsoError) => Effect.succeed(unchecked(why(error, now)));
  return yield* Effect.gen(function* () {
    const pons = yield* ponsAt(place, documents.value);
    if (pons !== "ja") return all(rows, pons, PONS_NOTE[pons]);
    const replaced = yield* planList(geometryAt(place), true);
    const split = replacedByPons(rows, replaced.rows.map((p) => p.id));
    const note = place.vlak && split.vervangen.length ? [PARCEL_NOTE] : [];
    return { ...split, pons, notes: [PONS_NOTE.ja, ...note] };
  }).pipe(Effect.catch(failed));
});

export function ponsNotesForOne({ pons, notes }: OldPlans): string[] {
  return pons === "niet gecontroleerd" ? notes : [PONS_NOTE_ONE[pons]];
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
