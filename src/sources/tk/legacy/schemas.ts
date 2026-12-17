// Promise copy for the tk tools still in the old registry (tools/documents.ts, tools/video.ts) until Task 23 ports them: delete then.
/** Shared zod fields for the tk tools. The descriptions are what the model sees. */
import { z } from "zod";
import { isDay } from "../../../lib/dates.ts";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day as YYYY-MM-DD: 2026-02-30 is refused here instead of failing deep in date arithmetic. */
export function dayField(): z.ZodString {
  return z.string().regex(DAY, "expected YYYY-MM-DD").refine(isDay, "not a real calendar date");
}

/** Dates are Europe/Amsterdam days (the skill says so); the describe only carries the format. */
export function dateField(what: string): z.ZodOptional<z.ZodString> {
  return dayField().optional().describe(what);
}

export const since = dateField("YYYY-MM-DD");
export const until = dateField("YYYY-MM-DD, inclusive");

/** Default and max are in the JSON schema the model sees: the describe doesn't repeat them. */
export function top(def = 25, max = 250): z.ZodDefault<z.ZodNumber> {
  return z.number().int().min(1).max(max).default(def).describe("Max rows");
}

/** The exact afkorting matters: OData compares case-sensitively, and a wrong one silently matches nothing. */
export const PARTY = "Fractie afkorting as in tk_parties, case-sensitive (PVV, SGP)";

export const party = z.string().min(1).optional().describe(PARTY);

/** Trimmed first: a whitespace-only name has no words to match (tk_register would list everyone). */
export function member(what = "Kamerlid"): z.ZodOptional<z.ZodString> {
  return z.string().trim().min(1).optional().describe(`${what} name, e.g. "van der plas"`);
}

export const COMMITTEE = 'Commissie afkorting ("DiZa") or name part';

export const ONDERWERP = "Word or phrase in the onderwerp (title)";

/** Vote outcomes as BesluitSoort spells them after "Stemmen - " (live 2026-12-17; rarer values via tk_group_by). */
export const OUTCOMES = ["aangenomen", "verworpen", "aangehouden", "aangehouden (al tijdens debat)", "uitstellen", "ingetrokken"] as const;

/** A zaak number resolves to the zaak's main document (skill: Inputs). */
export const DOCUMENT_REF = 'Document (2026D61434), zaak (2026Z26558), kamerstuk ("37020-XIV nr 87") or GUID';
