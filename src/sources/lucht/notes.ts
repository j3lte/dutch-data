/** What the four lucht tools share: the attribution, the PDOK caller and the result notes (English, like the other sources). */
import type { PdokCaller } from "../shared/pdok.ts";
import { SOURCE } from "./client.ts";

export const PDOK_CALLER: PdokCaller = { source: SOURCE, breakerKey: "lucht-pdok" };
export const ATTRIBUTION = "bron: www.luchtmeetnet.nl";
export const RIVM = "https://data.rivm.nl/data/luchtmeetnet/";
export const UNVALIDATED = `Unvalidated, provisional hourly values. Validated values and longer history: ${RIVM} (previous year, from 15 March).`;
/** A measured hourly mean is stamped with the END of its hour (UTC on the wire, local in the results). */
export const TIME_END_NOTE = "tijd = end of the hour in local time (Europe/Amsterdam): the value is the hourly mean over the hour before it.";
/** Model concentrations are stamped with the START of the hour (probed 2026-12-21, see forecast.ts). */
export const TIME_START_NOTE = "tijd = start of the hour in local time (Europe/Amsterdam): the model value for the hour that begins then.";
