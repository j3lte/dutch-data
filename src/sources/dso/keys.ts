/** The two free keys of the Omgevingswet APIs: one per API, each for its own host only. */
import type { KeyInfo } from "../../core/keys.ts";

const REQUEST = "https://developer.omgevingswet.overheid.nl/formulieren/api-key-aanvragen-0/";

export const PRESENTEREN_KEY: KeyInfo = {
  name: "DSO_API_KEY",
  header: "x-api-key",
  hosts: ["service.omgevingswet.overheid.nl"],
  unlocks: "the documents of the Omgevingswet: omgevingsplan, verordeningen, drafts and their articles at a place",
  request: REQUEST,
};

export const PLANNEN_KEY: KeyInfo = {
  name: "DSO_PLANNEN_API_KEY",
  header: "x-api-key",
  hosts: ["ruimte.omgevingswet.overheid.nl"],
  unlocks: "the old plans (bestemmingsplannen): bestemming, building heights and their rules at a place",
  request: REQUEST,
};
