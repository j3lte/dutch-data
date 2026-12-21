import type { OrgSource, StatusRow } from "./orgs.ts";

type Say = (org: OrgSource, s: StatusRow) => string;

/** What a source state means for a search in it; `ok` says nothing. */
const SAYS: ReadonlyMap<string, Say> = new Map<string, Say>([
  ["failing", (_o, s) => `Imports are failing (last success ${s.laatsteImport ?? "unknown"}): newer documents may be missing.`],
  ["stale", (_o, s) => `Imports are behind (last success ${s.laatsteImport ?? "unknown"}): newer documents may be missing.`],
  ["never_imported", () => "Never imported: nothing to find yet."],
  ["not_implemented", () => "No longer imported; older material only."],
  [
    "discontinued",
    (o, s) => {
      const next = s.opvolger ? `${s.opvolger.label}${s.opvolger.key ? `; later material: organisatie ${s.opvolger.key}` : " (not in OpenBesluitvorming)"}` : "a successor";
      return `${o.label} merged${s.stopgezet ? ` on ${s.stopgezet}` : ""} into ${next}.`;
    },
  ],
]);

/** A note for a council that is not importing normally; undefined when it is (or no status is known). */
export function statusNote(org: OrgSource, status: StatusRow | undefined): string | undefined {
  return status ? SAYS.get(status.state)?.(org, status) : undefined;
}
