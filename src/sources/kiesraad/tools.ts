import { Effect, Schema } from "effect";
import { intDefault, oneOfDefault, optBool, optInt, optOneOf, optStr, optStrList, str } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";
import { SOORTEN } from "./elections.ts";
import { elections } from "./list.ts";
import { municipalities } from "./municipalities.ts";
import { results } from "./results.ts";
import { stations } from "./stations.ts";
import { trend } from "./trend.ts";

const VERKIEZING = "\"TK\", \"TK2025\" or \"waterschap 2023\" is enough, no code needed; only a type means the newest. Default newest Tweede Kamer.";
const GEMEENTE = "Gemeente name or CBS code, e.g. Enschede, GM0153.";
const PROVINCIE = "Provincie, e.g. Overijssel.";
const SOORT = "TK, PS, GR (gemeenteraad), EP, EK, WS (waterschap), NR (referendum), ER, KC.";
const VOLGORDE = "Highest or lowest first.";

export const electionsTool = defineTool({
  name: "kiesraad_elections",
  title: "List Dutch elections",
  description:
    "Which elections and referendums there were since 1918 (Kiesraad): date, turnout history, herindeling elections, which have polling-station files. Only for such questions: not needed before the other kiesraad tools. Newest first.",
  parameters: Schema.Struct({
    soort: optOneOf(SOORT, SOORTEN),
    van: optInt("From year."),
    tot: optInt("To year."),
    herindeling: optBool("true: only herindeling/postponed/new GR elections; false: without them."),
    max: intDefault("Elections to return.", 40, { min: 1, max: 200 }),
  }),
  readOnly: true,
  positional: ["soort"],
  handler(input) {
    return Effect.sync(() => elections(input));
  },
});

export const resultsTool = defineTool({
  name: "kiesraad_results",
  title: "Election result",
  description:
    "Official result of one election for Nederland or one provincie, gemeente, waterschap or openbaar lichaam: turnout, votes, % and seats per list (seats only for the body elected: null for a part of it); referendum answers. Also candidates and their voorkeurstemmen (kandidaten). Seats in the Tweede Kamer today: tk_parties.",
  parameters: Schema.Struct({
    verkiezing: optStr(VERKIEZING),
    gemeente: optStr(GEMEENTE),
    provincie: optStr(PROVINCIE),
    waterschap: optStr("Waterschap (WS only), e.g. Vechtstromen."),
    openbaarLichaam: optStr("Bonaire, Saba or Sint Eustatius."),
    kandidaten: optStr("Party whose candidates and voorkeurstemmen to list, e.g. D66."),
    max: intDefault("Candidates to return.", 25, { min: 1, max: 200 }),
  }),
  readOnly: true,
  positional: ["verkiezing"],
  deadlineSeconds: 180,
  handler(input) {
    return results(input);
  },
});

export const trendTool = defineTool({
  name: "kiesraad_trend",
  title: "Election results over the years",
  description:
    "One kind of election over the years for Nederland, a provincie, gemeente or openbaar lichaam: votes, % and seats per list, for given parties or the biggest 8. At most 15 elections per call. Joint lists are matched and named, never split.",
  parameters: Schema.Struct({
    soort: oneOfDefault(SOORT, SOORTEN, "TK"),
    gemeente: optStr(GEMEENTE),
    provincie: optStr(PROVINCIE),
    openbaarLichaam: optStr("Bonaire, Saba or Sint Eustatius; needed for ER and KC."),
    partijen: optStrList("Parties, e.g. ['VVD','PvdA']."),
    van: intDefault("From year.", 2000, { min: 1918, max: 2100 }),
    tot: optInt("To year."),
  }),
  readOnly: true,
  positional: ["gemeente"],
  deadlineSeconds: 180,
  handler(input) {
    return trend(input);
  },
});

export const municipalitiesTool = defineTool({
  name: "kiesraad_municipalities",
  title: "Election result per gemeente",
  description:
    "Compare all gemeenten in one election: with partij its share per gemeente, highest or lowest first; without, biggest list and turnout, with a count of gemeenten per biggest list (within provincie if given). grootste keeps the gemeenten where that party is the biggest. Rows carry GM codes (dutch_data_map).",
  parameters: Schema.Struct({
    verkiezing: optStr(VERKIEZING),
    partij: optStr("Party, e.g. VVD."),
    grootste: optStr("Only the gemeenten where this party is the biggest list."),
    provincie: optStr(PROVINCIE),
    volgorde: oneOfDefault(VOLGORDE, ["hoog", "laag"], "hoog"),
    top: intDefault("Gemeenten to return.", 20, { min: 1, max: 400 }),
  }),
  readOnly: true,
  positional: ["verkiezing"],
  deadlineSeconds: 180,
  handler(input) {
    return municipalities(input);
  },
});

export const stationsTool = defineTool({
  name: "kiesraad_polling_stations",
  title: "Votes per polling station",
  description:
    "Votes per polling station (stembureau) in one gemeente, or stations ranked by a party's share. Only TK 2010-2025, PS and WS 2023, GR 2014 and 2018; research data, not the official result.",
  parameters: Schema.Struct({
    gemeente: str(GEMEENTE, { min: 1, trim: true }),
    verkiezing: optStr(VERKIEZING),
    partij: optStr("Rank stations on this party's share."),
    zoek: optStr("Part of a station name or postcode."),
    minStemmen: intDefault("With partij: skip stations with fewer votes.", 100, { min: 0, max: 100_000 }),
    volgorde: oneOfDefault(VOLGORDE, ["hoog", "laag"], "hoog"),
    top: intDefault("Stations to return.", 25, { min: 1, max: 200 }),
  }),
  readOnly: true,
  positional: ["gemeente"],
  deadlineSeconds: 180,
  handler(input) {
    return stations(input);
  },
});

export const tools = [electionsTool, resultsTool, trendTool, municipalitiesTool, stationsTool];
