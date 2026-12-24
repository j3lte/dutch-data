/**
 * rdw_parking_now: free places of the parking facilities of a gemeente, now. The registry says which areas are there
 * and which NPR id they have; the NPR's index says which ids publish readings, and each of those is one request.
 */
import { Clock, Effect, Option, Ref, Result } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { StaleNotes } from "../../core/cache/stale.ts";
import type { AppConfig } from "../../core/config.ts";
import { fromPure, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { dayAt } from "../../lib/dates.ts";
import { datasetPage } from "./datasets.ts";
import { liveIndex, reading } from "./npr.ts";
import { byId, isGemeente, relatedManagers, resolveGemeente } from "./parking-gemeente.ts";
import { facilitiesOf, nowParts, registrationsOf, relevantEntries, select, type Facility, type NowParts, type Outcome } from "./parking-now-rows.ts";
import { firstRound, gebiedRows, managers } from "./parking-query.ts";
import { entriesOf, newest } from "./parking-rows.ts";

const SWAGGER = "https://npropendata.rdw.nl/swagger/index.html";
const CONCURRENCY = 6;

export interface NowInput {
  gemeente: string;
  zoek?: string;
}

export interface NowResult extends NowParts {
  gemeente: { naam: string; areamanagerid: string };
  bron: string[];
}

type NowError = UpstreamError | SourceUnavailable;

/** Every facility's reading. One that fails is named in the answer; when all fail there is no answer. */
const readAll = Effect.fn("rdw.parkingNow.readAll")(function* (asked: readonly Facility[]): Effect.fn.Return<Outcome[], NowError, Upstream | Cache> {
  const results = yield* Effect.forEach(asked, (f) => Effect.result(reading(f.uuid)), { concurrency: CONCURRENCY });
  const [first] = results;
  if (first && Result.isFailure(first) && results.every(Result.isFailure)) return yield* first.failure;
  return asked.map((facility, i) => {
    const result = results[i] as Result.Result<Outcome["reading"], NowError>;
    return { facility, reading: Result.isSuccess(result) ? result.success : undefined };
  });
});

export const parkingNow = Effect.fn("rdw.parkingNow")(function* (input: NowInput): Effect.fn.Return<NowResult, ToolInputError | NowError, Upstream | AppConfig | Cache> {
  const today = dayAt(yield* Clock.currentTimeMillis);
  const day = today.replaceAll("-", "");
  const list = yield* managers();
  const gemeente = yield* fromPure(() => resolveGemeente(input.gemeente, list, day));
  const scope = { id: gemeente.id, managers: [gemeente.id, ...relatedManagers(gemeente, list, day).map((b) => b.id)] };
  const [rows, index] = yield* Effect.all([firstRound(scope, []), liveIndex()], { concurrency: 2 });
  const entries = relevantEntries(entriesOf(rows).values(), index);
  const gebied = newest(yield* gebiedRows(entries), "startdatearea");
  const registrations = registrationsOf(entries, { specs: new Map(), gebied, beheerders: byId(list, day), today });
  const facilities = facilitiesOf(registrations, index);
  const zoek = input.zoek || undefined;
  const { asked, skipped } = select(facilities, registrations, zoek);
  const outcomes = yield* readAll(asked);
  const mergeFor = isGemeente(gemeente.id) ? gemeente.naam : undefined;
  const staleNotes = yield* Effect.serviceOption(StaleNotes);
  const stale = Option.isSome(staleNotes) && (yield* Ref.get(staleNotes.value)).length > 0;
  // after the readings: their age counts from when they are in
  const nowMs = yield* Clock.currentTimeMillis;
  return {
    gemeente: { naam: gemeente.naam, areamanagerid: gemeente.id },
    ...nowParts({ gemeente: gemeente.naam, mergeFor, registrations, facilities, outcomes, skipped, index, zoek, stale, nowMs }),
    bron: [SWAGGER, datasetPage("parkeergebied")],
  };
});
