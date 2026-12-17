/**
 * Tweede Kamer open data: the gegevensmagazijn OData v4 API (members, fracties, commissies, zaken, votes,
 * documents, agenda, verslagen, toezeggingen) plus full-text search in officiële publicaties (KOOP SRU).
 * Public, no key. Domain knowledge and query recipes: skills/tweede-kamer.
 *
 * Split during the Effect migration: the people, vote, agenda and generic tools are Effect tools (`effectTools`,
 * run through src/core/runner.ts), the document and video tools still old-style in the old registry. Task 23 ports
 * the rest and moves the whole source to src/app/registry.ts.
 */
import type { ToolDef as EffectToolDef } from "../../core/tool.ts";
import type { Source, ToolDef } from "../types.ts";
import { agendaTools } from "./tools/agenda.ts";
import { documentTools } from "./tools/documents.ts";
import { genericTools } from "./tools/generic.ts";
import { peopleTools } from "./tools/people.ts";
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
  tools: [...documentTools, ...videoTools],
};

/** The tk tools already on Effect (Task 22), not in any registry until Task 23. */
export const effectTools: readonly EffectToolDef[] = [...peopleTools, ...voteTools, ...agendaTools, ...genericTools];

/** Every tk tool in its 0.2.0 order (README tables, skill checks), both kinds until Task 23. */
export const allTools: readonly (ToolDef | EffectToolDef)[] = [...peopleTools, ...voteTools, ...documentTools, ...agendaTools, ...videoTools, ...genericTools];
