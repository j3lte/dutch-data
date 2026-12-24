/** A draft (ontwerpregeling) of Presenteren v8 and whether one can still respond to it. */
import { isDay } from "../../lib/dates.ts";
import { items } from "../../lib/items.ts";
import { str } from "./json.ts";
import { usableLink } from "./links.ts";

export type DraftState = "ter inzage" | "gesloten" | "nog niet begonnen" | "termijn onbekend";

export interface Draft {
  /** The id of the document in force, which every draft of it shares. */
  id: string;
  /** These three tell drafts of one document apart. */
  technischId: string;
  expressionId: string;
  ontwerpbesluit: string;
  besluitTitel?: string;
  titel: string;
  soort: string;
  eigenaar: string;
  begin?: string;
  einde?: string;
  staat: DraftState;
  /** The publication of the draft, where its text and the way to respond are. */
  publicatie?: string;
}

interface Stap {
  soortStap?: { waarde?: string };
  voltooidOp?: string;
}

interface RawDraft {
  identificatie?: string;
  technischId?: string;
  expressionId?: string;
  ontwerpbesluitIdentificatie?: string;
  besluitMetadata?: { citeerTitel?: string };
  citeerTitel?: string;
  opschrift?: string;
  publicatieID?: string;
  type?: { waarde?: string };
  aangeleverdDoorEen?: { naam?: string };
  procedureverloop?: { procedurestappen?: unknown };
}

function daysOf(steps: readonly Stap[], name: string): string[] {
  const days = steps.filter((s) => s.soortStap?.waarde === name).map((s) => str(s.voltooidOp).slice(0, 10));
  return [...new Set(days.filter(isDay))].sort();
}

interface Term {
  begin?: string;
  einde?: string;
}

/**
 * A draft can lie open more than once: the end of a term is the last one up to the next begin, and an end on that very
 * day is of the earlier term. The latest term counts, unless one is open today, which must not read as not yet begun.
 */
function termOf(steps: readonly Stap[], today: string): Term {
  const begins = daysOf(steps, "Begin inzagetermijn");
  const eindes = daysOf(steps, "Einde inzagetermijn");
  const terms = begins.map((begin, i): Term => {
    const next = begins[i + 1];
    const own = eindes.filter((e) => (i === 0 ? e >= begin : e > begin) && (next === undefined || e <= next));
    return { begin, einde: own.at(-1) };
  });
  const open = terms.find((t) => t.begin !== undefined && t.begin <= today && t.einde !== undefined && t.einde >= today);
  return open ?? terms.at(-1) ?? { einde: eindes.at(-1) };
}

/** The end date itself still counts; a term that misses a date is only judged when the other one settles it. */
function stateOf(begin: string | undefined, einde: string | undefined, today: string): DraftState {
  if (einde !== undefined && einde < today) return "gesloten";
  if (begin !== undefined && begin > today) return "nog niet begonnen";
  return begin !== undefined && einde !== undefined ? "ter inzage" : "termijn onbekend";
}

export function toDraft(json: unknown, today: string): Draft {
  const d = (json ?? {}) as RawDraft;
  const { begin, einde } = termOf(items<Stap>(d.procedureverloop?.procedurestappen), today);
  const besluitTitel = str(d.besluitMetadata?.citeerTitel);
  const publicatie = usableLink(d.publicatieID);
  return {
    id: str(d.identificatie),
    technischId: str(d.technischId),
    expressionId: str(d.expressionId),
    ontwerpbesluit: str(d.ontwerpbesluitIdentificatie),
    ...(besluitTitel ? { besluitTitel } : {}),
    titel: str(d.citeerTitel) || str(d.opschrift),
    soort: str(d.type?.waarde),
    eigenaar: str(d.aangeleverdDoorEen?.naam),
    ...(begin ? { begin } : {}),
    ...(einde ? { einde } : {}),
    staat: stateOf(begin, einde, today),
    ...(publicatie ? { publicatie } : {}),
  };
}
