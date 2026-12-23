/**
 * rdw_parking: parking areas and garages of a gemeente. Garages are not only registered as such (GARAGEP): many
 * gemeenten put their own under general parking (PARKEREN), where only the name tells a garage from a lot or a P+R.
 */
import { Clock, Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { AppConfig } from "../../core/config.ts";
import { fromPure, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { dayAt } from "../../lib/dates.ts";
import { datasetPage, DATASETS, type DatasetKey } from "./datasets.ts";
import { answer, type Unclear } from "./parking-answer.ts";
import { emptyNotes } from "./parking-empty.ts";
import { byId, isGemeente, relatedManagers, resolveGemeente } from "./parking-gemeente.ts";
import { entrances, zoneShapes } from "./parking-geo.ts";
import { locate, wanted, type LocatedRow } from "./parking-locate.ts";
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
  /** Whether the answer links every shape of the gemeente. */
  vormen?: true;
}

const SPECS: Readonly<Record<Soort, SoortSpec>> = {
  garage: { usage: ["GARAGEP", "PARKEREN"], klasse: "garage" },
  parkride: { usage: ["PARKRIDE", "PARKEREN"], klasse: "parkride" },
  betaald: { usage: ["BETAALDP"], vormen: true },
  vergunning: { usage: ["VERGUNP", "VERGUNZ"], vormen: true },
  alle: { usage: [], vormen: true },
};

export interface ParkingInput {
  gemeente: string;
  soort: Soort;
  limit: number;
  ookBeeindigd: boolean;
  vorm: boolean;
  zoek?: string;
}

export interface ParkingResult {
  gemeente: { naam: string; areamanagerid: string };
  soort: Soort;
  totaal: number;
  afgekapt?: true;
  gebieden: LocatedRow[];
  onduidelijk?: Unclear[];
  noot?: string;
  vormenUrl?: string;
  bron: string[];
}

const BASE_SOURCES: readonly DatasetKey[] = ["gebiedsbeheerder", "parkeergebied", "gebied", "specificaties"];

function sourcesOf(shapes: boolean, sites: boolean): DatasetKey[] {
  const geo: DatasetKey[] = shapes ? ["geometrie"] : [];
  const points: DatasetKey[] = sites ? ["ingangen", "gps"] : [];
  return [...BASE_SOURCES, ...geo, ...points];
}

/** Only the gemeente's own manager: the link has room for one. */
function shapesUrl(manager: string): string {
  return `https://opendata.rdw.nl/resource/${DATASETS.geometrie.id}.json?areamanagerid=${manager}&$limit=5000`;
}

export const parkingLookup = Effect.fn("rdw.parking")(function* (input: ParkingInput): Effect.fn.Return<ParkingResult, ToolInputError | UpstreamError | SourceUnavailable, Upstream | AppConfig | Cache> {
  const today = dayAt(yield* Clock.currentTimeMillis);
  const day = today.replaceAll("-", "");
  const list = yield* managers();
  const gemeente = yield* fromPure(() => resolveGemeente(input.gemeente, list, day));
  const scope = { id: gemeente.id, managers: [gemeente.id, ...relatedManagers(gemeente, list, day).map((b) => b.id)] };
  const spec = SPECS[input.soort];
  const entries = entriesOf(yield* firstRound(scope, spec.usage));
  const second = yield* secondRound([...entries.values()]);
  const joined = { specs: newest(second.specs, "startdatespecifications"), gebied: newest(second.gebied, "startdatearea"), beheerders: byId(list, day), today };
  const { sites, notes, leeg, ...counted } = answer(areasOf(entries.values(), joined, spec.klasse !== undefined), {
    wanted: spec.klasse,
    mergeFor: spec.klasse !== undefined && isGemeente(gemeente.id) ? gemeente.naam : undefined,
    all: input.soort === "alle",
    limit: input.limit,
    ookBeeindigd: input.ookBeeindigd,
    zoek: input.zoek,
  });
  const ask = wanted(sites);
  const [shapes, points] = yield* Effect.all([zoneShapes(ask.shapes, today, input.vorm), entrances(ask.entrances, day)], { concurrency: 2 });
  const located = locate(sites, { shapes, entrances: points }, input.vorm);
  const empty = leeg && input.soort !== "alle" ? yield* emptyNotes(scope, input.soort, today) : [];
  const noot = [...empty, ...notes, ...located.notes].join(" ");
  return {
    gemeente: { naam: gemeente.naam, areamanagerid: gemeente.id },
    soort: input.soort,
    ...counted,
    gebieden: located.gebieden,
    ...(noot ? { noot } : {}),
    ...(spec.vormen && sites.length > 0 ? { vormenUrl: shapesUrl(gemeente.id) } : {}),
    bron: sourcesOf(ask.shapes.length > 0, ask.entrances.length > 0).map(datasetPage),
  };
});
