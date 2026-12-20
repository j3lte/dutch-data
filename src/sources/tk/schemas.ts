/** Shared input fields for the tk tools (src/core/schema.ts helpers). The descriptions are what the model sees. */
import { intDefault, optStr, type StrOptions } from "../../core/schema.ts";
import { isDay } from "../../lib/dates.ts";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day as YYYY-MM-DD: 2026-02-30 is refused here instead of failing deep in date arithmetic. */
export const DAY_FIELD: StrOptions = { pattern: DAY, message: "expected YYYY-MM-DD", refine: { test: isDay, message: "not a real calendar date" } };

/** Dates are Europe/Amsterdam days (the skill says so); the description only carries the format. */
export function dateField(what: string) {
  return optStr(what, DAY_FIELD);
}

export const since = dateField("YYYY-MM-DD");
export const until = dateField("YYYY-MM-DD, inclusive");

/** Default and max are in the JSON schema the model sees: the description doesn't repeat them. */
export function top(def = 25, max = 250, description = "Max rows") {
  return intDefault(description, def, { min: 1, max });
}

/** The exact afkorting matters: OData compares case-sensitively, and a wrong one silently matches nothing. */
export const PARTY = "Fractie afkorting as in tk_parties, case-sensitive (PVV, SGP)";

export function party(description = PARTY) {
  return optStr(description, { min: 1 });
}

/** Trimmed first: a whitespace-only name has no words to match (tk_register would list everyone). */
export function member(what = "Kamerlid") {
  return optStr(`${what} name, e.g. "van der plas"`, { min: 1, trim: true });
}

export const COMMITTEE = 'Commissie afkorting ("DiZa") or name part';

export const ONDERWERP = "Word or phrase in the onderwerp (title)";

/** Vote outcomes as Besluit.Soort spells them after "Stemmen - " (live 2026-12-17; rarer values via tk_group_by). */
export const OUTCOMES = ["aangenomen", "verworpen", "aangehouden", "aangehouden (al tijdens debat)", "uitstellen", "ingetrokken"] as const;

/** A zaak number resolves to the zaak's main document (skill: Inputs). */
export const DOCUMENT_REF = 'Document (2026D61434), zaak (2026Z26558), kamerstuk ("37020-XIV nr 87") or GUID';
