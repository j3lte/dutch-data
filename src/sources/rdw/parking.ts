/**
 * rdw_parking: parking areas and garages of a gemeente. Garages are not only registered as such (GARAGEP): many
 * gemeenten put their own under general parking (PARKEREN), where only the name tells a garage from a lot or a P+R.
 */
import { Clock, Effect } from "effect";
import type { AppConfig } from "../../core/config.ts";
import { fromPure, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { dayAt } from "../../lib/dates.ts";
import { datasetPage, type DatasetKey } from "./datasets.ts";
import { answer, type Answer } from "./parking-answer.ts";
import { byId, isGemeente, relatedManagers, resolveGemeente } from "./parking-gemeente.ts";
import { onlyInGarageList } from "./parking-merge.ts";
import { firstRound, managers, secondRound } from "./parking-query.ts";
import { areasOf, entriesOf, newest } from "./parking-rows.ts";
import type { GevraagdeKlasse } from "./parking-soort.ts";

export const SOORTEN = ["garage", "parkride", "betaald", "vergunning", "alle"] as const;
export type Soort = (typeof SOORTEN)[number];

interface SoortSpec {
  /** RDW usage ids; none: no usage filter, the usage id is returned raw. */
  usage: readonly string[];
  /** Which PARKEREN areas belong to the soort. */
  klasse?: GevraagdeKlasse;
  /** Whether the garage list is read for coordinates. */
  coordinates?: true;
}

const SPECS: Readonly<Record<Soort, SoortSpec>> = {
  garage: { usage: ["GARAGEP", "PARKEREN"], klasse: "garage", coordinates: true },
  parkride: { usage: ["PARKRIDE", "PARKEREN"], klasse: "parkride" },
  betaald: { usage: ["BETAALDP"] },
  vergunning: { usage: ["VERGUNP", "VERGUNZ"] },
  alle: { usage: [], coordinates: true },
};

export interface ParkingInput {
  gemeente: string;
  soort: Soort;
  limit: number;
  ookBeeindigd: boolean;
}

export interface ParkingResult extends Answer {
  gemeente: { naam: string; areamanagerid: string };
  soort: Soort;
  bron: string[];
}

const BASE_SOURCES: readonly DatasetKey[] = ["gebiedsbeheerder", "parkeergebied", "gebied", "specificaties"];

function sourcesOf(spec: SoortSpec): DatasetKey[] {
  return spec.coordinates ? [...BASE_SOURCES, "garagesGeo"] : [...BASE_SOURCES];
}

export const parkingLookup = Effect.fn("rdw.parking")(function* (input: ParkingInput): Effect.fn.Return<ParkingResult, ToolInputError | UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const today = dayAt(yield* Clock.currentTimeMillis);
  const day = today.replaceAll("-", "");
  const list = yield* managers();
  const gemeente = yield* fromPure(() => resolveGemeente(input.gemeente, list, day));
  const scope = { id: gemeente.id, managers: [gemeente.id, ...relatedManagers(gemeente, list, day).map((b) => b.id)] };
  const spec = SPECS[input.soort];
  const first = yield* firstRound(scope, spec.usage, spec.coordinates === true);
  const entries = entriesOf(first.areas, first.garages);
  const second = yield* secondRound([...entries.values()]);
  const joined = { specs: newest(second.specs, "startdatespecifications"), gebied: newest(second.gebied, "startdatearea"), beheerders: byId(list, day), today };
  const inGemeente = isGemeente(gemeente.id);
  const result = answer(areasOf(entries.values(), joined, spec.klasse !== undefined), {
    wanted: spec.klasse,
    mergeFor: spec.klasse !== undefined && inGemeente ? gemeente.naam : undefined,
    all: input.soort === "alle",
    limit: input.limit,
    ookBeeindigd: input.ookBeeindigd,
    onlyInList: inGemeente ? onlyInGarageList(first.garages, entries, joined.gebied, gemeente.naam) : [],
  });
  return {
    gemeente: { naam: gemeente.naam, areamanagerid: gemeente.id },
    soort: input.soort,
    ...result,
    bron: sourcesOf(spec).map(datasetPage),
  };
});
