/**
 * rijksfin_instruments: realised payments by instrument (subsidies, bijdragen, bekostiging, leningen, garanties) per
 * ontvanger, regeling, hoofdstuk or artikel, in whole euros.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { norm } from "../../lib/text.ts";
import { budgetRows, availableYears, instrumentsWindow, receiverKinds, receiverUrl, windowUrl, type InstrumentKind, type Lijst, type RfError, type Soort, type Window, type WindowRequest } from "./client.ts";
import { isChapterCode } from "./chapters.ts";
import { looksLikePerson } from "./privacy.ts";

export const EENHEID = "€ (hele euro's), realisatie";
const MIN_LIMIT = 25;
const HEADROOM = 25;
/** A zoek fetches this many matches, so most searches see every match (the totals are only given then). */
const ZOEK_LIMIT = 200;
const CANDIDATES = 10;

const SOORT_OF_LIJST: Record<Lijst, Soort> = { ontvangers: "ontvanger", regelingen: "regeling", hoofdstukken: "hoofdstuk", artikelen: "artikel" };
const LIJST_OF_SOORT: Record<Soort, Lijst> = { ontvanger: "ontvangers", regeling: "regelingen", hoofdstuk: "hoofdstukken", artikel: "artikelen" };
const FILTER_KEYS = ["ontvanger", "regeling", "hoofdstuk", "artikel"] as const;

export interface InstrumentsInput {
  jaar: number;
  lijst?: Lijst | undefined;
  ontvanger?: string | undefined;
  regeling?: string | undefined;
  hoofdstuk?: string | undefined;
  artikel?: string | undefined;
  zoek?: string | undefined;
  sorteer: "bedrag" | "naam";
  top: number;
}

export interface Plan {
  jaar: number;
  lijst: Lijst;
  filter: { soort: Soort; naam: string } | undefined;
  zoek: string | undefined;
  sort: string;
  top: number;
}

const REFUSED = "Rijksfinanciën-ontvangers worden niet op persoonsnaam opgezocht";

/** Validation of the combination of parameters; throws ToolInputError. */
export function plan(i: InstrumentsInput): Plan {
  const given = FILTER_KEYS.filter((k) => i[k] !== undefined);
  if (given.length > 1) throw inputError(`give at most one of ${FILTER_KEYS.join(", ")}`, `You gave ${given.join(" and ")}.`);
  const soort = given[0];
  const filter = soort === undefined ? undefined : { soort, naam: (i[soort] as string).trim() };
  const lijst = i.lijst ?? (soort === "ontvanger" ? "regelingen" : "ontvangers");
  if (soort !== undefined && SOORT_OF_LIJST[lijst] === soort) throw inputError(`lijst ${lijst} cannot be listed for a ${soort} filter`, `Pick another lijst: ${Object.values(LIJST_OF_SOORT).filter((l) => l !== lijst).join(", ")}.`);
  if (filter !== undefined && i.zoek !== undefined) throw inputError("zoek cannot be combined with a filter", "Use zoek on a list, or a filter for one name, not both.");
  if (filter?.soort === "ontvanger" && looksLikePerson(filter.naam)) throw inputError(REFUSED, "An organisation whose name looks like a person's is refused too: list the ontvangers of a regeling or hoofdstuk instead.");
  if (i.zoek !== undefined && lijst === "ontvangers" && looksLikePerson(i.zoek)) throw inputError(REFUSED, "Search one distinctive word of an organisation's name, or list a regeling's ontvangers.");
  return { jaar: i.jaar, lijst, filter, zoek: i.zoek, sort: i.sorteer === "naam" ? "name_string asc" : "amount desc", top: i.top };
}

function limitFor(p: Plan): number {
  return p.zoek === undefined ? Math.max(MIN_LIMIT, p.top + HEADROOM) : ZOEK_LIMIT;
}

function listRequest(p: Plan, lijst: Lijst, search: string | undefined, limit: number): WindowRequest {
  return { kind: "list", lijst, jaar: p.jaar, search, sort: p.sort, limit };
}

/** The v2 request of a plan; `referrerId` is the resolved lower-case id for a drill-down. */
function request(p: Plan, referrerId: string | undefined): WindowRequest {
  if (p.filter === undefined || referrerId === undefined) return listRequest(p, p.lijst, p.zoek, limitFor(p));
  return { kind: "drill", referrer: p.filter.soort, referrerId, type: SOORT_OF_LIJST[p.lijst], jaar: p.jaar, sort: p.sort, limit: limitFor(p) };
}

function listed(names: readonly string[]): string {
  return names.slice(0, CANDIDATES).join("; ");
}

/** Names of a list for a hint; masked (person-like) names are left out. */
function namesOf(w: Window | null): string[] {
  return (w?.rows ?? []).flatMap((r) => (r.naam === null ? [] : [r.naam]));
}

const candidates = Effect.fn("rijksfin.candidates")(function* (p: Plan, soort: Soort, naam: string): Effect.fn.Return<string[], RfError, Upstream | Cache> {
  const w = yield* instrumentsWindow({ kind: "list", lijst: LIJST_OF_SOORT[soort], jaar: p.jaar, search: naam, sort: "amount desc", limit: MIN_LIMIT });
  return namesOf(w);
});

/** The name of a hoofdstuk code in `jaar`, from the budget tables (OWB, else JV). */
const chapterNameOfCode = Effect.fn("rijksfin.chapterName")(function* (jaar: number, code: string): Effect.fn.Return<string, RfError | ToolInputError, Upstream | Cache> {
  const upper = code.toUpperCase();
  const rows = (yield* budgetRows(jaar, "OWB", upper)) ?? (yield* budgetRows(jaar, "JV", upper));
  const naam = rows?.[0]?.hoofdstuk;
  if (!naam) return yield* Effect.fail(inputError(`no hoofdstuk with code "${code}" in ${jaar}`, "Use rijksfin_budget (niveau hoofdstuk) for the codes, or give the name."));
  return naam;
});

/** A hoofdstuk name (or a part of one) as the v2 list spells it; throws ToolInputError with the names. */
export function matchChapter(input: string, names: readonly string[]): string {
  const q = norm(input);
  const exact = names.filter((n) => norm(n) === q);
  const part = exact.length ? exact : names.filter((n) => norm(n).includes(q));
  if (part.length === 1) return part[0] as string;
  throw inputError(part.length ? `"${input}" matches several hoofdstukken` : `no hoofdstuk "${input}" with instrument data`, `Hoofdstukken: ${listed(part.length ? part : names)}`);
}

const resolveChapterId = Effect.fn("rijksfin.chapterId")(function* (p: Plan, input: string): Effect.fn.Return<string, RfError | ToolInputError, Upstream | Cache> {
  const name = isChapterCode(input) ? yield* chapterNameOfCode(p.jaar, input) : input;
  const all = yield* instrumentsWindow({ kind: "list", lijst: "hoofdstukken", jaar: p.jaar, sort: "amount desc", limit: ZOEK_LIMIT });
  return (yield* fromPure(() => matchChapter(name, namesOf(all)))).toLowerCase();
});

export interface Shown {
  rows: { naam: string; bedrag: number }[];
  consumed: number;
  hidden: number;
  hiddenBedrag: number;
}

/** The rows to show (at most `top`, masked ones skipped) and what was hidden on the way. */
export function present(w: Window, top: number, wholeWindow: boolean): Shown {
  const out: Shown = { rows: [], consumed: 0, hidden: 0, hiddenBedrag: 0 };
  for (const r of w.rows) {
    if (out.rows.length >= top && !wholeWindow) break;
    out.consumed++;
    if (r.naam === null) {
      out.hidden++;
      out.hiddenBedrag += r.bedrag;
    } else if (out.rows.length < top) out.rows.push({ naam: r.naam, bedrag: r.bedrag });
  }
  return out;
}

const NOTE_NAMES = "namen zijn door de bron op ongeveer 40 tekens afgekapt; één afgekapte naam kan meerdere ontvangers dekken";
const NOTE_PRIVACY = "namen die op een persoon lijken worden niet getoond";
const NOTE_PARTIAL = "totaal en aantal ontbreken: niet alle treffers zijn gelezen of een deel valt onder de verborgen namen";

/** Totals of a name search are only given when every match was read and none hidden: otherwise they would show an amount for a name. */
function strictTotals(w: Window, hidden: number): Record<string, number> {
  return hidden === 0 && w.totalResults <= w.rows.length ? { totaal: w.total, aantal: w.totalResults } : {};
}

export function shape(p: Plan, w: Window, urls: string[]): Record<string, unknown> {
  const strict = p.zoek !== undefined && p.lijst === "ontvangers";
  const s = present(w, p.top, strict);
  const notes = [NOTE_NAMES];
  if (s.hidden > 0) notes.push(NOTE_PRIVACY);
  const totals = strict ? strictTotals(w, s.hidden) : { totaal: w.total, aantal: w.totalResults };
  if (strict && !("totaal" in totals)) notes.push(NOTE_PARTIAL);
  const meer = strict ? 0 : Math.max(0, w.totalResults - s.consumed);
  return {
    bron: urls,
    jaar: p.jaar,
    eenheid: EENHEID,
    lijst: p.lijst,
    ...(p.filter ? { filter: p.filter } : {}),
    ...totals,
    rijen: s.rows,
    ...(meer > 0 ? { meer } : {}),
    // with a name search an amount next to the count would give one name's amount
    ...(s.hidden > 0 ? { nietGetoond: strict ? { aantal: s.hidden } : { aantal: s.hidden, bedrag: s.hiddenBedrag } } : {}),
    notes,
  };
}

const kindsOf = Effect.fn("rijksfin.kinds")(function* (p: Plan, id: string): Effect.fn.Return<{ kinds: InstrumentKind[]; note?: string }, never, Upstream | Cache> {
  return yield* receiverKinds(p.jaar, id).pipe(
    Effect.map((kinds) => ({ kinds })),
    Effect.catch(() => Effect.succeed({ kinds: [], note: "perInstrument not available right now (the instrument split did not answer)" })),
  );
});

export const rijksfinInstruments = Effect.fn("rijksfin.instruments")(function* (input: InstrumentsInput): Effect.fn.Return<Record<string, unknown>, RfError | ToolInputError, Upstream | Cache> {
  const p = yield* fromPure(() => plan(input));
  const years = yield* availableYears();
  if (!years.includes(p.jaar)) return yield* Effect.fail(inputError(`no instrument data for ${p.jaar}`, `Years ${years[0]}-${years[years.length - 1]} are available.`));
  const id = p.filter === undefined ? undefined : p.filter.soort === "hoofdstuk" ? yield* resolveChapterId(p, p.filter.naam) : p.filter.naam.toLowerCase();
  const req = request(p, id);
  const w = yield* instrumentsWindow(req);
  if (w === null || (p.filter !== undefined && w.totalResults === 0)) {
    const f = p.filter as NonNullable<Plan["filter"]>;
    const near = yield* candidates(p, f.soort, f.naam);
    return yield* Effect.fail(inputError(`no ${f.soort} named "${f.naam}" in ${p.jaar}`, near.length ? `Did you mean: ${listed(near)}. Names are exact (lower case ok).` : "Search a part of the name with zoek on the list."));
  }
  const out = shape(p, w, [windowUrl(req)]);
  if (p.filter?.soort !== "ontvanger" || id === undefined) return out;
  const split = yield* kindsOf(p, id);
  return { ...out, bron: [...(out.bron as string[]), receiverUrl(p.jaar, id)], perInstrument: split.kinds, notes: [...(out.notes as string[]), ...(split.note ? [split.note] : [])] };
});
