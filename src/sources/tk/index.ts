/**
 * Tweede Kamer open data: the gegevensmagazijn OData v4 API (members, fracties, commissies, zaken, votes,
 * documents, agenda, verslagen, toezeggingen) plus full-text search in officiële publicaties (KOOP SRU) and debate
 * video on Debat Direct. Public, no key. Domain knowledge and query recipes: skills/tweede-kamer.
 */
import type { Source } from "../../core/tool.ts";
import { agendaTools } from "./tools/agenda.ts";
import { documentTools } from "./tools/documents.ts";
import { genericTools } from "./tools/generic.ts";
import { peopleTools } from "./tools/people.ts";
import { speakingTools } from "./tools/speaking.ts";
import { videoTools } from "./tools/video.ts";
import { voteTools } from "./tools/votes.ts";

export const source: Source = {
  id: "tk",
  name: "Tweede Kamer open data",
  homepage: "https://opendata.tweedekamer.nl",
  description: "Dutch House of Representatives: members, parties, votes, motions, documents, debates, agenda",
  defaultTtlSeconds: 86_400,
  // document texts and parsed stenograms are cached; a plenary day is a few hundred KB
  cacheMaxMb: 100,
  tools: [...peopleTools, ...voteTools, ...documentTools, ...agendaTools, ...speakingTools, ...videoTools, ...genericTools],
};
