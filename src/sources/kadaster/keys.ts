/** The free key of the Kadaster's BAG API (individuele bevragingen), for its own host only. */
import type { KeyInfo } from "../../core/keys.ts";

export const BAG_KEY: KeyInfo = {
  name: "KADASTER_BAG_API_KEY",
  header: "x-api-key",
  hosts: ["api.bag.kadaster.nl"],
  unlocks: "the history of addresses, buildings and streets in the BAG: every state a building or address has had, and since when",
  request: "https://formulieren.kadaster.nl/aanvraag_bag_api_individuele_bevragingen_productie",
};
