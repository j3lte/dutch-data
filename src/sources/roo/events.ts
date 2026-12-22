/**
 * The register's change events (wijzigingsgebeurtenissen) in a compact form. Pure.
 *
 * `invalidated` ends, `generated` is new, `used` goes on. In a Toestandswijziging the invalidated URI (hv_…) is the
 * organisation's state before the change, not an organisation that ended.
 */
import { codeOf } from "./model.ts";
import { clean } from "./personal.ts";

export interface ChangeEvent {
  /** "gemeente/wzg_00065222": the last two segments of its URI. */
  id: string;
  soort: string;
  /** YYYY-MM-DD; "" when the register gives none (seen on some Oprichting events). */
  datum: string;
  geregistreerd?: string;
  opgeheven: string[];
  nieuw: string[];
  blijft: string[];
  /** The state before the change (hv_…). */
  versie?: string;
  grondslag?: string[];
  opmerking?: string;
}

export interface RawEvent {
  uri?: string;
  type?: string;
  tijdstipWijziging?: string;
  tijdstipRegistratie?: string;
  generated?: string[];
  invalidated?: string[];
  used?: string[];
  heeftJuridischeGrondslag?: string[];
  editorialNote?: string;
}

export function eventId(uri: string): string {
  return uri.split("/").slice(-2).join("/");
}

function codes(uris: readonly string[] | undefined): string[] {
  return (uris ?? []).map(codeOf).sort();
}

/** "hv_13185323", also with the body's code before it: "ws0155_hv04193490". */
const VERSION = /(^|_)hv_?\d+$/;

export function compactEvent(raw: RawEvent): ChangeEvent | undefined {
  const { uri, type, tijdstipWijziging } = raw;
  if (uri === undefined || type === undefined) return undefined;
  const ended = codes(raw.invalidated);
  const versie = ended.find((c) => VERSION.test(c));
  return {
    id: eventId(uri),
    soort: codeOf(type),
    datum: tijdstipWijziging?.slice(0, 10) ?? "",
    ...(raw.tijdstipRegistratie === undefined ? {} : { geregistreerd: raw.tijdstipRegistratie.slice(0, 10) }),
    opgeheven: ended.filter((c) => !VERSION.test(c)),
    nieuw: codes(raw.generated),
    blijft: codes(raw.used),
    ...(versie === undefined ? {} : { versie }),
    ...(raw.heeftJuridischeGrondslag === undefined ? {} : { grondslag: raw.heeftJuridischeGrondslag }),
    ...(raw.editorialNote === undefined ? {} : { opmerking: clean(raw.editorialNote) }),
  };
}

export function dayBefore(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** Organisations that ended by an event whose date has come → their last day. */
export function endedByEvents(events: readonly ChangeEvent[], today: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of events) {
    if (e.datum === "" || e.datum > today) continue;
    for (const code of e.opgeheven) out.set(code, dayBefore(e.datum));
  }
  return out;
}
