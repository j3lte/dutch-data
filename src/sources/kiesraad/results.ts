/** kiesraad_results: one election in one region, or one list's candidates there. */
import { Effect } from "effect";
import { inputError, type ToolInputError, fromPure } from "../../core/errors.ts";
import { closest, fold } from "../../lib/closest.ts";
import { areaOf, areaResult, type AreaInput, type AreaResult, type Gebied, type Turnout } from "./area.ts";
import { fetchCandidates, type KiesraadFn, type ListRow } from "./client.ts";
import { resolveElection, type Election, type Resolved } from "./elections.ts";
import { isJoint, isLocal, matchLists } from "./parties.ts";
import { CREDIT, ekNotes, listNotes, listRows, shareNote, turnoutNote, twiceNotes, type ListOut } from "./shape.ts";

export interface ResultsInput extends AreaInput {
  verkiezing?: string | undefined;
  kandidaten?: string | undefined;
  max: number;
}

export interface Head {
  verkiezing: string;
  datum: string;
  subtype?: string;
  andere?: string[];
}

export function head(r: Resolved): Head {
  const { code, datum, subtype } = r.election;
  return { verkiezing: code, datum, ...(subtype === null ? {} : { subtype }), ...(r.andere.length > 0 ? { andere: r.andere } : {}) };
}

export interface ResultsOutput extends Head {
  gebied: Gebied;
  vraag?: string;
  opkomst?: Turnout;
  lijsten: ListOut[];
  aantalKandidaten?: number;
  kandidaten?: { naam: string; stemmen: number | null; procent: number | null; gekozen: boolean }[];
  opmerking?: string;
  toelichting?: string[];
  url: string;
  bron: string;
}

/** Lists named in a hint besides the near ones: a gemeenteraad election has hundreds. */
const MAX_RAN = 20;

/** The names of the lists asked for, or the hint with those that ran. */
export function ran(party: string, names: readonly string[]): string {
  const near = closest(party, names);
  const others = [...new Set(names)].filter((name) => !near.includes(name));
  const rest = others.length - MAX_RAN;
  return `Lists that ran: ${[...near, ...others.slice(0, MAX_RAN)].join("; ")}${rest > 0 ? `; and ${rest} more` : ""}.`;
}

/** The one list meant: a list of its own goes before the joint lists the party is in. */
function oneList(party: string, lists: readonly ListRow[], year: number): ListRow | ToolInputError {
  const names = lists.map((l) => l.naam);
  const hits = matchLists(party, names, year);
  const exact = hits.filter((n) => fold(n) === fold(party));
  const own = hits.filter((n) => !isJoint(n));
  const pick = [exact, own.filter((n) => !isLocal(n)), own, hits].find((some) => some.length === 1)?.[0];
  const list = lists.find((l) => l.naam === pick);
  if (list) return list;
  if (hits.length === 0) return inputError(`no list "${party}" here`, ran(party, names));
  return inputError(`"${party}" matches several lists`, `Give one in full: ${hits.join("; ")}.`);
}

/** `only`: the one list shown, with its notes; shares stay over all lists. */
function notesOf(r: Resolved, area: AreaResult, rows: readonly ListOut[], asked: boolean): string[] {
  const uncounted = rows.length > 0 && rows.every((l) => l.stemmen === 0);
  return [
    ...area.notes,
    ...(uncounted ? ["No votes were counted here."] : []),
    ...twiceNotes(`${r.election.code}, ${area.gebied.naam}`, area.twice),
    ...shareNote(r.election.code, area.lijsten, area.opkomst?.geldig ?? null),
    ...turnoutNote([area.opkomst?.opkomstPct]),
    ...ekNotes([{ election: r.election, rows }]),
    ...listNotes(r.election, rows.map((l) => l.lijst), { national: area.gebied.type === "land", asked, seats: rows.some((l) => l.zetels !== null) }),
  ];
}

function output(r: Resolved, area: AreaResult, extra: Partial<ResultsOutput>, only?: string): ResultsOutput {
  const all = listRows(r.election, area.lijsten);
  const rows = only === undefined ? all : all.filter((l) => l.lijst === only);
  const notes = notesOf(r, area, rows, only !== undefined);
  return {
    ...head(r),
    gebied: area.gebied,
    ...(area.vraag === null ? {} : { vraag: area.vraag }),
    ...(area.opkomst === null ? {} : { opkomst: area.opkomst }),
    lijsten: rows,
    ...extra,
    ...(area.opmerking === null ? {} : { opmerking: area.opmerking }),
    ...(notes.length > 0 ? { toelichting: notes } : {}),
    url: area.url,
    bron: CREDIT,
  };
}

const candidates = Effect.fn("kiesraad.listCandidates")(function* (election: Election, area: AreaResult, input: ResultsInput) {
  const list = oneList(input.kandidaten as string, area.lijsten, Number(election.datum.slice(0, 4)));
  if (!("naam" in list)) return yield* list;
  if (!list.kandidaten || area.regionId === null) {
    return yield* inputError(`no candidate votes for ${list.naam} here`, "Try without a region. Where the databank has none, the election's files on data.overheid.nl do (overheid_search_datasets).");
  }
  const all = yield* fetchCandidates(election, area.regionId, list.id);
  return { list, all };
});

export const results = Effect.fn("kiesraad.results")(function* (input: ResultsInput): KiesraadFn<ResultsOutput> {
  const r = yield* fromPure(() => resolveElection(input.verkiezing));
  const area = yield* areaResult(areaOf(r), input);
  if (input.kandidaten === undefined) return output(r, area, {});
  const { list, all } = yield* candidates(r.election, area, input);
  const shown = [...all].sort((a, b) => (b.stemmen ?? 0) - (a.stemmen ?? 0)).slice(0, input.max);
  return output(r, area, { aantalKandidaten: all.length, kandidaten: shown }, list.naam);
});
