/** A draft (ontwerpregeling) of Presenteren v8 and whether one can still respond to it. */
import { isDay } from "../../lib/dates.ts";
import { items } from "../../lib/items.ts";
import { str } from "./json.ts";

export type DraftState = "ter inzage" | "gesloten" | "nog niet begonnen" | "termijn onbekend";

export interface Draft {
  id: string;
  titel: string;
  soort: string;
  eigenaar: string;
  begin?: string;
  einde?: string;
  staat: DraftState;
}

interface Stap {
  soortStap?: { waarde?: string };
  voltooidOp?: string;
}

interface RawDraft {
  identificatie?: string;
  citeerTitel?: string;
  opschrift?: string;
  type?: { waarde?: string };
  aangeleverdDoorEen?: { naam?: string };
  procedureverloop?: { procedurestappen?: unknown };
}

function dayOf(steps: readonly Stap[], name: string): string | undefined {
  const day = str(steps.find((s) => s.soortStap?.waarde === name)?.voltooidOp).slice(0, 10);
  return isDay(day) ? day : undefined;
}

/** The end date itself still counts; a term that misses a date is only judged when the other one settles it. */
function stateOf(begin: string | undefined, einde: string | undefined, today: string): DraftState {
  if (einde !== undefined && einde < today) return "gesloten";
  if (begin !== undefined && begin > today) return "nog niet begonnen";
  return begin !== undefined && einde !== undefined ? "ter inzage" : "termijn onbekend";
}

export function toDraft(json: unknown, today: string): Draft {
  const d = (json ?? {}) as RawDraft;
  const steps = items<Stap>(d.procedureverloop?.procedurestappen);
  const begin = dayOf(steps, "Begin inzagetermijn");
  const einde = dayOf(steps, "Einde inzagetermijn");
  return {
    id: str(d.identificatie),
    titel: str(d.citeerTitel) || str(d.opschrift),
    soort: str(d.type?.waarde),
    eigenaar: str(d.aangeleverdDoorEen?.naam),
    ...(begin ? { begin } : {}),
    ...(einde ? { einde } : {}),
    staat: stateOf(begin, einde, today),
  };
}
