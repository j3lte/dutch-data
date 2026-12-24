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
import { codesNote, noneNote } from "./parking-empty.ts";
import { byId, isGemeente, relatedManagers, resolveGemeente } from "./parking-gemeente.ts";
import { entrances, zoneShapes } from "./parking-geo.ts";
import { locate, wanted, type LocatedRow, type Places, type Wanted } from "./parking-locate.ts";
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
  /** What could not be loaded; the areas themselves are complete. */
  fout?: string;
  vormenUrl?: string;
  bron: string[];
}

const BASE_SOURCES: readonly DatasetKey[] = ["gebiedsbeheerder", "parkeergebied", "gebied", "specificaties"];

/** The datasets the answer rests on: a set that was not asked for or did not answer is not one of them. */
function sourcesOf(ask: Wanted, places: Places): DatasetKey[] {
  const geo: DatasetKey[] = ask.shapes.length > 0 && places.shapes ? ["geometrie"] : [];
  const points: DatasetKey[] = ask.entrances.length > 0 && places.entrances ? ["ingangen", "gps"] : [];
  return [...BASE_SOURCES, ...geo, ...points];
}

type ParkingError = UpstreamError | SourceUnavailable;

/** What one of the additions to the list gave: a failure is a line in `fout`, as the areas are an answer without it. */
type Part<A> = { value: A; fout?: undefined } | { value?: undefined; fout: string };

function part<A, R>(load: Effect.Effect<A, ParkingError, R>, fout: (why: string) => string): Effect.Effect<Part<A>, never, R> {
  return load.pipe(
    Effect.map((value): Part<A> => ({ value })),
    Effect.catch((e) => Effect.succeed<Part<A>>({ fout: fout(e._tag === "SourceUnavailable" ? "RDW is temporarily unavailable" : e.message) })),
  );
}

/** Where the areas are: shapes and entrances are apart, so that one still helps when the other fails. */
const placesOf = Effect.fn("rdw.parking.places")(function* (ask: Wanted, today: string, vorm: boolean): Effect.fn.Return<{ places: Places; fout: (string | undefined)[] }, never, Upstream | AppConfig | Cache> {
  const [shapes, points] = yield* Effect.all(
    [
      part(zoneShapes(ask.shapes, today, vorm), (why) => `Shapes not loaded (${why}): locatie${vorm ? ", vorm" : ""} and lat/lon can be null for an area that has them. Try again later.`),
      part(entrances(ask.entrances, today.replaceAll("-", "")), (why) => `Entrances not loaded (${why}): locatie and lat/lon can be null for a garage, P+R or lot that has them. Try again later.`),
    ],
    { concurrency: 2 },
  );
  return { places: { shapes: shapes.value, entrances: points.value }, fout: [shapes.fout, points.fout] };
});

/** Only the gemeente's own manager: the link has room for one. */
function shapesUrl(manager: string): string {
  return `https://opendata.rdw.nl/resource/${DATASETS.geometrie.id}.json?areamanagerid=${manager}&$limit=5000`;
}

export const parkingLookup = Effect.fn("rdw.parking")(function* (input: ParkingInput): Effect.fn.Return<ParkingResult, ToolInputError | ParkingError, Upstream | AppConfig | Cache> {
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
    zoek: input.zoek || undefined,
  });
  const ask = wanted(sites);
  const { places, fout: unplaced } = yield* placesOf(ask, today, input.vorm);
  const located = locate(sites, places, joined.gebied, input.vorm);
  const codes = leeg && input.soort !== "alle" ? yield* part(codesNote(scope, today), (why) => `Other usage codes not loaded (${why}).`) : undefined;
  const noot = [...(leeg ? [noneNote(gemeente.naam, input.soort, leeg.beeindigd)] : []), ...(codes?.value ?? []), ...notes, ...located.notes].join(" ");
  const fout = [...unplaced, codes?.fout].filter(Boolean).join(" ");
  return {
    gemeente: { naam: gemeente.naam, areamanagerid: gemeente.id },
    soort: input.soort,
    ...counted,
    gebieden: located.gebieden,
    ...(noot ? { noot } : {}),
    ...(fout ? { fout } : {}),
    ...(spec.vormen && sites.length > 0 ? { vormenUrl: shapesUrl(gemeente.id) } : {}),
    bron: sourcesOf(ask, places).map(datasetPage),
  };
});
