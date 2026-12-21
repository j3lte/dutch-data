/** raad_sources: the councils that take part, since when, newest meeting held, how current the import is. */
import { Effect, Result } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { RaadError } from "./client.ts";
import { BRON, HINT_BESLUITEN, NOTE_AFTER_IMPORT, NOTE_FAILING, NOTE_VANAF } from "./notes.ts";
import { filterByName, loadSince, loadSources, loadStatus, closestNames, HINT_CODES, isCode, statusByKey, type OrgSource, type Since, type StatusRow } from "./orgs.ts";

type Obj = Record<string, unknown>;

export const TYPES = ["gemeente", "provincie", "waterschap"] as const;
export const STATUS_GROUPS = ["actueel", "achter", "gestopt"] as const;

export interface SourcesInput {
  organisatie?: string;
  type?: (typeof TYPES)[number];
  status?: (typeof STATUS_GROUPS)[number];
  limit: number;
}

const GROUP_OF: ReadonlyMap<string, string> = new Map([
  ["ok", "actueel"],
  ["stale", "achter"],
  ["failing", "achter"],
  ["never_imported", "achter"],
  ["not_implemented", "gestopt"],
  ["discontinued", "gestopt"],
]);

const UNKNOWN = "onbekend";

function stateOf(s: StatusRow | undefined): string {
  return s?.state ?? UNKNOWN;
}

export interface Row {
  key: string;
  naam: string;
  type: string;
  cbsCode: string | null;
  leverancier: string | null;
  status: string;
  vanaf: string | null;
  nieuwsteVergadering: string | null;
  laatsteImport: string | null;
  documenten: number | null;
  volledigheid: number | null;
  opgevolgdDoor: string | null;
}

function successor(s: StatusRow | undefined): string | null {
  const o = s?.opvolger;
  return o ? (o.key ? `${o.label} (${o.key})` : o.label) : null;
}

export function toRow(o: OrgSource, s: StatusRow | undefined, since: Since): Row {
  return {
    key: o.key,
    naam: o.label,
    type: o.type,
    cbsCode: s?.cbsId ?? null,
    leverancier: o.supplier,
    status: stateOf(s),
    vanaf: since[o.key] ?? null,
    nieuwsteVergadering: s?.nieuwsteVergadering ?? null,
    laatsteImport: s?.laatsteImport ?? null,
    documenten: s?.documenten ?? null,
    volledigheid: s?.volledigheid ?? null,
    opgevolgdDoor: successor(s),
  };
}

function wanted(i: SourcesInput, status: ReadonlyMap<string, StatusRow>): (o: OrgSource) => boolean {
  return (o) => (i.type === undefined || o.type === i.type) && (i.status === undefined || GROUP_OF.get(stateOf(status.get(o.key))) === i.status);
}

function countStates(list: readonly OrgSource[], status: ReadonlyMap<string, StatusRow>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of list) {
    const s = stateOf(status.get(o.key));
    out[s] = (out[s] ?? 0) + 1;
  }
  return out;
}

function notesOf(rows: readonly Row[], total: number, since: Since): string[] {
  const notes: string[] = [];
  if (rows.some((r) => r.status === "failing")) notes.push(NOTE_FAILING);
  if (rows.some((r) => r.laatsteImport)) notes.push(NOTE_AFTER_IMPORT);
  if (rows.some((r) => since[r.key] !== undefined)) notes.push(NOTE_VANAF);
  if (rows.length < total) notes.push(`Showing ${rows.length} of ${total}: narrow with organisatie, type or status, or raise limit.`);
  return notes;
}

const MAX_NAMED = 3;

/** Why a named council gives no row: it is not there, or the type or status asked leaves it out. */
function noRows(organisatie: string, named: readonly OrgSource[], sources: readonly OrgSource[], status: ReadonlyMap<string, StatusRow>): string {
  if (named.length > 0) {
    const shown = named.slice(0, MAX_NAMED).map((o) => `${o.label} (${o.key}, ${o.type}, ${stateOf(status.get(o.key))})`);
    const more = named.length > MAX_NAMED ? ` and ${named.length - MAX_NAMED} more` : "";
    return `The name matches ${shown.join(", ")}${more}, but not with this type or status.`;
  }
  const code = isCode(organisatie) ? organisatie.trim().toUpperCase() : undefined;
  if (code && !code.startsWith("GM")) return `No council found with code ${code}. ${HINT_CODES}`;
  const what = code ? `with code ${code}. ` : `under the name "${organisatie}". ${closestNames(organisatie, sources)}`;
  return `No council found ${what}Not every council takes part. ${HINT_BESLUITEN}`;
}

function byName(a: OrgSource, b: OrgSource): number {
  return a.label.localeCompare(b.label) || a.key.localeCompare(b.key);
}

export const sourcesRun = Effect.fn("raad.sources")(function* (i: SourcesInput): Effect.fn.Return<Obj, RaadError, Upstream | Cache> {
  // the period list is the only part that may fail without failing the tool
  const [sources, statusRows, sinceResult] = yield* Effect.all([loadSources(), loadStatus(), Effect.result(loadSince())], { concurrency: 3 });
  const status = statusByKey(statusRows);
  const named = i.organisatie ? filterByName(i.organisatie, sources, status) : sources;
  const list = named.filter(wanted(i, status)).sort(byName);
  const since: Since = Result.isSuccess(sinceResult) ? sinceResult.success : {};
  const rows = list.slice(0, i.limit).map((o) => toRow(o, status.get(o.key), since));
  const notes = notesOf(rows, list.length, since);
  if (i.organisatie && list.length === 0) notes.push(noRows(i.organisatie, named, sources, status));
  return {
    aantal: list.length,
    perStatus: countStates(list, status),
    bronnen: rows,
    ...(Result.isFailure(sinceResult) ? { fout: "vanaf unavailable: the catalogue (dcat) did not answer; the rest is valid" } : {}),
    ...(notes.length ? { notes } : {}),
    bron: BRON,
  };
});
