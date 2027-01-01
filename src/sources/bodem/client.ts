/** What the bodem modules share: the source id, one breaker key per API, cache times, attribution and reading a place. */
import { Effect } from "effect";
import type { PdokCaller } from "../shared/pdok.ts";
import { isPostcodeOnly, placeOf, type Place } from "../shared/point.ts";
import type { BodemFn } from "./types.ts";

export const SOURCE = "bodem";
/** Addresses: the PDOK Locatieserver. */
const LOC_CALLER: PdokCaller = { source: SOURCE, breakerKey: "bodem-loc" };
/** publiek.broservices.nl: searches, drilling objects and groundwater series. */
export const BRO_BREAKER = "bodem-bro";
/** The PDOK OGC API with groundwater wells, tubes and series. */
export const WELLS_BREAKER = "bodem-wells";
/** The check of BRO for formation resistance dossiers newer than the index: optional, so its failures cut off only itself. */
export const FRD_IDS_BREAKER = "bodem-frd-ids";
/** The PDOK record of the well of a formation resistance dossier: optional too, and the dossier is given without it. */
export const FRD_WELL_BREAKER = "bodem-frd-well";
/** The PDOK WMS maps (soil, groundwater model, AHN): their outage does not stop the BRO tools. */
export const MAPS_BREAKER = "bodem-kaart";
/** The download server of the AHN (basisdata.nl). */
export const AHN_FILES_BREAKER = "bodem-ahn-files";
/** TNO's OPeNDAP server of GeoTOP (www.dinodata.nl): a server of its own, with no service level. */
export const GEOTOP_BREAKER = "bodem-geotop";
/** Its .das alone: on one key, each .das that answers would wipe the failures of the columns after it. */
export const GEOTOP_INFO_BREAKER = "bodem-geotop-info";
/** REGIS II is another file on the same server: one can fail while the other answers. */
export const REGIS_BREAKER = "bodem-regis";
export const REGIS_INFO_BREAKER = "bodem-regis-info";

/** The place of a `locatie`. A postcode is geocoded to one of its addresses, which the answer has to say. */
export const placeIn = Effect.fn("bodem.placeIn")(function* (locatie: string): BodemFn<Place> {
  const place = yield* placeOf(LOC_CALLER, locatie, "locatie");
  if (!isPostcodeOnly(locatie)) return place;
  return { ...place, notes: [`A postcode covers several addresses; this is about one of them: ${place.naam}.`, ...place.notes] };
});

export const DAY_S = 86_400;
/** The whole BRO answers heavy searches and long series in 4 to 6 s: one longer try and one retry fit the deadline. */
export const HEAVY = { timeoutMs: 25_000, retries: 1 } as const;

/**
 * A HEAD of an AHN file takes well under a second; one that hangs must not hold up the links of the others. The server
 * stopped answering an address after some 230 requests at 3 a second (2026-12-30). Its limit is not published, so this
 * stays far below that: a place takes 6 to 8 requests, so about 8 new places in 5 minutes. Per process; the cache
 * (a day) is shared.
 */
export const AHN_FILES = { timeoutMs: 8_000, retries: 1, throttle: { key: "bodem:ahn-files", perSecond: 2, window: { max: 60, ms: 300_000 } } } as const;

/** A column of GeoTOP or REGIS II is 20 to 25 kB and comes in under a second. */
export const DINODATA = { timeoutMs: 15_000, retries: 1, maxBytes: 200_000 } as const;

export const BRON_BRO = "Basisregistratie Ondergrond (BRO), publiek.broservices.nl";
