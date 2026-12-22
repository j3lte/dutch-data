/**
 * DUO Onderwijsdata: schools, pupils, exams and students, from the CKAN datastore on onderwijsdata.duo.nl (client.ts)
 * and one CSV of exam results (exams.ts). Keyless, licence CC BY: answers name DUO.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "duo",
  name: "DUO Onderwijsdata (education)",
  homepage: "https://onderwijsdata.duo.nl",
  licence: "CC BY (name DUO)",
  licenceUrl: "https://onderwijsdata.duo.nl",
  description: "Dutch schools with addresses, pupil numbers, school advice and final tests, exam pass rates, mbo/hbo/wo students and graduates, and every DUO open education table",
  defaultTtlSeconds: 86_400,
  cacheMaxMb: 50,
  tools,
};
