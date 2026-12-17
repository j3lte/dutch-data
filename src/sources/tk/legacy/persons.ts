// Promise copy for the tk tools still in the old registry (tools/documents.ts, tools/video.ts) until Task 23 ports them: delete then.
/**
 * Name → Persoon ids, for the `member` filters (tk_motions, tk_questions, tk_commitments, tk_register).
 *
 * Why ids: ActorNaam holds initials ("C.A.M. van der Plas"), so a full name never matches it; and per-word name
 * clauses on a/Persoon/… inside a lambda cost ~20 nodes each, while the server refuses a $filter over 100 nodes
 * ("The node count limit of '100' has been exceeded", HTTP 400). Live 2026-12-17: "caroline van der plas" alone, or
 * "van der plas" next to tk_motions' other filters, was refused; an `in` list of 40 ids next to all of them was not.
 */
import { ToolInputError } from "../../../errors.ts";
import { and } from "../../../lib/odata.ts";
import { isGuid, list, nameFilter, ND, TTL } from "./odata.ts";

/** More matches than this: the name is too unspecific ("de"), and a longer id list would only bloat the URL. */
export const MAX_PERSONS = 50;

/** Ids of the Personen with every word of `name` in roepnaam, tussenvoegsel or achternaam. Cached like composition. */
export async function personIds(name: string): Promise<string[]> {
  const { rows, more } = await list<{ Id?: string | null }>("Persoon", { $filter: and(ND, nameFilter(name)), $select: "Id" }, MAX_PERSONS, TTL.composition);
  if (more) throw new ToolInputError(`more than ${MAX_PERSONS} people match "${name}"`, 'Give more of the name, e.g. "caroline van der plas" instead of "van".');
  const ids: string[] = [];
  // ids go into the next $filter unquoted: only well-formed GUIDs
  for (const r of rows) if (r.Id && isGuid(r.Id)) ids.push(r.Id);
  if (!ids.length) throw new ToolInputError(`no person matches "${name}"`, 'Try only the achternaam, e.g. "plas"; accents matter (Yeşilgöz).');
  return ids;
}

/** `<prop> in (<guid>,…)`: one node in the server's count, however many ids. */
export function idIn(prop: string, ids: readonly string[]): string {
  return `${prop} in (${ids.join(",")})`;
}
