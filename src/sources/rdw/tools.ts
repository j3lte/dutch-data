/** rdw tool definitions: names, descriptions and input schemas are what the model sees. */
import { Schema } from "effect";
import { boolDefault, intDefault, oneOfDefault, optBool, optOneOf, optStr, optStrList, str, strList } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { apkLookup } from "./apk.ts";
import { MAX_TOP } from "./fleet-query.ts";
import { fleetCount } from "./fleet.ts";
import { parkingNow } from "./parking-now.ts";
import { parkingLookup, SOORTEN } from "./parking.ts";
import { vehicleLookup } from "./vehicle.ts";

const PLATE = "Kenteken as the user gave it, e.g. AB-12-CD; dashes optional.";

const vehicleTool = defineTool({
  name: "rdw_vehicle",
  title: "Vehicle by kenteken (RDW)",
  description:
    "RDW details of vehicles by exact kenteken: make, model, colour, first registration, APK expiry, mass, price, fuels and " +
    "emissions, body. Exact plates only (no wildcards, no search by make or owner); for counts use rdw_fleet_count. " +
    "APK history and recalls: rdw_apk. Unknown plates come back in nietGevonden.",
  parameters: Schema.Struct({
    kentekens: strList(`${PLATE} Up to 5.`, { min: 1, max: 5 }),
    assen: boolDefault("Add axle rows.", false),
    alles: boolDefault("Add every other registered field as `velden`.", false),
  }),
  positional: ["kentekens"],
  readOnly: true,
  handler: (input) => vehicleLookup(input),
});

const apkTool = defineTool({
  name: "rdw_apk",
  title: "APK history and recalls by kenteken (RDW)",
  description:
    "APK (inspection) expiry, past inspections, defects found and recall actions of one vehicle, newest first. One exact " +
    "kenteken, no wildcards. nietGevonden: nothing registered for the plate. Vehicle details: rdw_vehicle.",
  parameters: Schema.Struct({
    kenteken: str(PLATE, { min: 1, trim: true }),
    max: intDefault("Inspections and defects to return, each.", 20, { min: 1, max: 100 }),
  }),
  positional: ["kenteken"],
  readOnly: true,
  handler: (input) => apkLookup(input),
});

const BRANDSTOFFEN = ["Benzine", "Diesel", "Elektriciteit", "LPG", "CNG", "LNG", "Waterstof", "Alcohol"] as const;
const HYBRIDE = ["geen", "OVC-HEV", "NOVC-HEV", "OVC-FCHV", "NOVC-FCHV"] as const;
const DATE_HINT = "YYYY or YYYY-MM-DD.";

const fleetTool = defineTool({
  name: "rdw_fleet_count",
  title: "Vehicle counts (RDW)",
  description:
    "Counts of registered vehicles, grouped (never plates), e.g. Tesla cars per first-registration year. Spelling as RDW " +
    "stores it (TESLA, MERCEDES-BENZ; voertuigsoort Personenauto/Bedrijfsauto/Motorfiets); groupBy a field first to see its " +
    "values. Dataset voertuigen: filter merk, handelsbenaming (prefix), voertuigsoort, kleur, inrichting, years, apkVervaltVoor. " +
    "Dataset brandstof: filter brandstof, hybride. Fuel has no make: fuel × make is refused. Electric cars per make: " +
    "voertuigen + zonderVerbrandingsmotor + voertuigsoort (proxy: no engine data). hybride implies brandstof Elektriciteit (one " +
    "row per vehicle) unless you set or group by brandstof; pure electric = Elektriciteit + hybride geen. Per-plate data: rdw_vehicle.",
  parameters: Schema.Struct({
    dataset: oneOfDefault("voertuigen: vehicles (merk, year, …); brandstof: fuel registrations of all vehicle kinds, no voertuigsoort (fuel, hybrid class, emission class). Electric cars: voertuigen + zonderVerbrandingsmotor + Personenauto.", ["voertuigen", "brandstof"], "voertuigen"),
    groupBy: optStrList(
      "Up to 2. voertuigen: merk, handelsbenaming, voertuigsoort, kleur, inrichting, jaarEersteToelating, zuinigheidsklasse, europeseCategorie, aantalZitplaatsen, aantalCilinders, wamVerzekerd, taxi. brandstof: brandstof, emissieklasse, hybride. Omitted: one total.",
      { max: 2 },
    ),
    voertuigsoort: optStr("E.g. Personenauto, Bedrijfsauto, Motorfiets, Bromfiets, Aanhangwagen."),
    merk: optStr("Make, e.g. TESLA, VOLKSWAGEN (any case)."),
    handelsbenaming: optStr("Model name prefix, e.g. MODEL (matches MODEL 3, MODEL Y)."),
    kleur: optStr("Colour, e.g. ZWART."),
    inrichting: optStr("Body style, e.g. hatchback, stationwagen, MPV."),
    eersteToelatingVan: optStr(`First admission from, inclusive. ${DATE_HINT}`),
    eersteToelatingTot: optStr(`First admission before, exclusive. ${DATE_HINT}`),
    apkVervaltVoor: optStr(`APK expires before this date. ${DATE_HINT}`),
    zonderVerbrandingsmotor: optBool("True: only vehicles with no engine capacity or cylinders (battery-electric, fuel cell). Needs voertuigsoort."),
    brandstof: optOneOf("One fuel.", BRANDSTOFFEN),
    hybride: optOneOf("Hybrid class: geen (not a hybrid), OVC-HEV (plug-in), NOVC-HEV (full), OVC-FCHV and NOVC-FCHV (fuel cell).", HYBRIDE),
    top: intDefault("Most groups returned, largest first.", 25, { min: 1, max: MAX_TOP }),
  }),
  readOnly: true,
  // a grouped count over millions of rows is usually 1–2 s, but the server varies up to a minute; two attempts of 90 s
  deadlineSeconds: 180,
  handler: (input) => fleetCount(input),
});

const parkingTool = defineTool({
  name: "rdw_parking",
  title: "Paid and permit parking zones, garages, P+R (RDW)",
  description:
    "Where paid parking (betaald parkeren) and permit zones (vergunninghouders) are, and the parking garages (default) and " +
    "P+R of one gemeente, from RDW's parking registry: capacity, charging points, max height, operator and lat/lon (garage " +
    "entrance or a point inside a zone; see `locatie`). Gemeente by name as RDW lists it (Utrecht) or areamanagerid; a " +
    "wrong name returns close matches. Double registrations are merged, unclear names listed apart, ended areas left out. " +
    "No tariffs or hours; free spaces now: rdw_parking_now.",
  parameters: Schema.Struct({
    gemeente: str("Gemeente name, e.g. Utrecht, or the numeric areamanagerid.", { min: 1, trim: true }),
    soort: oneOfDefault("garage (incl. general parking and operators'), parkride, betaald (paid street parking), vergunning (permit), alle (nothing merged).", SOORTEN, "garage"),
    limit: intDefault("Most areas returned, sorted by name.", 50, { min: 1, max: 200 }),
    ookBeeindigd: boolDefault("Also list areas that have ended.", false),
    vorm: boolDefault("Add each area's shape as `vorm` (WKT, lon lat), up to 60 000 characters in all; `vormenUrl` links every shape of the gemeente.", false),
    zoek: optStr("Only areas with this area id or usage code, or with this in their name.", { trim: true }),
  }),
  positional: ["gemeente"],
  readOnly: true,
  handler: (input) => parkingLookup(input),
});

const parkingNowTool = defineTool({
  name: "rdw_parking_now",
  title: "Free parking spaces now (RDW)",
  description:
    "Free spaces and occupancy right now (live) in the parking garages, P+R and lots of one gemeente: vrije plaatsen, " +
    "bezetting, hoe druk is het. Totals per kind and per facility, each with the time it was measured; old or implausible " +
    "readings are kept apart. Not every facility publishes: garages and P+R without a public reading are in zonderLive, " +
    "which says nothing about how full they are. From RDW's parking register (NPR). Gemeente by name (Utrecht) or " +
    "areamanagerid. Location, height and zones: rdw_parking.",
  parameters: Schema.Struct({
    gemeente: str("Gemeente name, e.g. Rotterdam, or the numeric areamanagerid.", { min: 1, trim: true }),
    zoek: optStr("Only facilities with this area id or this in their name.", { trim: true }),
  }),
  positional: ["gemeente"],
  readOnly: true,
  handler: (input) => parkingNow(input),
});

export const tools: readonly ToolDef[] = [vehicleTool, apkTool, fleetTool, parkingTool, parkingNowTool];
