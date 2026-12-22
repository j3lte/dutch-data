/** Members, fracties, commissies, composition on a date, integrity registers. */
import { Clock, Effect, Schema } from "effect";
import { fromPure, inputError } from "../../../core/errors.ts";
import { oneOf, optBool, optStr, str } from "../../../core/schema.ts";
import { defineTool, type ToolDef } from "../../../core/tool.ts";
import type { Commissie, CommissieZetelPersoon, Fractie, FractieZetelPersoon, Persoon } from "../model.ts";
import { activeOn, BASE, clean, groupBy, isGuid, list, lower, naam, nameFilter, ND, PAGE, TTL, type ListResult, type NameParts, type Tk, type TkFn } from "../odata.ts";
import { day, dayAt, nlDate } from "../../../lib/dates.ts";
import { and, lit } from "../../../lib/odata.ts";
import { existedNote } from "../fractie-history.ts";
import { didYouMean, orResolved } from "../fracties.ts";
import { idIn, personIds } from "../persons.ts";
import { COMMITTEE, DAY_FIELD, member, party, since, top } from "../schemas.ts";
import { toV4Keys, type RowShape } from "../v4-names.ts";

const X_FRACTIE = `FractieZetelPersoon($filter=TotEnMet eq null and ${ND};$select=Functie;$expand=FractieZetel($select=Id;$expand=Fractie($select=Afkorting)))`;
const PERSOON_NAAM = "Persoon($select=Roepnaam,Tussenvoegsel,Achternaam)";

function curFractie(p?: Persoon | null): string | null {
  return p?.FractieZetelPersoon?.[0]?.FractieZetel?.Fractie?.Afkorting ?? null;
}

function sortedNames(xs: (string | null)[]): string[] {
  const out: string[] = [];
  for (const x of xs) if (x) out.push(x);
  return out.sort((a, b) => a.localeCompare(b));
}

/** Current member id → fractie afkorting (1 call, cached). */
export function fractieMap(): Tk<Map<string, string | null>> {
  return Effect.map(
    list<Persoon>("Persoon", { $filter: and(ND, "Functie eq 'Tweede Kamerlid'"), $select: "Id", $orderby: "Id", $expand: X_FRACTIE }, PAGE, TTL.fractieMap),
    ({ rows }) => {
      const m = new Map<string, string | null>();
      for (const p of rows) if (p.Id) m.set(p.Id, curFractie(p));
      return m;
    },
  );
}

const AFKORTING_HINT = "Use the exact afkorting from tk_parties (case-sensitive).";

/** The 150 current members, or those of the fractie with this afkorting. */
function currentMembers(f: string | undefined): Tk<Persoon[]> {
  return Effect.map(
    list<Persoon>(
      "Persoon",
      {
        $filter: and(
          ND,
          "Functie eq 'Tweede Kamerlid'",
          f && `FractieZetelPersoon/any(z: z/TotEnMet eq null and z/Verwijderd eq false and z/FractieZetel/Fractie/Afkorting eq ${lit(f)})`,
        ),
        $select: "Id,Roepnaam,Tussenvoegsel,Achternaam,Geslacht,Geboortedatum,Woonplaats",
        $orderby: "Achternaam,Id",
        $expand: X_FRACTIE,
      },
      PAGE,
      TTL.composition,
    ),
    (r) => r.rows,
  );
}

const members = defineTool({
  name: "tk_members",
  title: "Current Kamerleden",
  description: "The 150 current members, optionally of one fractie, with fractie, functie, geslacht, woonplaats. A past date: tk_composition.",
  parameters: Schema.Struct({ party: party() }),
  readOnly: true,
  positional: ["party"],
  handler: Effect.fn("tk.tk_members")(function* ({ party: f }) {
    const first = yield* currentMembers(f);
    const { value: rows, party: asked } = f
      ? yield* orResolved(first, {
          space: "afkorting",
          party: f,
          empty: (r) => r.length === 0,
          rerun: currentMembers,
          none: (suggestions) => inputError(`no current members for fractie "${f}"`, `${didYouMean(suggestions)}${AFKORTING_HINT}`),
        })
      : { value: first, party: f };
    if (f && !rows.length) return yield* inputError(`no current members for fractie "${asked}"`, AFKORTING_HINT);
    return rows.map((p) => ({
      id: p.Id ?? null,
      naam: naam(p),
      fractie: curFractie(p),
      functie: p.FractieZetelPersoon?.[0]?.Functie ?? null,
      geslacht: p.Geslacht ?? null,
      geboortedatum: p.Geboortedatum ?? null,
      woonplaats: p.Woonplaats ?? null,
    }));
  }),
});

function sub(nav: string, sel: string, extra = ""): string {
  return `${nav}($filter=${ND}${extra};$select=${sel})`;
}

// --details: the whole profile in the same single call (no lookup round-trip)
const PERSON_DETAILS = [
  `FractieZetelPersoon($filter=${ND};$orderby=Van desc;$select=Functie,Van,TotEnMet;$expand=FractieZetel($select=Id;$expand=Fractie($select=Afkorting)))`,
  `CommissieZetelVastPersoon($filter=${ND} and TotEnMet eq null;$select=Functie;$expand=CommissieZetel($select=Id;$expand=Commissie($select=NaamNL)))`,
  sub("PersoonContactinformatie", "Soort,Waarde"),
  sub("PersoonLoopbaan", "Functie,Werkgever,Plaats,Van,TotEnMet"),
  sub("PersoonOnderwijs", "OpleidingNL,Instelling,Plaats,Van,TotEnMet"),
  `PersoonNevenfunctie($filter=${ND} and Actief eq true;$select=Omschrijving,Soort)`,
  `PersoonReis($filter=${ND};$orderby=Van desc;$top=10;$select=Doel,Bestemming,Van,TotEnMet,BetaaldDoor)`,
  `PersoonGeschenk($filter=${ND};$orderby=Datum desc;$top=10;$select=Omschrijving,Datum)`,
].join(",");

const person = defineTool({
  name: "tk_person",
  title: "Find a person / profile",
  description: "Find current or former Kamerleden by name (max 10). details: full profile (fracties, commissies, loopbaan, " + "nevenfuncties, reizen).",
  parameters: Schema.Struct({
    name: str('Name ("van der plas") or Persoon GUID', { min: 1 }),
    details: optBool("Full profile of the best match"),
  }),
  readOnly: true,
  positional: ["name"],
  handler: Effect.fn("tk.tk_person")(function* ({ name, details }) {
    const q = name.trim();
    const filter = yield* fromPure(() => and(ND, isGuid(q) ? `Id eq ${q}` : nameFilter(q)));
    const { rows } = yield* list<Persoon>(
      "Persoon",
      {
        $filter: filter,
        $select: "Id,Roepnaam,Tussenvoegsel,Achternaam,Initialen,Functie,Geboortedatum,Geboorteplaats,Woonplaats",
        $orderby: "Functie desc,Achternaam,Id",
        $expand: details ? PERSON_DETAILS : X_FRACTIE,
      },
      details ? 2 : 10,
    );
    if (!rows.length) return yield* inputError(`no person matches "${name}"`, 'Try only the achternaam, e.g. "plas"; accents matter (Yeşilgöz).');
    if (!details) return rows.map((p) => ({ id: p.Id ?? null, naam: naam(p), functie: p.Functie ?? null, fractie: curFractie(p) }));
    return { ...profile(rows[0] as Persoon), let_op: rows.length > 1 ? "meerdere matches; verfijn de naam" : undefined };
  }),
});

/** The profile lists are upstream rows passed through: their output keys stay the v4 names (OpleidingNl, VergoedingSoort …). */
function v4Rows(rows: readonly unknown[] | undefined, entity: string): unknown {
  const shape: RowShape = { entity };
  return toV4Keys(clean(rows ?? []), shape);
}

/** The full profile of one person (tk_person details). */
function profile(p: Persoon): Record<string, unknown> {
  const geboren: string[] = [];
  if (p.Geboortedatum) geboren.push(p.Geboortedatum);
  if (p.Geboorteplaats) geboren.push(p.Geboorteplaats);
  return {
    id: p.Id ?? null,
    naam: naam(p),
    initialen: p.Initialen ?? null,
    functie: p.Functie ?? null,
    geboren: geboren.join(", "),
    woonplaats: p.Woonplaats ?? null,
    foto: `${BASE}/Persoon/${p.Id}/resource`,
    fracties: (p.FractieZetelPersoon ?? []).map((z) => ({
      fractie: z.FractieZetel?.Fractie?.Afkorting ?? null,
      functie: z.Functie ?? null,
      van: day(z.Van),
      tot: day(z.TotEnMet),
    })),
    commissies: (p.CommissieZetelVastPersoon ?? []).map((z) => ({ commissie: z.CommissieZetel?.Commissie?.NaamNL ?? null, functie: z.Functie ?? null })),
    contact: v4Rows(p.PersoonContactinformatie, "PersoonContactInformatie"),
    loopbaan: v4Rows(p.PersoonLoopbaan, "PersoonLoopbaan"),
    onderwijs: v4Rows(p.PersoonOnderwijs, "PersoonOnderwijs"),
    nevenfuncties: v4Rows(p.PersoonNevenfunctie, "PersoonNevenfunctie"),
    reizen: v4Rows(p.PersoonReis, "PersoonReis"),
    geschenken: v4Rows(p.PersoonGeschenk, "PersoonGeschenk"),
  };
}

const parties = defineTool({
  name: "tk_parties",
  title: "Fracties and seats",
  description: "Fracties with seats, most first; afkorting is the exact `party` value other tools take. Seats change after splits: " + "always query.",
  parameters: Schema.Struct({
    includeMembers: optBool("Add voorzitter and member names"),
    includeInactive: optBool("Include historical fracties"),
  }),
  readOnly: true,
  handler: Effect.fn("tk.tk_parties")(function* ({ includeMembers, includeInactive }) {
    const { rows } = yield* list<Fractie>(
      "Fractie",
      {
        $filter: includeInactive ? ND : and(ND, "DatumInactief eq null"),
        $select: "Id,Afkorting,NaamNL,AantalZetels,DatumActief,DatumInactief",
        $orderby: "AantalZetels desc,Afkorting,Id",
        $expand: includeMembers
          ? `FractieZetel($filter=${ND};$select=Id;$expand=FractieZetelPersoon($filter=${ND} and TotEnMet eq null;$select=Functie;$expand=${PERSOON_NAAM}))`
          : undefined,
      },
      includeInactive ? Number.POSITIVE_INFINITY : PAGE,
      TTL.composition,
    );
    return rows.map((f) => {
      const row = {
        id: f.Id ?? null,
        afkorting: f.Afkorting ?? null,
        naam: f.NaamNL ?? null,
        zetels: f.AantalZetels ?? null,
        actief: day(f.DatumActief),
        inactief: day(f.DatumInactief),
      };
      if (!includeMembers) return row;
      const leden: FractieZetelPersoon[] = [];
      for (const z of f.FractieZetel ?? []) for (const l of z.FractieZetelPersoon ?? []) leden.push(l);
      let voorzitter: string | null = null;
      for (const l of leden) if (l.Functie === "Fractievoorzitter") voorzitter = naam(l.Persoon);
      return { ...row, voorzitter, leden: sortedNames(leden.map((l) => naam(l.Persoon))) };
    });
  }),
});

const committees = defineTool({
  name: "tk_committees",
  title: "Commissies and their members",
  description: "Active Kamercommissies; with committee or includeMembers also leden and plaatsvervangers with fractie. On a past " + "date: tk_composition.",
  parameters: Schema.Struct({
    committee: optStr(COMMITTEE, { min: 1 }),
    includeMembers: optBool("Add members of every commissie"),
  }),
  readOnly: true,
  positional: ["committee"],
  handler: Effect.fn("tk.tk_committees")(function* ({ committee: q, includeMembers }) {
    const detail = Boolean(q) || Boolean(includeMembers);
    const persoon = "Persoon($select=Id,Roepnaam,Tussenvoegsel,Achternaam)";
    // $expand depth max is 5 → member→fractie comes from a parallel second call
    const [fm, { rows }] = yield* Effect.all(
      [
        detail ? fractieMap() : Effect.succeed(new Map<string, string | null>()),
        list<Commissie>(
          "Commissie",
          {
            $filter: and(ND, "DatumInactief eq null", "NaamNL ne null", q && `(Afkorting eq ${lit(q)} or contains(tolower(NaamNL),${lower(q)}))`),
            $select: "Id,Afkorting,NaamNL,Soort",
            $orderby: "NaamNL,Id",
            $expand: detail
              ? `CommissieZetel($filter=${ND};$select=Id;$orderby=Id;$expand=` +
                `CommissieZetelVastPersoon($filter=${ND} and TotEnMet eq null;$select=Functie;$expand=${persoon}),` +
                `CommissieZetelVervangerPersoon($filter=${ND} and TotEnMet eq null;$select=Functie;$expand=${persoon}))`
              : undefined,
          },
          PAGE,
          TTL.composition,
        ),
      ],
      { concurrency: "unbounded" },
    );
    if (q && !rows.length) return yield* inputError(`no active commissie matches "${q}"`, "List all commissies with tk_committees without arguments.");
    function seats(
      c: Commissie,
      k: "CommissieZetelVastPersoon" | "CommissieZetelVervangerPersoon",
    ): { naam: string | null; fractie: string | null; functie: string | null }[] {
      const out: { naam: string | null; fractie: string | null; functie: string | null }[] = [];
      for (const z of c.CommissieZetel ?? [])
        for (const x of (z[k] ?? []) as CommissieZetelPersoon[])
          out.push({ naam: naam(x.Persoon), fractie: (x.Persoon?.Id && fm.get(x.Persoon.Id)) || null, functie: x.Functie ?? null });
      return out;
    }
    const out = [];
    for (const c of rows) {
      const row = { id: c.Id ?? null, afkorting: c.Afkorting ?? null, naam: c.NaamNL ?? null, soort: c.Soort ?? null };
      if (!detail) {
        out.push(row);
        continue;
      }
      const leden = seats(c, "CommissieZetelVastPersoon");
      const plaatsvervangers = seats(c, "CommissieZetelVervangerPersoon");
      if (leden.length + plaatsvervangers.length > 0) out.push({ ...row, leden, plaatsvervangers });
    }
    return out;
  }),
});

interface FractieTally {
  fractie: string | null;
  naam: string | null;
  zetels: number;
  voorzitter: string | null;
  leden: (string | null)[];
}

const composition = defineTool({
  name: "tk_composition",
  title: "Composition on a date",
  description: "Seats per fractie (with fractievoorzitter) on a past date, or one fractie's or commissie's members then. Today: " + "tk_members / tk_parties.",
  parameters: Schema.Struct({
    date: optStr("YYYY-MM-DD; default today", DAY_FIELD),
    party: optStr("Fractie afkorting or name part", { min: 1 }),
    committee: optStr(COMMITTEE, { min: 1 }),
    includeMembers: optBool("Member names for every fractie"),
  }),
  readOnly: true,
  positional: ["date"],
  handler: Effect.fn("tk.tk_composition")(function* ({ date, party: f, committee: c, includeMembers }) {
    const now = dayAt(yield* Clock.currentTimeMillis);
    const d = date ?? now;
    const ttl = d < now ? TTL.compositionPast : TTL.composition;
    if (c) return { datum: d, commissies: yield* committeeOn(d, c, f, ttl) };
    const found = f ? yield* partySeats(f, yield* seatsOn(d, f, ttl), (name) => seatsOn(d, name, ttl)) : undefined;
    const { rows } = found ? found.value : yield* seatsOn(d, undefined, ttl);
    // a known fractie without seats that day: say when it had them
    const let_op = found && !rows.length ? yield* Effect.orElseSucceed(existedNote(found.party, d), () => undefined) : undefined;
    return { datum: d, zetels: rows.length, let_op, fracties: seatsPerFractie(rows, Boolean(f) || Boolean(includeMembers)) };
  }),
});

/** The seats held on day d, all of them or those of a fractie by afkorting or name part. */
function seatsOn(d: string, f: string | undefined, ttl: number): Tk<ListResult<FractieZetelPersoon>> {
  return list<FractieZetelPersoon>(
    "FractieZetelPersoon",
    {
      $filter: and(ND, activeOn(d), f && `(FractieZetel/Fractie/Afkorting eq ${lit(f)} or contains(tolower(FractieZetel/Fractie/NaamNL),${lower(f)}))`),
      $select: "Functie,Persoon_Id",
      $orderby: "Id",
      $expand: `${PERSOON_NAAM},FractieZetel($select=Id;$expand=Fractie($select=Afkorting,NaamNL))`,
    },
    Number.POSITIVE_INFINITY,
    ttl,
  );
}

/** `first`, or when it has no seats the seats under the name `f` resolves to, as the other tools resolve it. */
function partySeats(
  f: string,
  first: ListResult<FractieZetelPersoon>,
  rerun: (name: string) => Tk<ListResult<FractieZetelPersoon>>,
): Tk<{ value: ListResult<FractieZetelPersoon>; party: string }> {
  return orResolved(first, { space: "afkorting", party: f, empty: (r) => r.rows.length === 0, rerun });
}

/** The same choice as the server filter of seatsOn, over rows already read. */
function seatsOf(rows: readonly FractieZetelPersoon[], f: string): ListResult<FractieZetelPersoon> {
  const n = f.toLowerCase();
  return {
    rows: rows.filter((r) => {
      const fr = r.FractieZetel?.Fractie;
      return fr?.Afkorting?.toLowerCase() === n || Boolean(fr?.NaamNL?.toLowerCase().includes(n));
    }),
  };
}

type CommissieLid = { naam: string | null; fractie: string | null; functie: string | null };

/** The Persoon ids of a fractie's seats among all of a day's; undefined without a fractie (everyone). */
const fractieMembers = Effect.fn("tk.fractieMembers")(function* (all: readonly FractieZetelPersoon[], f: string | undefined): TkFn<Set<string | null | undefined> | undefined> {
  if (!f) return undefined;
  const { rows } = (yield* partySeats(f, seatsOf(all, f), (name) => Effect.succeed(seatsOf(all, name)))).value;
  return new Set(rows.map((r) => r.Persoon_Id));
});

/**
 * Members of the commissie(s) matching `c` on day d, with the fractie each sat in that day; with `f` that fractie's
 * only. All seats are read for the fractie labels, the fractie narrows the members.
 */
const committeeOn = Effect.fn("tk.committeeOn")(function* (d: string, c: string, f: string | undefined, ttl: number): TkFn<Record<string, CommissieLid[]>> {
  const [z, com] = yield* Effect.all(
    [
      seatsOn(d, undefined, ttl),
      list<CommissieZetelPersoon>(
        "CommissieZetelVastPersoon",
        {
          $filter: and(
            ND,
            activeOn(d),
            `(CommissieZetel/Commissie/Afkorting eq ${lit(c)} or contains(tolower(CommissieZetel/Commissie/NaamNL),${lower(c)}))`,
          ),
          $select: "Functie,Persoon_Id",
          $orderby: "Id",
          $expand: `${PERSOON_NAAM},CommissieZetel($select=Id;$expand=Commissie($select=NaamNL))`,
        },
        Number.POSITIVE_INFINITY,
        ttl,
      ),
    ],
    { concurrency: "unbounded" },
  );
  if (!com.rows.length) return yield* inputError(`no commissie "${c}" with members on ${d}`, "Check the name with tk_committees.");
  const fr = new Map<string, string | null>();
  for (const r of z.rows) if (r.Persoon_Id) fr.set(r.Persoon_Id, r.FractieZetel?.Fractie?.Afkorting ?? null);
  const own = yield* fractieMembers(z.rows, f);
  const byCom: Record<string, CommissieLid[]> = {};
  for (const r of com.rows) {
    const key = r.CommissieZetel?.Commissie?.NaamNL ?? "?";
    const members = (byCom[key] ??= []);
    if (own && !own.has(r.Persoon_Id)) continue;
    members.push({ naam: naam(r.Persoon), fractie: (r.Persoon_Id && fr.get(r.Persoon_Id)) || null, functie: r.Functie ?? null });
  }
  return byCom;
});

/** Seats per fractie (most first) with fractievoorzitter, and the sorted member names when asked. */
function seatsPerFractie(rows: readonly FractieZetelPersoon[], withLeden: boolean): Record<string, unknown>[] {
  const per = new Map<string, FractieTally>();
  for (const r of rows) {
    const fr = r.FractieZetel?.Fractie;
    const key = fr?.Afkorting ?? "?";
    let e = per.get(key);
    if (!e) {
      e = { fractie: fr?.Afkorting ?? null, naam: fr?.NaamNL ?? null, zetels: 0, voorzitter: null, leden: [] };
      per.set(key, e);
    }
    e.zetels++;
    e.leden.push(naam(r.Persoon));
    if (r.Functie === "Fractievoorzitter") e.voorzitter = naam(r.Persoon);
  }
  return [...per.values()]
    .sort((a, b) => b.zetels - a.zetels)
    .map((e) => {
      const row = { fractie: e.fractie, naam: e.naam, zetels: e.zetels, voorzitter: e.voorzitter };
      return withLeden ? { ...row, leden: sortedNames(e.leden) } : row;
    });
}

const REGISTERS = ["nevenfuncties", "reizen", "geschenken"] as const;

const register = defineTool({
  name: "tk_register",
  title: "Nevenfuncties, reizen, geschenken",
  description: "Integrity registers: nevenfuncties (no member: members ranked by count; with member: with inkomsten), reizen, " + "geschenken (newest first).",
  parameters: Schema.Struct({
    register: oneOf("Which register", REGISTERS),
    member: member(),
    since,
    top: top(),
  }),
  readOnly: true,
  positional: ["register"],
  handler: Effect.fn("tk.tk_register")(function* ({ register: kind, member: lid, since: s, top: n }) {
    const ids = lid ? yield* personIds(lid) : undefined;
    if (kind !== "nevenfuncties") return yield* travelsOrGifts(kind === "reizen", ids, s, n);
    return ids ? yield* nevenfuncties(ids) : yield* nevenfunctieRanking(n);
  }),
});

const CURRENT_MEMBER = "Persoon/Functie eq 'Tweede Kamerlid'";

/** Current members ranked by their number of active nevenfuncties. */
function nevenfunctieRanking(n: number): Tk<Record<string, unknown>[]> {
  return Effect.map(
    groupBy<{ Persoon?: NameParts; n: number }>("PersoonNevenfunctie", "Persoon/Roepnaam,Persoon/Tussenvoegsel,Persoon/Achternaam", {
      filter: and(ND, "Actief eq true", CURRENT_MEMBER),
      orderby: "n desc",
      top: n,
    }),
    ({ rows }) => rows.map((x) => ({ lid: naam(x.Persoon), actieveNevenfuncties: x.n })),
  );
}

interface Nevenfunctie {
  Omschrijving?: string | null;
  Van?: string | null;
  Soort?: string | null;
  Persoon?: NameParts | null;
  PersoonNevenfunctieInkomsten?: unknown[];
}

/** The active nevenfuncties of the persons `ids`, with their inkomsten. */
function nevenfuncties(ids: readonly string[]): Tk<Record<string, unknown>[]> {
  return Effect.map(
    list<Nevenfunctie>(
      "PersoonNevenfunctie",
      {
        $filter: and(ND, "Actief eq true", idIn("Persoon_Id", ids)),
        $orderby: "Id",
        $select: "Omschrijving,Van,Soort",
        $expand: `${PERSOON_NAAM},PersoonNevenfunctieInkomsten($filter=${ND};$select=Jaar,Bedrag,Frequentie)`,
      },
      PAGE,
    ),
    ({ rows }) =>
      rows.map((r) => ({
        lid: naam(r.Persoon),
        omschrijving: r.Omschrijving ?? null,
        sinds: r.Van ?? null,
        vergoeding: r.Soort ?? null,
        inkomsten: r.PersoonNevenfunctieInkomsten?.length ? clean(r.PersoonNevenfunctieInkomsten) : null,
      })),
  );
}

/** Reizen or geschenken, newest first, of the persons `ids` or of all current members. */
function travelsOrGifts(reis: boolean, ids: readonly string[] | undefined, s: string | undefined, n: number): Tk<Record<string, unknown>> {
  return Effect.map(
    list<Record<string, unknown> & { Persoon?: NameParts | null; Datum?: string | null }>(
      reis ? "PersoonReis" : "PersoonGeschenk",
      {
        // PersoonReis.Van is an ISO date *string*; PersoonGeschenk.Datum a DateTimeOffset
        $filter: and(ND, ids ? idIn("Persoon_Id", ids) : CURRENT_MEMBER, s && (reis ? `Van ge ${lit(s)}` : `Datum ge ${nlDate(s)}`)),
        $count: "true",
        $orderby: reis ? "Van desc,Id desc" : "Datum desc,Id desc",
        $select: reis ? "Doel,Bestemming,Van,TotEnMet,BetaaldDoor" : "Omschrijving,Datum",
        $expand: PERSOON_NAAM,
      },
      n,
    ),
    ({ rows, count: c }) => ({
      totaal: c ?? rows.length,
      getoond: rows.length,
      items: rows.map(({ Persoon, Datum, ...r }) => (reis ? { lid: naam(Persoon), ...r } : { lid: naam(Persoon), ...r, datum: day(Datum) })),
    }),
  );
}

export const peopleTools: ToolDef[] = [members, person, parties, committees, composition, register];
