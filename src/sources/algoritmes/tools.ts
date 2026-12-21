/** Tool definitions for the Algoritmeregister: names, descriptions and input schemas (what the model sees). Recipes live in the algoritmeregister skill. */
import { Schema } from "effect";
import { intDefault, optInt, optOneOf, optStr, str } from "../../core/schema.ts";
import { defineTool, type ToolDef } from "../../core/tool.ts";
import { PUBLICATION_CATEGORIES, STATUSES, GROUP_VALUES } from "./constants.ts";
import { LARS_PATTERN, algorithmDetail } from "./detail.ts";
import { MAX_ZOEK } from "./filters.ts";
import { DEFAULT_TOP, searchRun } from "./search.ts";

const searchTool = defineTool({
  name: "algoritmes_search",
  title: "Search the Algoritmeregister",
  description:
    "Algorithms and AI systems that Dutch government bodies registered (Algoritmeregister), newest registered first. zoek is full " +
    "text over every field: for one body use organisatie. Without an exact match it returns similar words, and notities says so. " +
    "groepeerOp: counts per value instead of rows. " +
    "Cite lars and url. One record: algoritmes_detail.",
  parameters: Schema.Struct({
    zoek: optStr("One or two common words, all must occur (fraude, chatbot)", { trim: true, min: 1, refine: { test: (s) => s.length <= MAX_ZOEK, message: `at most ${MAX_ZOEK} characters` } }),
    organisatie: optStr("Name ('Belastingdienst', 'Utrecht') or org id (gemeente ids are CBS codes: gm0344); includes sub-bodies", { trim: true, min: 1 }),
    organisatietype: optStr("gemeente, provincie, waterschap, ministerie, zelfstandig_bestuursorgaan, …; separates gemeente from provincie Utrecht", { trim: true, min: 1 }),
    ministerie: optStr("Bodies related to this ministry: 'Financiën', 'Sociale Zaken en Werkgelegenheid'", { trim: true, min: 1 }),
    categorie: optStr("Policy area: Verkeer, Sociale zekerheid, Openbare orde en veiligheid, …", { trim: true, min: 1 }),
    status: optOneOf("Status", STATUSES),
    publicatiecategorie: optOneOf("Category of the register", PUBLICATION_CATEGORIES),
    impacttoets: optStr("Impact assessment: IAMA, DPIA, DEDA, FRAIA, AIIA, …", { trim: true, min: 1 }),
    leverancier: optStr("Supplier; one spelling at a time, others are in notities", { min: 1 }),
    groepeerOp: optOneOf("Counts per value of this field instead of rows", GROUP_VALUES),
    limit: intDefault("Rows per page", 20, { min: 1, max: 100 }),
    top: optInt(`Groups with groepeerOp (default ${DEFAULT_TOP})`, { min: 1, max: 400 }),
    pagina: intDefault("Page of rows (not with groepeerOp)", 1, { min: 1, max: 10_000 }),
  }),
  readOnly: true,
  positional: ["zoek"],
  handler: (input) => searchRun(input),
});

const detailTool = defineTool({
  name: "algoritmes_detail",
  title: "Algoritmeregister record",
  description: "One registered algorithm in full by lars: purpose, legal basis, impact assessments, data, risks, human oversight, supplier, source code, contact. Long texts are cut.",
  parameters: Schema.Struct({
    lars: str("LARS code from algoritmes_search, e.g. 91425951", { trim: true, pattern: LARS_PATTERN, message: "use the LARS code from algoritmes_search, e.g. 91425951" }),
  }),
  readOnly: true,
  positional: ["lars"],
  handler: (input) => algorithmDetail(input.lars),
});

export const tools: ToolDef[] = [searchTool, detailTool];
