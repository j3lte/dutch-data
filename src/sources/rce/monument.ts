/**
 * rce_monument: one monument by number, or what stands at an address. An address is first resolved in the BAG (PDOK),
 * then looked up in the register by postcode, by street and place and by BAG object. A monument is claimed for the
 * address only when its register address covers it (shape.matchAddress).
 */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import { findAddressDoc, type AdresDoc } from "../shared/pdok.ts";
import { ATTRIBUTION, complexPageUrl, PDOK_CALLER, select, type RceError, type RceServices } from "./client.ts";
import { boxAround } from "../../lib/geo.ts";
import { addressQuery, boxQuery, complexQuery, detailQuery, MAX_AT_ADDRESS, shortQuery, type AddressKeys } from "./queries.ts";
import { addressesOf, addressLine, byMonument, detail, listRow, matchAddress, partsList, pointOf, statusOf, within, type AskedAddress, type DetailOptions, type Facts, type Point, type Status } from "./shape.ts";
import { complexNumber, monumentNumber } from "./sparql.ts";

export interface MonumentInput extends DetailOptions {
  nummer?: string;
  adres?: string;
}

const UNREGISTERED = "No monument is registered under this address.";
const BESIDE = "One is listed at the same number under another letter or toevoeging: see ookOpDitHuisnummer.";
const UNLIKELY = "It is most likely not a rijksmonument.";
const LOCAL = "Gemeentelijke and provinciale monuments are not in this register.";
const NOT_PROTECTED: Partial<Record<Status, string>> = {
  "geen rijksmonument": "Has the status 'geen rijksmonument': it is NOT protected as a rijksmonument (removed from the register or never listed).",
  voorbeschermd: "Has the status 'voorbeschermd': protected for the time being while listing is considered; it is not a rijksmonument (yet).",
  onbekend: "The register gives no legal status: do not present it as a rijksmonument.",
};

/** Around the BAG point; the register's point of a building is often some tens of metres off. */
const NEAR_M = 75;
const MAX_CANDIDATES = 10;

const MONUMENT = { narrow: "This is more than one answer holds: read it on its register page (monumentenregister.cultureelerfgoed.nl)." };

/** A number the register has no monument for may be a complex: the tools hand those out too. */
const byComplex = Effect.fn("rce.byComplex")(function* (nummer: string, o: DetailOptions): Effect.fn.Return<unknown, RceError, RceServices> {
  const rows = yield* select(complexQuery(nummer), MONUMENT);
  if (!rows.length) return { rijksmonument: null, melding: `The register has no monument or complex with number ${nummer}.`, monumenten: [], bron: ATTRIBUTION };
  const { aantal, onderdelen } = partsList(rows.flatMap((r) => (r.nr ? [{ nummer: r.nr, naam: r.b, status: r.c }] : [])), o.maxOnderdelen);
  return {
    rijksmonument: null,
    melding: `${nummer} is the number of a complex, not of one monument: its parts are listed below, each with its own status. Ask a part by nummer.`,
    monumenten: [],
    complex: { nummer, naam: rows.find((r) => r.a)?.a ?? null, aantalOnderdelen: aantal, onderdelen, pagina: complexPageUrl(nummer) },
    bron: ATTRIBUTION,
  };
});

const byNumber = Effect.fn("rce.byNumber")(function* (input: string, o: DetailOptions): Effect.fn.Return<unknown, RceError, RceServices> {
  const complex = complexNumber(input);
  if (complex) return yield* byComplex(complex, o);
  const nummer = monumentNumber(input);
  if (!nummer) return yield* inputError(`"${input}" is not a rijksmonumentnummer`, "Give digits only (518422), or use adres for an address.");
  const facts = byMonument(yield* select(detailQuery(nummer), MONUMENT)).get(nummer);
  if (!facts) return yield* byComplex(nummer, o);
  const m = detail(nummer, facts, o);
  const melding = NOT_PROTECTED[m.status];
  return { rijksmonument: m.status === "onbekend" ? null : m.rijksmonument, ...(melding ? { melding } : {}), monumenten: [m], bron: ATTRIBUTION };
});

interface AddressDoc extends AdresDoc {
  postcode?: string;
  adresseerbaarobject_id?: string;
  centroide_ll?: string;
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

type Entry = [string, Facts];

function byNumberOf([a]: Entry, [b]: Entry): number {
  return Number(a) - Number(b);
}

interface Split {
  here: Entry[];
  beside: Entry[];
  /** Monuments of `here` that cover the address only through its plain number. */
  plain: ReadonlySet<string>;
}

/** The monuments that cover the asked address, and those at the same number under another letter or toevoeging. */
function split(found: ReadonlyMap<string, Facts>, asked: AskedAddress): Split {
  const here: Entry[] = [];
  const beside: Entry[] = [];
  const plain = new Set<string>();
  for (const entry of found) {
    const matches = addressesOf(entry[1]).map((a) => matchAddress(a, asked));
    if (!matches.some(Boolean)) beside.push(entry);
    else here.push(entry);
    if (matches.includes("plain") && !matches.includes("exact")) plain.add(entry[0]);
  }
  return { here: here.sort(byNumberOf), beside: beside.sort(byNumberOf), plain };
}

interface Verdict {
  rijksmonument: boolean | null;
  melding?: string;
  /** Every monument of the address has the status 'geen rijksmonument'. */
  gone?: boolean;
}

/** The answer for an address with monuments: false only when the register itself says they are not protected. */
function verdict(here: readonly (readonly [string, Facts])[], plain: ReadonlySet<string>, huisnummer: string): Verdict {
  const statuses = here.map(([n, f]) => ({ n, status: statusOf((f.get("status") ?? []).flatMap((r) => (r.a ? [r.a] : []))) }));
  const protectedOnes = statuses.filter((s) => s.status === "rijksmonument");
  if (protectedOnes.length) {
    if (protectedOnes.some((s) => !plain.has(s.n))) return { rijksmonument: true };
    const numbers = protectedOnes.map((s) => s.n).join(", ");
    return { rijksmonument: true, melding: `Monument ${numbers} is registered at number ${huisnummer} without a letter or toevoeging: the register does not say whether this unit is part of it.` };
  }
  const first = statuses[0]?.status ?? "onbekend";
  const gone = statuses.every((s) => s.status === "geen rijksmonument");
  return { rijksmonument: first === "onbekend" ? null : false, melding: NOT_PROTECTED[first] as string, ...(gone ? { gone } : {}) };
}

interface Candidate {
  nummer: string;
  naam: string | null;
  functie: string | null;
  afstandM: number;
  pagina: string;
}

interface Nearby {
  kandidaten?: Candidate[];
  /** All within the radius, also those not listed. */
  aantalKandidaten?: number;
}

/**
 * Protected monuments without a BAG address near the address: an address lookup cannot find them (Prinsengracht 263,
 * the Anne Frank House, is one).
 */
const candidatesAt = Effect.fn("rce.candidatesAt")(function* (point: Point | undefined): Effect.fn.Return<Nearby, RceError, RceServices> {
  if (!point) return {};
  const rows = yield* select(boxQuery({ zonderAdres: true }, boxAround(point, NEAR_M)), MONUMENT);
  const all = within(rows, point, NEAR_M);
  if (!all.length) return {};
  const near = all.slice(0, MAX_CANDIDATES);
  const facts = byMonument(yield* select(shortQuery(near.map(([n]) => n)), MONUMENT));
  const kandidaten = near.map(([nummer, afstandM]) => {
    const row = listRow(nummer, facts.get(nummer) ?? new Map());
    return { nummer, naam: row.naam, functie: row.functie, afstandM, pagina: row.pagina };
  });
  return { kandidaten, aantalKandidaten: all.length };
});

function candidatesNote({ kandidaten, aantalKandidaten = 0 }: Nearby): string {
  if (!kandidaten) return "";
  const which = aantalKandidaten > kandidaten.length ? `the nearest ${kandidaten.length} of ${aantalKandidaten}` : "those";
  return `Some protected monuments have no address in the register: kandidaten are ${which} within ${NEAR_M} m. Check their pages to see whether one is this building.`;
}

/** No monument covers the address: not a no, so the near ones without an address are shown. */
const unmatched = Effect.fn("rce.unmatched")(function* (doc: AddressDoc, besides: boolean): Effect.fn.Return<Verdict & Nearby, RceError, RceServices> {
  const point = pointOf(doc.centroide_ll);
  const nearby = yield* candidatesAt(point);
  const near = nearby.kandidaten ? candidatesNote(nearby) : point && !besides ? UNLIKELY : "";
  const melding = [UNREGISTERED, besides ? BESIDE : "", near, LOCAL].filter(Boolean).join(" ");
  return { rijksmonument: null, melding, ...nearby };
});

/** The monuments of the address are not protected: one without an address next door still can be. */
const withNearby = Effect.fn("rce.withNearby")(function* (doc: AddressDoc, { gone, ...answer }: Verdict): Effect.fn.Return<Verdict & Nearby, RceError, RceServices> {
  if (!gone) return answer;
  const nearby = yield* candidatesAt(pointOf(doc.centroide_ll));
  return { ...answer, melding: [answer.melding, candidatesNote(nearby)].filter(Boolean).join(" "), ...nearby };
});

const byAddress = Effect.fn("rce.byAddress")(function* (input: string, o: DetailOptions): Effect.fn.Return<unknown, RceError, RceServices> {
  const { doc, approx } = yield* findAddressDoc<AddressDoc>(PDOK_CALLER, input, "postcode,adresseerbaarobject_id,centroide_ll", PLACE_HINT);
  const { query, asked } = keys(doc);
  const at = byMonument(yield* select(addressQuery(query), MONUMENT).pipe(Effect.map((rows) => rows.filter((r) => r.nr && monumentNumber(r.nr)))));
  const { here, beside, plain } = split(at, asked);
  const numbers = [...here, ...beside].slice(0, MAX_AT_ADDRESS).map(([n]) => n);
  const full = numbers.length === 1;
  const found = byMonument(numbers.length ? yield* select(full ? detailQuery(numbers[0] as string) : shortQuery(numbers), MONUMENT) : []);
  const factsOf = (n: string): Facts => found.get(n) ?? new Map();
  /** A list row shows the address asked about, not another one of the monument. */
  const row = ([n, matched]: Entry) => {
    const [first] = addressesOf(matched);
    return { ...listRow(n, factsOf(n)), ...(first ? { adres: addressLine(first) } : {}) };
  };
  const shown = new Set(numbers);
  const show = <T>(list: Entry[], as: (e: Entry) => T): T[] => list.filter(([n]) => shown.has(n)).map(as);
  const answer = here.length
    ? yield* withNearby(doc, verdict(show(here, ([n]) => [n, factsOf(n)] as const), plain, asked.huisnummer))
    : yield* unmatched(doc, beside.length > 0);
  return {
    adres: doc.weergavenaam,
    ...(approx ? { benadering: true } : {}),
    ...answer,
    monumenten: show(here, (e) => (full ? detail(e[0], factsOf(e[0]), o) : row(e))),
    ...(beside.length ? { ookOpDitHuisnummer: show(beside, row) } : {}),
    ...(at.size > MAX_AT_ADDRESS ? { onvolledig: `only ${MAX_AT_ADDRESS} of the ${at.size} monuments at this number` } : {}),
    bron: ATTRIBUTION,
  };
});

export const monument = Effect.fn("rce.monument")(function* (input: MonumentInput): Effect.fn.Return<unknown, RceError, RceServices> {
  const { nummer, adres, ...o } = input;
  if (nummer !== undefined && adres === undefined) return yield* byNumber(nummer, o);
  if (adres !== undefined && nummer === undefined) return yield* byAddress(adres, o);
  return yield* inputError("give either nummer or adres", "nummer: 518422. adres: 'Dam 9 Amsterdam' or '1012JS 9'.");
});
