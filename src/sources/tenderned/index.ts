/**
 * TenderNed: Dutch public tenders (aanbestedingen), notices and buyers, keyless, through the JSON API that
 * www.tenderned.nl's own pages use (`/papi/tenderned-rs-tns/v2`). EXPERIMENTAL: TenderNed does not document it. The
 * data.overheid.nl dataset (aankondigingen-van-overheidsopdrachten---tenderned, PIANOo) lists it as a CC0 resource
 * ("TNS publicatie webservice") with the note that it "kan zonder voorafgaande kennisgeving gewijzigd worden", and its
 * resource URL `…/papi/tenderned-rs-tns/publicaties` (no v2) answers a 301; v2 is the live one (checked 2026-12-21).
 *
 * Not used: the documented XML API (`/publicaties/{id}/public-xml`, OpenAPI at
 * https://www.tenderned.nl/info/swagger/public-aankondiging-api.yaml) sits behind Basic auth with credentials by
 * e-mail, and TenderNed's datasets page says new requests are not processed for now, so it is no key anyone can get.
 * The half-yearly open-data files (JSON/XLSX per year, https://www.tenderned.nl/cms/aanbesteden-in-cijfers/datasets-aanbestedingen)
 * are bulk downloads: no tool fetches them (see "Data etiquette" in AGENTS.md); the skill points at them for bulk
 * analysis.
 *
 * Terms (https://www.tenderned.nl/cms/nl/over-deze-site/gebruiksvoorwaarden, checked 2026-12-21): all announcements
 * are public and "ook beschikbaar als dataset"; no clause forbids automated access. The rights to the site and its
 * database stay with the State, so we reuse public notice data only, no logo or layout. Notices name contact persons:
 * the notice text tool output removes their personal contact details.
 */
import type { Source } from "../../core/tool.ts";
import { tools } from "./tools.ts";

export const source: Source = {
  id: "tenderned",
  name: "TenderNed (public tenders)",
  homepage: "https://www.tenderned.nl",
  // Checked 2026-12-21: the data.overheid.nl dataset lists CC0 1.0 for the publication web service
  licence: "CC0 1.0 (data.overheid.nl)",
  licenceUrl: "https://data.overheid.nl/dataset/aankondigingen-van-overheidsopdrachten---tenderned",
  description:
    "TenderNed public tenders (aanbestedingen): search and count publications by buyer, CPV, type, procedure and period, " +
    "one publication with documents and winners, buyer ids. Uses TenderNed's undocumented JSON API (experimental)",
  // lists 15 min, counts 1 h, details and buyers 1 day: set per call; notices do not change (corrections are new notices)
  defaultTtlSeconds: 900,
  cacheMaxMb: 30,
  tools,
};
