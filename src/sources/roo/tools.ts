import { Schema } from "effect";
import { intDefault, oneOf, oneOfDefault, optOneOf, optStr, str } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";
import { PROVINCIES } from "../../lib/provinces.ts";
import { changes, KINDS } from "./changes.ts";
import { TYPES } from "./model.ts";
import { organisation, PARTS } from "./organisation.ts";
import { search, UNDER } from "./search.ts";

const DATE = /^\d{4}(-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01]))?$/;
const DATE_HINT = "use YYYY or YYYY-MM-DD";

export const organisationTool = defineTool({
  name: "roo_organisation",
  title: "Look up a government organisation",
  description:
    "Official record of one Dutch government body (gemeente, provincie, waterschap, ministerie, zbo, agency, joint body): status (exists or opgeheven, with date), address, phone, general e-mail, website, KvK/OIN/RSIN and code, recent mergers or renames. onderdelen adds joint arrangements, Woo index (where it publishes), classifications (WNT, Woo) or web domains. Several matches give a list with codes. No names of officials or staff (MPs: tk_*).",
  parameters: Schema.Struct({
    organisatie: str("Name, abbreviation, code (gm0153, mnre1034), KvK, OIN, RSIN or web domain.", { min: 2, trim: true }),
    onderdelen: Schema.optionalKey(Schema.Array(oneOf("Part.", PARTS)).annotate({ description: "Extra parts; beschrijving is the body's own text." })),
    max: intDefault("Rows per part (regelingen, domeinen).", 50, { min: 1, max: 1000 }),
  }),
  readOnly: true,
  positional: ["organisatie"],
  handler(input) {
    return organisation(input);
  },
});

export const searchTool = defineTool({
  name: "roo_search",
  title: "List government organisations",
  description:
    "Which government bodies there are: list and count by type, words in the name, provincie (gemeenten) or legal class (under the Woo, the WNT). Current ones only unless status says otherwise. overig: agencies, committees, inspectorates, Caribbean public bodies. Returns codes for roo_organisation. Gemeenten of a COROP, GGD or other region: cbs_region.",
  parameters: Schema.Struct({
    soort: optOneOf("Type of organisation.", TYPES),
    zoek: optStr("Words in the name, e.g. omgevingsdienst.", { min: 2, trim: true }),
    provincie: optOneOf("Gemeenten in this provincie.", PROVINCIES),
    onder: optOneOf("Bodies under this law or status.", UNDER),
    status: oneOfDefault("Current, abolished or both.", ["bestaand", "opgeheven", "alle"], "bestaand"),
    max: intDefault("Rows.", 50, { min: 1, max: 700 }),
  }),
  readOnly: true,
  positional: ["zoek"],
  handler(input) {
    return search(input);
  },
});

export const changesTool = defineTool({
  name: "roo_changes",
  title: "Changes to government organisations",
  description:
    "Mergers (herindeling), splits, renames, new and abolished government bodies, announced future ones too: before and after, date, legal basis (Staatsblad link). Use for \"which gemeenten merge on 1 January 2027\" or \"what became of Weesp\". Newest first.",
  parameters: Schema.Struct({
    organisatie: optStr("Name or code of one body.", { min: 2, trim: true }),
    type: optOneOf("Type of organisation.", TYPES),
    soort: optOneOf("Kind of change.", KINDS),
    van: optStr("From: YYYY or YYYY-MM-DD.", { pattern: DATE, message: DATE_HINT }),
    tot: optStr("Until: YYYY or YYYY-MM-DD.", { pattern: DATE, message: DATE_HINT }),
    max: intDefault("Events.", 25, { min: 1, max: 300 }),
  }),
  readOnly: true,
  positional: ["organisatie"],
  handler(input) {
    return changes(input);
  },
});

export const tools = [organisationTool, searchTool, changesTool];
