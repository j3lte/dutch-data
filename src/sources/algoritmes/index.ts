/**
 * Algoritmeregister (algoritmes.overheid.nl): the algorithms and AI systems Dutch government bodies registered, keyless,
 * through the JSON API the site's own pages use (`/api/algoritme/NLD`; OpenAPI at `/api/openapi.json`, FastAPI
 * "Application API" 0.1.0, not documented for third parties). Probed 2026-12-21: 1 718 records; search is
 * `POST /api/algoritme/NLD` with a JSON body (page, limit ≤ 100, searchtext, organisation, organisationtype,
 * relatie_ministerie, category, status, publicationcategory, impact_assessment, provider, include_children), newest
 * `create_dt` first (`sort_option` is ignored); every answer carries `filter_data`, the facet counts of the filtered
 * set, so counts per organisation type, ministry, category … cost one request with limit 1. One record is
 * `GET /api/algoritme/NLD/<lars>` (unknown → 404 `{"detail":"Kan algoritme niet vinden."}`). All filter values match
 * exactly and case-sensitively; org ids are lower case (`gm0344` = CBS gemeentecode of Utrecht, `pv26`, `mnre1090`,
 * digits). The `searchtext` is full text over every field, so an organisation question needs the `organisation`
 * filter; it wants all words (stemmed), and when no record has them it silently answers with similar words (match.ts).
 * A page past the end is empty with a total that can differ from page 1's. Public page of a record: https://algoritmes.overheid.nl/nl/algoritme/<lars>.
 *
 * Not used: `/api/chat`, `/ida/*`, `/api/algoritmekader/*` (not the register), and the bulk CSV
 * `/api/downloads/NLD?filetype=csv` (the whole register; no tool fetches it, the skill points at it, see "Data
 * etiquette" in AGENTS.md).
 *
 * Terms (https://algoritmes.overheid.nl/nl/footer/copyright, checked 2026-12-21): all texts may be reused unless marked
 * otherwise; images may not. No named licence, so it is recorded as free reuse of texts. Registration is partly voluntary and
 * incomplete: absence of a body is not proof that it uses no algorithms. data.overheid.nl has no dataset that points at
 * this API, so there is no access rule in the overheid source.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "algoritmes",
  name: "Algoritmeregister (government algorithms)",
  homepage: "https://algoritmes.overheid.nl",
  licence: "Free reuse of texts (Copyright page)",
  licenceUrl: "https://algoritmes.overheid.nl/nl/footer/copyright",
  description: "Algoritmeregister: algorithms and AI systems registered by Dutch government bodies, by organisation, type, ministry, policy area, impact assessment and supplier; one record with purpose, legal basis, risks and oversight",
  // rows 1 h, facets and records 1 day: set per call
  defaultTtlSeconds: 3_600,
  cacheMaxMb: 20,
  tools,
};
