/** rdw tool definitions: names, descriptions and input schemas are what the model sees. */
import { Schema } from "effect";
import { boolDefault, intDefault, str, strList } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { apkLookup } from "./apk.ts";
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

export const tools: readonly ToolDef[] = [vehicleTool, apkTool];
