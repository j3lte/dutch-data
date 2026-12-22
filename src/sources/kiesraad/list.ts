/** kiesraad_elections: the elections the databank has, from the seed alone. */
import { ELECTIONS, hasGemeenten, MISSING_RESULTS, SOORT_NAMES, stationsAvailable, type Election, type Soort } from "./elections.ts";
import { CREDIT } from "./shape.ts";

export interface ElectionsInput {
  soort?: Soort | undefined;
  van?: number | undefined;
  tot?: number | undefined;
  herindeling?: boolean | undefined;
  max: number;
}

export interface ElectionRow {
  code: string;
  soort: string;
  datum: string;
  subtype: string | null;
  opkomstPct: number | null;
  gemeenten: boolean;
  zetelsPerGemeente: boolean;
  stembureaus: boolean;
}

/** ER and KC turnout is per openbaar lichaam; the databank's one figure is that of no result shown. */
function perBody(e: Election): boolean {
  return e.soort === "ER" || e.soort === "KC";
}

function row(e: Election): ElectionRow {
  return {
    code: e.code,
    soort: SOORT_NAMES[e.soort],
    datum: e.datum,
    subtype: e.subtype,
    opkomstPct: perBody(e) ? null : e.opkomst,
    gemeenten: hasGemeenten(e.soort),
    zetelsPerGemeente: e.soort === "GR",
    stembureaus: stationsAvailable(e.code),
  };
}

function wanted(e: Election, input: ElectionsInput): boolean {
  const year = Number(e.datum.slice(0, 4));
  return (
    (input.soort === undefined || e.soort === input.soort) &&
    (input.van === undefined || year >= input.van) &&
    (input.tot === undefined || year <= input.tot) &&
    (input.herindeling === undefined || (e.subtype !== null) === input.herindeling)
  );
}

/** What a `stembureaus: true` row does not say. */
const INCOMPLETE: Readonly<Record<string, string>> = {
  ...MISSING_RESULTS,
  TK20170315: "TK20170315: the station file is incomplete, 109 gemeenten missing (among them Amsterdam, Rotterdam and 's-Gravenhage).",
};

export function elections(input: ElectionsInput): { totaal: number; verkiezingen: ElectionRow[]; toelichting?: string[]; bron: string } {
  const all = ELECTIONS.filter((e) => wanted(e, input));
  const left = all.length - input.max;
  const shown = all.slice(0, input.max);
  const notes = shown.flatMap((e) => INCOMPLETE[e.code] ?? []);
  if (shown.some(perBody)) notes.push("ER and KC: turnout is per openbaar lichaam, in kiesraad_results.");
  if (left > 0) notes.push(`${left} older elections left out: narrow with soort, van or tot, or raise max.`);
  return {
    totaal: all.length,
    verkiezingen: shown.map(row),
    ...(notes.length > 0 ? { toelichting: notes } : {}),
    bron: `https://www.verkiezingsuitslagen.nl (${CREDIT})`,
  };
}
