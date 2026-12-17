/** Motions, votes and vote analyses. Every narrowing is pushed to the server; analyses are one pass + Map joins. */
import { z } from "zod";
import { ToolInputError } from "../../../errors.ts";
import { defineTool, type ToolDef } from "../../types.ts";
import {
  agreementMatrix,
  countBy,
  dissenters,
  fractiePositions,
  fractieStanden,
  matrixTable,
  mergeHoofdelijk,
  successRows,
  tally,
  zaakSummary,
  type ActorCount,
  type DerivedVotes,
  type MatrixBesluit,
  type Positie,
} from "../analysis.ts";
import { isDocumentNummer, isZaakNummer, kamerstukClause, parseKamerstuk } from "../documents.ts";
import type { Activiteit, Besluit, Zaak } from "../model.ts";
import { count, dateRange, groupBy, list, listChunked, lower, ND, trim, TTL, votesTtl } from "../odata.ts";
import { idIn, personIds } from "../persons.ts";
import { addDays, day, nlDate, today } from "../../../lib/dates.ts";
import { share } from "../../../lib/numbers.ts";
import { and, lit } from "../../../lib/odata.ts";
import { dayField, member, ONDERWERP, OUTCOMES, party, since, top, until } from "../schemas.ts";

/** Fractie-level vote rows only (handopsteken); hoofdelijk rows have Persoon_Id set. */
const FRACTIE_STEM = `${ND} and Persoon_Id eq null`;
const STEM_DATUM = "Besluit/Agendapunt/Activiteit/Datum";
const BESLUIT_DATUM = "Agendapunt/Activiteit/Datum";
/** The vote day of a Besluit (single-valued chain, depth 2 below the Besluit). */
const X_BESLUIT_DATUM = "Agendapunt($select=Id;$expand=Activiteit($select=Datum))";
/** tk_votes reads every besluit of the range (for perUitslag/perSoort): a year has ~5 000–7 000. */
const MAX_VOTE_BESLUITEN = 5000;
/** tk_agreement_matrix reads handopsteken besluiten only (~4 500–5 700 a year) with ≈17 small rows each. */
const MAX_MATRIX_BESLUITEN = 8000;

/** A zaak's vote besluiten in vote order (a zaak can be voted on, aangehouden, voted again). */
function xStemmen(perPersoon = false): string {
  return (
    `Besluit($filter=${ND} and startswith(BesluitSoort,'Stemmen');$orderby=${BESLUIT_DATUM};` +
    `$select=Id,BesluitSoort,BesluitTekst,StemmingsSoort;$expand=${X_BESLUIT_DATUM},` +
    `Stemming($filter=${ND};$select=Soort,ActorNaam,ActorFractie,FractieGrootte,Vergissing${perPersoon ? ",Persoon_Id" : ""}))`
  );
}
const X_ZAAK_BASE =
  `ZaakActor($filter=${ND};$select=ActorNaam,ActorFractie,Relatie),` +
  `Kamerstukdossier($filter=${ND};$select=Nummer,Toevoeging),Document($filter=${ND};$select=DocumentNummer,Soort,Volgnummer)`;

const outcomeField = z
  .enum(OUTCOMES)
  .optional()
  .describe("Vote outcome");

/** Refuse a download of more besluiten than a tool should page through; one cheap $count request decides. */
async function assertBesluitCount(filter: string, max: number, s: string, u: string, hint: string): Promise<void> {
  const n = await count("Besluit", filter, votesTtl(u));
  if (n > max) throw new ToolInputError(`${n} besluiten from ${s} to ${u}: more than this tool reads at once (max ${max})`, hint);
}

const handRaiseOnly = z
  .boolean()
  .optional()
  .describe("Skip hoofdelijke stemmingen");

/**
 * Hoofdelijke stemmingen have one row per member and no fractie rows: turn each into fractie positions.
 * One paged Besluit query (~50 besluiten a year, ≤ 150 rows each), cached per range.
 */
async function hoofdelijkAlsFractie(s: string, u?: string): Promise<DerivedVotes> {
  const { rows } = await list<Besluit>(
    "Besluit",
    {
      $filter: and(ND, "StemmingsSoort eq 'Hoofdelijk'", ...dateRange(BESLUIT_DATUM, s, u)),
      $select: "Id,BesluitSoort",
      $expand: `Stemming($filter=${ND};$select=ActorFractie,Soort)`,
    },
    Number.POSITIVE_INFINITY,
    votesTtl(u ?? today()),
  );
  return fractiePositions(rows);
}

const motions = defineTool({
  name: "tk_motions",
  title: "Moties / amendementen with outcome",
  description:
    "Moties (or other zaak kinds) newest first, by period, indiener, onderwerp word and outcome, with their votes. One " +
    "vote in full: tk_vote.",
  inputSchema: z.object({
    kind: z.string().min(1).default("Motie").describe('Zaak.Soort, exact, e.g. "Amendement"'),
    since,
    until,
    party: party.describe("Eerste indiener's fractie afkorting (as in tk_parties)"),
    member: member("Indiener or medeindiener"),
    query: z.string().min(1).optional().describe(ONDERWERP),
    outcome: outcomeField,
    top: top(),
  }),
  readOnly: true,
  async handler(o) {
    const ids = o.member ? await personIds(o.member) : undefined;
    const { rows, count: c } = await list<Zaak>(
      "Zaak",
      {
        $filter: and(
          ND,
          `Soort eq ${lit(o.kind)}`,
          ...dateRange("GestartOp", o.since, o.until),
          o.party && `ZaakActor/any(a: a/Relatie eq 'Indiener' and a/ActorFractie eq ${lit(o.party)})`,
          ids && `ZaakActor/any(a: (a/Relatie eq 'Indiener' or a/Relatie eq 'Medeindiener') and ${idIn("a/Persoon_Id", ids)})`,
          o.query && `contains(tolower(Onderwerp),${lower(o.query)})`,
          o.outcome && `Besluit/any(b: b/Verwijderd eq false and b/BesluitSoort eq ${lit(`Stemmen - ${o.outcome}`)})`,
        ),
        $orderby: "GestartOp desc,Nummer desc",
        $count: "true",
        $select: "Id,Nummer,Soort,Onderwerp,GestartOp",
        $expand: `${X_ZAAK_BASE},${xStemmen()}`,
      },
      o.top,
    );
    return { totaal: c ?? rows.length, getoond: rows.length, items: rows.map((z) => zaakSummary(z)) };
  },
});

/** Zaak filter for a vote reference: 2026Z…, 2026D… or a kamerstuk. */
export function voteFilter(q: string): string {
  if (isZaakNummer(q)) return `Nummer eq ${lit(q.toUpperCase())}`;
  if (isDocumentNummer(q)) return `Document/any(d: d/DocumentNummer eq ${lit(q.toUpperCase())})`;
  const ks = parseKamerstuk(q);
  if (ks) return `${kamerstukClause(ks)} and Document/any(d: d/Volgnummer eq ${ks.volgnummer} and d/Verwijderd eq false)`;
  throw new ToolInputError(`can't parse vote reference "${q}"`, 'Use a zaak number (2026Z26558), document number (2026D61434) or kamerstuk ("37020-XIV nr 87").');
}

const vote = defineTool({
  name: "tk_vote",
  title: "One vote in detail",
  description:
    "Every vote on one motie/amendement/wetsvoorstel, oldest first: uitslag, seats and fracties per side; hoofdelijk: " +
    "each member's vote.",
  inputSchema: z.object({
    reference: z.string().min(1).describe('Zaak (2026Z26558), document (2026D61434) or kamerstuk ("37020-XIV nr 87")'),
  }),
  readOnly: true,
  positional: ["reference"],
  async handler({ reference }) {
    const { rows } = await list<Zaak>(
      "Zaak",
      { $filter: and(ND, voteFilter(reference.trim())), $select: "Id,Nummer,Soort,Onderwerp,GestartOp", $expand: `${X_ZAAK_BASE},${xStemmen(true)}` },
      10,
    );
    if (!rows.length) throw new ToolInputError(`no zaak found for "${reference}"`, "Check the number with tk_search or tk_case.");
    return rows.map((z) => zaakSummary(z, true));
  },
});

const MAX_VOTE_ITEMS = 1000;

/**
 * The day range of tk_votes. Without since/date: the most recent executed vote session, on or before `until` when
 * given (1 tiny call). Since without until: up to today.
 */
async function voteRange(since: string | undefined, until: string | undefined): Promise<{ s: string; u: string }> {
  if (!since) {
    const { rows } = await list<Activiteit>(
      "Activiteit",
      {
        $filter: and(ND, "Soort eq 'Stemmingen'", "Status eq 'Uitgevoerd'", until && `Datum lt ${nlDate(addDays(until, 1))}`),
        $orderby: "Datum desc",
        $select: "Datum",
      },
      1,
      TTL.lastVoteDay,
    );
    const d = day(rows[0]?.Datum) ?? until ?? today();
    return { s: d, u: d };
  }
  const u = until ?? today();
  if (since > u) throw new ToolInputError(`since ${since} is after until ${u}`, "Give since ≤ until.");
  return { s: since, u };
}

interface VoteNarrowing {
  kind?: string | undefined;
  outcome?: string | undefined;
  party?: string | undefined;
  vote?: string | undefined;
}

/**
 * Server-side narrowing, so only matching besluiten are transferred. For a hoofdelijke stemming the vote lambda
 * matches when any member voted so: a superset, narrowed to the fractie's majority in voteItems.
 */
function voteNarrowing(o: VoteNarrowing): string {
  return and(
    o.kind && `Zaak/any(z: z/Soort eq ${lit(o.kind)})`,
    o.outcome && `BesluitSoort eq ${lit(`Stemmen - ${o.outcome}`)}`,
    o.vote && o.party && `Stemming/any(x: x/Verwijderd eq false and x/ActorFractie eq ${lit(o.party)} and x/Soort eq ${lit(o.vote)})`,
  );
}

type VoteItem = Record<string, unknown> & { zaak: string | null; soort: string | null; uitslag: string | null };

/** One row per besluit, sorted by zaak; with party its position (hoofdelijk: majority), with vote only matching ones. */
function voteItems(rows: readonly Besluit[], party: string | undefined, vote: string | undefined): VoteItem[] {
  const items: VoteItem[] = [];
  for (const b of rows) {
    const own: Positie | null = party ? (fractieStanden(b).get(party)?.positie ?? null) : null;
    if (vote && own !== vote) continue;
    const z = b.Zaak?.[0];
    const t = tally(b);
    const head = { zaak: z?.Nummer ?? null, soort: z?.Soort ?? null, onderwerp: trim(z?.Onderwerp), uitslag: t.besluit, voor: t.voor, tegen: t.tegen };
    const soort = t.stemmingsSoort === "Met handopsteken" ? null : t.stemmingsSoort;
    items.push(party ? { ...head, [party]: own, stemmingsSoort: soort } : { ...head, voorFracties: t.voorFracties, tegenFracties: t.tegenFracties, stemmingsSoort: soort });
  }
  return items.sort((a, b) => String(a.zaak).localeCompare(String(b.zaak)));
}

const votes = defineTool({
  name: "tk_votes",
  title: "Everything voted on a day / period",
  description:
    "Everything voted on in a period (default: the last vote day), narrowed by kind, outcome or one fractie's vote. " +
    `Max ${MAX_VOTE_BESLUITEN} besluiten.`,
  inputSchema: z.object({
    date: dayField().optional().describe("Vote day, YYYY-MM-DD"),
    since,
    until,
    party: party.describe("Fractie whose vote to show"),
    vote: z.enum(["Voor", "Tegen", "Niet deelgenomen"]).optional().describe("Only where party voted so"),
    kind: z.string().min(1).optional().describe('Zaak.Soort, e.g. "Motie"'),
    outcome: outcomeField,
    all: z.boolean().optional().describe("Every item instead of top"),
    top: top(100, MAX_VOTE_ITEMS),
  }),
  readOnly: true,
  positional: ["date"],
  async handler(o) {
    if (o.vote && !o.party) throw new ToolInputError("vote needs party", 'Give the fractie whose vote to filter on, e.g. party "SGP", vote "Tegen".');
    const { s, u } = await voteRange(o.since ?? o.date, o.until ?? o.date);
    const narrow = voteNarrowing(o);
    function filterFor(a: string, b: string): string {
      return and(ND, "startswith(BesluitSoort,'Stemmen')", narrow, ...dateRange(BESLUIT_DATUM, a, b));
    }
    await assertBesluitCount(
      filterFor(s, u),
      MAX_VOTE_BESLUITEN,
      s,
      u,
      "Use a shorter period (a year has ~5 000–7 000 besluiten), or narrow with kind, outcome or party + vote; for a fractie's totals over a long period use tk_voting_behaviour.",
    );
    const rows = await listChunked<Besluit>(
      "Besluit",
      {
        $select: "Id,BesluitSoort,StemmingsSoort",
        $expand: `Zaak($filter=${ND};$select=Nummer,Soort,Onderwerp),Stemming($filter=${ND};$select=Soort,ActorFractie,FractieGrootte,Vergissing)`,
      },
      filterFor,
      s,
      u,
      4,
      true,
    );
    const items = voteItems(rows, o.party, o.vote);
    const limit = o.all ? MAX_VOTE_ITEMS : o.top;
    const shown = items.length > limit ? items.slice(0, limit) : items;
    return {
      van: s,
      tot: u,
      besluiten: items.length,
      getoond: shown.length,
      perUitslag: countBy(items, (i) => i.uitslag),
      perSoort: countBy(items, (i) => i.soort),
      let_op: shown.length < items.length ? "items afgekapt; gebruik all of vernauw met kind/outcome/vote" : undefined,
      items: shown,
    };
  },
});

const votingBehaviour = defineTool({
  name: "tk_voting_behaviour",
  title: "A fractie's vote counts / agreement with another",
  description:
    "One fractie's Voor/Tegen/Niet deelgenomen counts in a period; with compareWith, % voted the same. All fracties: " +
    "tk_agreement_matrix.",
  inputSchema: z.object({
    party: z.string().min(1).describe("Fractie name used at the vote, e.g. PVV"),
    since: since.describe("YYYY-MM-DD; default 90 days ago"),
    until,
    compareWith: z.string().min(1).optional().describe("Second fractie, e.g. VVD"),
    handRaiseOnly,
  }),
  readOnly: true,
  positional: ["party"],
  async handler({ party: f, since: s0, until: u, compareWith: v, handRaiseOnly: onlyHand }) {
    const s = s0 ?? addDays(today(), -90);
    const base = and(FRACTIE_STEM, `ActorFractie eq ${lit(f)}`, ...dateRange(STEM_DATUM, s, u));
    function other(extra: string): string {
      return `Besluit/Stemming/any(s: s/Verwijderd eq false and s/Persoon_Id eq null and s/ActorFractie eq ${lit(v ?? "")} and ${extra})`;
    }
    const [{ rows: g }, both, same, hd] = await Promise.all([
      groupBy<{ Soort?: string; n: number }>("Stemming", "Soort", { filter: base }),
      v ? count("Stemming", and(base, "Soort ne 'Niet deelgenomen'", other("s/Soort ne 'Niet deelgenomen'"))) : Promise.resolve(0),
      v ? count("Stemming", and(base, "Soort ne 'Niet deelgenomen'", other("s/Soort eq $it/Soort"))) : Promise.resolve(0),
      onlyHand ? Promise.resolve(null) : hoofdelijkAlsFractie(s, u),
    ]);
    const stemmen: Record<string, number> = {};
    for (const r of g) if (r.Soort) stemmen[r.Soort] = r.n;
    const h = hd ? mergeHoofdelijk(hd.besluiten, f, v, stemmen) : { gezamenlijk: 0, gelijk: 0 };
    return {
      fractie: f,
      since: s,
      until: u ?? null,
      stemmen,
      vergelijk: v
        ? { met: v, gezamenlijkeStemmingen: both + h.gezamenlijk, gelijk: same + h.gelijk, percentageGelijk: share(same + h.gelijk, both + h.gezamenlijk) }
        : undefined,
      hoofdelijk: hd ? { stemmingen: hd.besluiten.length, meegeteld: "als meerderheid van de aanwezige fractieleden", gesplitst: hd.gesplitst[f] ?? 0 } : "uitgesloten",
      let_op: Object.keys(stemmen).length ? undefined : "geen stemmen gevonden: controleer de afkorting (tk_parties, hoofdlettergevoelig) of de periode",
    };
  },
});

const matrix = defineTool({
  name: "tk_agreement_matrix",
  title: "Agreement matrix of all fracties",
  description:
    "Pairwise agreement % of all fracties plus % voted with the result, over a period. Slow; max " +
    `${MAX_MATRIX_BESLUITEN} besluiten (~16 months).`,
  inputSchema: z.object({
    since: since.describe("YYYY-MM-DD; default 90 days ago"),
    until,
    parties: z.array(z.string().min(1)).optional().describe('Only these fracties, e.g. ["PVV","VVD"]'),
    table: z.boolean().optional().describe("One row per fractie"),
    handRaiseOnly,
  }),
  readOnly: true,
  async handler({ since: s0, until: u0, parties: only, table, handRaiseOnly: onlyHand }) {
    const s = s0 ?? addDays(today(), -90);
    const u = u0 ?? today();
    function filterFor(a: string, b: string): string {
      return and(ND, "StemmingsSoort eq 'Met handopsteken'", ...dateRange(BESLUIT_DATUM, a, b));
    }
    await assertBesluitCount(filterFor(s, u), MAX_MATRIX_BESLUITEN, s, u, "Use a shorter period (a year has ~4 500–5 700 handopsteken besluiten) or compare two fracties with tk_voting_behaviour.");
    // hoofdelijk runs in parallel with the chunked handopsteken pages
    const [rows, hd] = await Promise.all([
      listChunked<MatrixBesluit>(
        "Besluit",
        { $select: "BesluitSoort", $expand: `Stemming($filter=${FRACTIE_STEM};$select=ActorFractie,Soort)` },
        filterFor,
        s,
        u,
        6,
        true,
      ),
      onlyHand ? Promise.resolve(null) : hoofdelijkAlsFractie(s, u),
    ]);
    const all: MatrixBesluit[] = hd ? rows.concat(hd.besluiten) : rows;
    const m = agreementMatrix(all, only?.length ? new Set(only) : undefined);
    const hoofdelijk = hd
      ? { stemmingen: hd.besluiten.length, meegeteld: "als meerderheid van de aanwezige fractieleden", gesplitstUitgesloten: hd.gesplitst }
      : "uitgesloten";
    if (table) return { van: s, tot: u, stemmingen: m.stemmingen, hoofdelijk, tabel: matrixTable(m) };
    return { van: s, tot: u, stemmingen: m.stemmingen, hoofdelijk, metUitslagMee: m.metUitslagMee, overeenstemming: m.overeenstemming };
  },
});

const dissent = defineTool({
  name: "tk_dissenters",
  title: "Members voting against their fractie",
  description:
    "Kamerleden who voted against their fractie's majority. Only hoofdelijke stemmingen (~50 a year) record member " +
    "votes.",
  inputSchema: z.object({ since: since.describe("YYYY-MM-DD; default 365 days ago"), until }),
  readOnly: true,
  async handler({ since: s0, until: u }) {
    const s = s0 ?? addDays(today(), -365);
    const { rows } = await list<Besluit>(
      "Besluit",
      {
        $filter: and(ND, "StemmingsSoort eq 'Hoofdelijk'", ...dateRange(BESLUIT_DATUM, s, u)),
        $select: "Id,BesluitSoort",
        $expand: `Zaak($filter=${ND};$select=Nummer,Onderwerp),Stemming($filter=${ND};$select=ActorNaam,ActorFractie,Soort)`,
      },
      Number.POSITIVE_INFINITY,
      votesTtl(u ?? today()),
    );
    const items = dissenters(rows);
    return { since: s, until: u ?? null, hoofdelijkeStemmingen: rows.length, metAfwijkers: items.length, items };
  },
});

const success = defineTool({
  name: "tk_success_rate",
  title: "Adoption rate per fractie / member",
  description:
    "Moties or amendementen per fractie (or lid) as eerste indiener in a period: aangenomen, verworpen, pctAangenomen.",
  inputSchema: z.object({
    kind: z.string().min(1).default("Motie").describe("Zaak.Soort: Motie or Amendement"),
    since: since.describe("YYYY-MM-DD; default 365 days ago"),
    until,
    per: z.enum(["fractie", "lid"]).default("fractie").describe("Group per fractie or member"),
    top: top(25).describe("Rows for per=lid (per fractie: all)"),
  }),
  readOnly: true,
  async handler({ kind, since: s0, until: u, per, top: n }) {
    const s = s0 ?? addDays(today(), -365);
    const perLid = per === "lid";
    const props = perLid ? "ActorNaam,ActorFractie" : "ActorFractie";
    function base(extra?: string): string {
      return and(ND, "Relatie eq 'Indiener'", `Zaak/Soort eq ${lit(kind)}`, ...dateRange("Zaak/GestartOp", s, u), extra);
    }
    function uit(x: string): string {
      return `Zaak/Besluit/any(b: b/Verwijderd eq false and b/BesluitSoort eq 'Stemmen - ${x}')`;
    }
    const [tot, aan, ver] = await Promise.all(
      [base(), base(uit("aangenomen")), base(uit("verworpen"))].map((filter) => groupBy<ActorCount>("ZaakActor", props, { filter })),
    );
    const items = successRows(tot?.rows ?? [], aan?.rows ?? [], ver?.rows ?? [], perLid);
    const afgekapt = Boolean(tot?.afgekapt || aan?.afgekapt || ver?.afgekapt);
    return {
      soort: kind,
      since: s,
      until: u ?? null,
      items: perLid ? items.slice(0, n) : items,
      noot: "pctAangenomen = aangenomen / (aangenomen + verworpen); telt alleen eerste indiener",
      let_op: afgekapt ? "te veel groepen: niet alle indieners zijn meegeteld; kies een kortere periode" : undefined,
    };
  },
});

const ranking = defineTool({
  name: "tk_ranking",
  title: "Most active members / fracties",
  description:
    "Kamerleden or fracties ranked by number of zaken of one kind (schriftelijke vragen, moties, …) in a period.",
  inputSchema: z.object({
    kind: z.string().min(1).default("Motie").describe('Zaak.Soort, exact, e.g. "Schriftelijke vragen"'),
    relation: z
      .enum(["Indiener", "Medeindiener", "Gericht aan", "Rapporteur", "Voortouwcommissie", "Volgcommissie"])
      .default("Indiener")
      .describe("ZaakActor.Relatie to count"),
    since: since.describe("YYYY-MM-DD; default 365 days ago"),
    until,
    per: z.enum(["lid", "fractie"]).default("lid").describe("Rank members or fracties"),
    party: party.describe("Only members of this fractie"),
    top: top(),
  }),
  readOnly: true,
  async handler({ kind, relation, since: s0, until: u, per, party: f, top: n }) {
    const s = s0 ?? addDays(today(), -365);
    const perFractie = per === "fractie";
    const { rows } = await groupBy<ActorCount>("ZaakActor", perFractie ? "ActorFractie" : "ActorNaam,ActorFractie", {
      filter: and(ND, `Relatie eq ${lit(relation)}`, `Zaak/Soort eq ${lit(kind)}`, ...dateRange("Zaak/GestartOp", s, u), f && `ActorFractie eq ${lit(f)}`),
      orderby: "n desc",
      top: n,
    });
    return {
      soort: kind,
      relatie: relation,
      since: s,
      items: rows.map((r) => (perFractie ? { fractie: r.ActorFractie ?? null, aantal: r.n } : { lid: r.ActorNaam ?? null, fractie: r.ActorFractie ?? null, aantal: r.n })),
    };
  },
});

export const voteTools: ToolDef[] = [motions, vote, votes, votingBehaviour, matrix, dissent, success, ranking];
