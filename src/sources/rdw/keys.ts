import type { KeyInfo } from "../../core/keys.ts";

/** Socrata app token: optional, the tools work without it. */
export const RDW_APP_TOKEN: KeyInfo = {
  name: "RDW_APP_TOKEN",
  header: "X-App-Token",
  hosts: ["opendata.rdw.nl"],
  unlocks: "a higher request limit for the rdw tools",
  request: "https://dev.socrata.com/docs/app-tokens.html",
};
