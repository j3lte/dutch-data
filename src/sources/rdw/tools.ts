/** rdw tool definitions: names, descriptions and input schemas are what the model sees. */
import { Schema } from "effect";
import { boolDefault, intDefault, oneOfDefault, optBool, optOneOf, optStr, optStrList, str, strList } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { apkLookup } from "./apk.ts";
import { fleetCount } from "./fleet.ts";
import { parkingLookup, SOORTEN } from "./parking.ts";
import { vehicleLookup } from "./vehicle.ts";

const PLATE = "Kenteken as the user gave it, e.g. GTZ-35-H; dashes optional.";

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
    "Counts of registered vehicles, grouped (never plates), e.g. Tesla cars per first-registration year. Values as RDW " +
    "stores them: merk uppercase (TESLA, MERCEDES-BENZ), voertuigsoort Personenauto/Bedrijfsauto/Motorfiets; groupBy a " +
    "field first to see its values. Dataset voertuigen: filter merk, handelsbenaming (prefix), voertuigsoort, kleur, years. " +
    "Fuel lives in dataset brandstof, which has no make: fuel × make cannot be combined (refused). Electric per make: " +
    "voertuigen with zonderVerbrandingsmotor + voertuigsoort Personenauto (proxy: no engine capacity). Elektriciteit " +
    "includes plug-in and full hybrids; pure electric is hybride geen. Per-plate data: rdw_vehicle.",
  parameters: Schema.Struct({
    dataset: oneOfDefault("voertuigen: vehicles (merk, year, …); brandstof: fuel registrations (fuel, hybrid class, emission class).", ["voertuigen", "brandstof"], "voertuigen"),
    groupBy: optStrList(
      "Up to 2. voertuigen: merk, handelsbenaming, voertuigsoort, kleur, inrichting, jaarEersteToelating, zuinigheidsklasse, europeseCategorie, aantalZitplaatsen, aantalCilinders, wamVerzekerd, taxi. brandstof: brandstof, emissieklasse, hybride. Omitted: one total.",
      { max: 2 },
    ),
    voertuigsoort: optStr("voertuigen only. E.g. Personenauto, Bedrijfsauto, Motorfiets, Bromfiets, Aanhangwagen."),
    merk: optStr("voertuigen only. Make, exact, e.g. TESLA, VOLKSWAGEN."),
    handelsbenaming: optStr("voertuigen only. Model name prefix, e.g. MODEL (matches MODEL 3, MODEL Y)."),
    kleur: optStr("voertuigen only. Colour as stored, e.g. ZWART."),
    inrichting: optStr("voertuigen only. Body style as stored, e.g. hatchback, stationwagen, MPV."),
    eersteToelatingVan: optStr(`voertuigen only. First admission from, inclusive. ${DATE_HINT}`),
    eersteToelatingTot: optStr(`voertuigen only. First admission before, exclusive. ${DATE_HINT}`),
    apkVervaltVoor: optStr("voertuigen only. APK expires before this date, YYYY-MM-DD."),
    zonderVerbrandingsmotor: optBool("voertuigen only. True: only vehicles without engine capacity (battery-electric or fuel cell). Combine with voertuigsoort."),
    brandstof: optOneOf("brandstof only. One fuel.", BRANDSTOFFEN),
    hybride: optOneOf("brandstof only. Hybrid class: geen (not a hybrid), OVC-HEV (plug-in), NOVC-HEV (full), OVC-FCHV and NOVC-FCHV (fuel cell).", HYBRIDE),
    top: intDefault("Most groups returned, largest first.", 25, { min: 1, max: 200 }),
  }),
  readOnly: true,
  // a grouped count over millions of rows is usually 1–2 s, but the server varies up to a minute; two attempts of 90 s
  deadlineSeconds: 180,
  handler: (input) => fleetCount(input),
});

const parkingTool = defineTool({
  name: "rdw_parking",
  title: "Parking areas and garages of a gemeente (RDW)",
  description:
    "Parking garages (default), park-and-ride, paid or permit areas of one gemeente from RDW's parking registry: " +
    "capacity, charging points, max height, coordinates (garages), operator. Gemeente by name as RDW lists it (Utrecht) " +
    "or areamanagerid; a wrong name returns close matches. Operator garages (Q-Park, Interparking) are included " +
    "for soort garage. Ended areas are left out. Garage coordinates last updated 2025-03.",
  parameters: Schema.Struct({
    gemeente: str("Gemeente name, e.g. Utrecht, or the numeric areamanagerid.", { min: 1, trim: true }),
    soort: oneOfDefault("garage (incl. operator garages), parkride, betaald (paid street parking), vergunning (permit), alle.", SOORTEN, "garage"),
    limit: intDefault("Most areas returned, sorted by name.", 50, { min: 1, max: 200 }),
    ookBeeindigd: boolDefault("Also list areas that have ended.", false),
  }),
  positional: ["gemeente"],
  readOnly: true,
  handler: (input) => parkingLookup(input),
});

export const tools: readonly ToolDef[] = [vehicleTool, apkTool, fleetTool, parkingTool];
