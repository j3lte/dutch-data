/**
 * rce_monument: one monument by number, or what stands at an address. An address is first resolved in the BAG (PDOK),
 * then looked up in the register by postcode, by street and place and by BAG object. A monument is claimed for the
 * address only when its register address covers it (shape.isSameAddress).
 */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import { findAddressDoc, type AdresDoc } from "../shared/pdok.ts";
import { ATTRIBUTION, PDOK_CALLER, select, type RceError, type RceServices } from "./client.ts";
import { addressQuery, detailQuery, MAX_AT_ADDRESS, shortQuery, type AddressKeys } from "./queries.ts";
import { addressesOf, byMonument, detail, isSameAddress, listRow, statusOf, type AskedAddress, type DetailOptions, type Facts, type Status } from "./shape.ts";
import { monumentNumber } from "./sparql.ts";

export interface MonumentInput extends DetailOptions {
  nummer?: string;
  adres?: string;
}

const NOT_HERE =
  "Not a rijksmonument: the register has none at this address. It may still be a gemeentelijk or provinciaal monument, which this register does not contain. " +
  "Some rijksmonumenten have no address here or one under another number: rce_search with bij lists what stands nearby.";
const NOT_PROTECTED: Partial<Record<Status, string>> = {
  "geen rijksmonument": "Has the status 'geen rijksmonument': it is NOT protected as a rijksmonument (removed from the register or never listed).",
  voorbeschermd: "Has the status 'voorbeschermd': protected for the time being while listing is considered; it is not a rijksmonument (yet).",
  onbekend: "The register gives no legal status: do not present it as a rijksmonument.",
};

const byNumber = Effect.fn("rce.byNumber")(function* (input: string, o: DetailOptions): Effect.fn.Return<unknown, RceError, RceServices> {
  const nummer = monumentNumber(input);
  if (!nummer) return yield* inputError(`"${input}" is not a rijksmonumentnummer`, "Give digits only (518422), or use adres for an address.");
  const facts = byMonument(yield* select(detailQuery([nummer]))).get(nummer);
  if (!facts) return { rijksmonument: false, melding: `The register has no monument with number ${nummer}: it is not a rijksmonument number.`, monumenten: [], bron: ATTRIBUTION };
  const m = detail(nummer, facts, o);
  const melding = NOT_PROTECTED[m.status];
  return { rijksmonument: m.rijksmonument, ...(melding ? { melding } : {}), monumenten: [m], bron: ATTRIBUTION };
});

interface AddressDoc extends AdresDoc {
  postcode?: string;
  adresseerbaarobject_id?: string;
}

const PLACE_HINT = "For all monuments of a place use rce_search.";

function keys(d: AddressDoc): { query: AddressKeys; asked: AskedAddress } {
  const huisnummer = String(d.huisnummer ?? "");
  const vbo = d.adresseerbaarobject_id ?? "";
  return {
    query: {
      huisnummer,
      ...(d.postcode ? { postcode: d.postcode } : {}),
      ...(d.straatnaam ? { straat: d.straatnaam } : {}),
      ...(d.woonplaatsnaam ? { woonplaats: d.woonplaatsnaam } : {}),
      ...(vbo ? { vbo } : {}),
    },
    asked: { huisnummer, huisletter: d.huisletter ?? "", toevoeging: d.huisnummertoevoeging ?? "", vbo },
  };
}

function byNumberOf([a]: [string, Facts], [b]: [string, Facts]): number {
  return Number(a) - Number(b);
}

/** The monuments that cover the asked address, and those at the same number under another letter or toevoeging. */
function split(found: ReadonlyMap<string, Facts>, asked: AskedAddress): { here: [string, Facts][]; beside: [string, Facts][] } {
  const out = { here: [] as [string, Facts][], beside: [] as [string, Facts][] };
  for (const entry of found) (addressesOf(entry[1]).some((a) => isSameAddress(a, asked)) ? out.here : out.beside).push(entry);
  out.here.sort(byNumberOf);
  out.beside.sort(byNumberOf);
  return out;
}

/** The answer's flag and message for the monuments at an address. */
function verdict(here: readonly [string, Facts][], besides: number): { rijksmonument: boolean; melding?: string } {
  const statuses = here.map(([, f]) => statusOf((f.get("status") ?? []).flatMap((r) => (r.a ? [r.a] : []))));
  if (statuses.includes("rijksmonument")) return { rijksmonument: true };
  const first = statuses[0];
  if (first) return { rijksmonument: false, melding: NOT_PROTECTED[first] ?? NOT_HERE };
  const other = besides ? " A monument is listed at the same number under another letter or toevoeging: see ookOpDitHuisnummer." : "";
  return { rijksmonument: false, melding: `${NOT_HERE}${other}` };
}

const byAddress = Effect.fn("rce.byAddress")(function* (input: string, o: DetailOptions): Effect.fn.Return<unknown, RceError, RceServices> {
  const { doc, approx } = yield* findAddressDoc<AddressDoc>(PDOK_CALLER, input, "postcode,adresseerbaarobject_id", PLACE_HINT);
  const { query, asked } = keys(doc);
  const numbers = (yield* select(addressQuery(query))).flatMap((r) => (r.nr && monumentNumber(r.nr) ? [r.nr] : []));
  const full = numbers.length === 1;
  const rows = numbers.length ? yield* select(full ? detailQuery(numbers) : shortQuery(numbers)) : [];
  const { here, beside } = split(byMonument(rows), asked);
  return {
    adres: doc.weergavenaam,
    ...(approx ? { benadering: true } : {}),
    ...verdict(here, beside.length),
    monumenten: here.map(([n, f]) => (full ? detail(n, f, o) : listRow(n, f))),
    ...(beside.length ? { ookOpDitHuisnummer: beside.map(([n, f]) => listRow(n, f)) } : {}),
    ...(numbers.length >= MAX_AT_ADDRESS ? { onvolledig: `only the first ${MAX_AT_ADDRESS} monuments at this number` } : {}),
    bron: ATTRIBUTION,
  };
});

export const monument = Effect.fn("rce.monument")(function* (input: MonumentInput): Effect.fn.Return<unknown, RceError, RceServices> {
  const { nummer, adres, ...o } = input;
  if (nummer !== undefined && adres === undefined) return yield* byNumber(nummer, o);
  if (adres !== undefined && nummer === undefined) return yield* byAddress(adres, o);
  return yield* inputError("give either nummer or adres", "nummer: 518422. adres: 'Dam 9 Amsterdam' or '1012JS 9'.");
});
