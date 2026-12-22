/**
 * Live smoke tests for the Tweede Kamer tools (network): every tool once with small inputs.
 *   bun run test:live tk [case-filter]
 * Fixed ids (2026Z26558, 37020-XIV nr 87, 2026A05563 …) are settled records verified on 2026-12-15.
 */
import { probePdftotext } from "../../src/sources/tk/files.ts";
import { assert, callTool, type LiveCase, rejects } from "./index.ts";

type Obj = Record<string, unknown>;

function obj(x: unknown): Obj {
  assert(x && typeof x === "object" && !Array.isArray(x), `expected an object, got ${JSON.stringify(x)?.slice(0, 200)}`);
  return x as Obj;
}

function arr(x: unknown): Obj[] {
  assert(Array.isArray(x), `expected an array, got ${JSON.stringify(x)?.slice(0, 200)}`);
  return x as Obj[];
}

function items(x: unknown): Obj[] {
  return arr(obj(x).items);
}

export const cases: LiveCase[] = [
  {
    name: "members SGP",
    async run() {
      const rows = arr(await callTool("tk_members", { party: "SGP" }));
      assert(rows.length > 0 && rows.every((r) => r.fractie === "SGP"), "SGP members");
    },
  },
  {
    name: "person wilders",
    async run() {
      assert(arr(await callTool("tk_person", { name: "wilders" })).length > 0, "a match");
    },
  },
  {
    name: "person details",
    async run() {
      const p = obj(await callTool("tk_person", { name: "van der plas", details: true }));
      assert(arr(p.fracties).length > 0, "fractie history");
    },
  },
  {
    name: "parties",
    async run() {
      const rows = arr(await callTool("tk_parties", {}));
      let seats = 0;
      for (const r of rows) seats += Number(r.zetels ?? 0);
      assert(rows.length > 5 && seats === 150, `150 seats, got ${seats}`);
    },
  },
  {
    name: "committees DiZa",
    async run() {
      const rows = arr(await callTool("tk_committees", { committee: "DiZa" }));
      assert(arr(rows[0]?.leden).length > 0, "members");
    },
  },
  {
    name: "composition 2024-03-01",
    async run() {
      const r = obj(await callTool("tk_composition", { date: "2024-03-01" }));
      const first = arr(r.fracties)[0];
      assert(r.zetels === 150, `150 seats, got ${r.zetels}`);
      assert(first?.fractie === "PVV" && first.zetels === 37 && first.voorzitter === "Geert Wilders", "PVV 37 led by Wilders");
    },
  },
  {
    // TotEnMet is the last day (inclusive): on 2023-12-05 the 2021 Kamer still sat, the new one from 2023-12-06
    name: "composition term boundary 2023-12-05",
    async run() {
      const old = arr(obj(await callTool("tk_composition", { date: "2023-12-05" })).fracties)[0];
      assert(old?.fractie === "VVD" && old.zetels === 33, `VVD 33 on 2023-12-05, got ${old?.fractie} ${old?.zetels}`);
      const nieuw = arr(obj(await callTool("tk_composition", { date: "2023-12-06" })).fracties)[0];
      assert(nieuw?.fractie === "PVV" && nieuw.zetels === 37, `PVV 37 on 2023-12-06, got ${nieuw?.fractie} ${nieuw?.zetels}`);
    },
  },
  {
    name: "register reizen van der plas",
    async run() {
      const rows = items(await callTool("tk_register", { register: "reizen", member: "van der plas" }));
      assert(rows.length > 0 && rows.every((r) => r.lid === "Caroline van der Plas"), "trips of Caroline van der Plas only");
    },
  },
  {
    name: "register nevenfuncties",
    async run() {
      assert(arr(await callTool("tk_register", { register: "nevenfuncties", top: 3 })).length === 3, "3 rows");
    },
  },
  {
    name: "register reizen",
    async run() {
      assert(items(await callTool("tk_register", { register: "reizen", top: 2 })).length === 2, "2 rows");
    },
  },
  {
    name: "motions",
    async run() {
      const r = obj(await callTool("tk_motions", { top: 2 }));
      assert(arr(r.items).length === 2 && Number(r.totaal) >= 2, "2 of totaal");
    },
  },
  {
    // ActorNaam holds initials ("C.A.M. van der Plas"): the full name must match on the Persoon name parts
    name: "motions member full name",
    async run() {
      const full = obj(await callTool("tk_motions", { member: "caroline van der plas", top: 1 }));
      const part = obj(await callTool("tk_motions", { member: "van der plas", top: 1 }));
      assert(Number(full.totaal) > 0, `moties of caroline van der plas, got ${full.totaal}`);
      assert(Number(full.totaal) <= Number(part.totaal), `full name ≤ "van der plas", got ${full.totaal} > ${part.totaal}`);
    },
  },
  {
    // inline per-word name clauses next to these filters exceeded the server's 100-node $filter limit (HTTP 400)
    name: "member next to every other filter",
    async run() {
      const m = obj(await callTool("tk_motions", { member: "caroline van der plas", party: "BBB", query: "stikstof", outcome: "aangenomen", since: "2024-01-01", top: 1 }));
      assert(Number(m.totaal) > 0, `aangenomen BBB stikstof moties of van der plas, got ${m.totaal}`);
      const c = obj(await callTool("tk_commitments", { member: "kees van der staaij", overdue: true, ministry: "landbouw", since: "2020-01-01", top: 1 }));
      assert(Number(c.totaal) >= 0, "commitments answered");
      const r = arr(await callTool("tk_register", { register: "nevenfuncties", member: "caroline van der plas" }));
      assert(r.length > 0 && r.every((x) => x.lid === "Caroline van der Plas"), "nevenfuncties of Caroline van der Plas only");
    },
  },
  {
    name: "questions member full name",
    async run() {
      const r = obj(await callTool("tk_questions", { member: "caroline van der plas", top: 1 }));
      assert(Number(r.totaal) > 0, `questions of caroline van der plas, got ${r.totaal}`);
    },
  },
  {
    name: "questions groupBy ministry over a year",
    async run() {
      const r = obj(await callTool("tk_questions", { groupBy: "gerichtAan", since: "2025-01-01", until: "2025-12-31" }));
      const rows = r.items as Record<string, unknown>[];
      assert(Number(r.vragen) > 1000 && rows.length > 5, `a year of questions per ministry, got ${r.vragen} in ${rows.length} rows`);
      assert(rows.some((x) => x.gerichtAan === "Justitie en Veiligheid"), "JenV row (minister + staatssecretaris merged)");
    },
  },
  {
    // top < 250 asks one row more, so a cut list says so
    name: "raw cut detection",
    async run() {
      const r = obj(await callTool("tk_raw", { path: "Zaak", select: "Nummer", filter: "Verwijderd eq false", top: 3 }));
      assert(arr(r.rows).length === 3 && r.afgekapt === true, `3 rows, afgekapt, got ${JSON.stringify(r).slice(0, 200)}`);
    },
  },
  {
    name: "vote 37020-XIV nr 87",
    async run() {
      const z = arr(await callTool("tk_vote", { reference: "37020-XIV nr 87" }))[0];
      const s = arr(z?.stemmingen)[0];
      assert(z?.nummer === "2026Z26558" && s?.besluit === "verworpen" && s.voor === 49 && s.tegen === 100, "verworpen 49–100");
    },
  },
  {
    // no toevoeging = the dossier without one, not every 36600-* begroting
    name: "vote 36600 nr 12",
    async run() {
      const rows = arr(await callTool("tk_vote", { reference: "36600 nr 12" }));
      assert(rows.length === 1 && rows[0]?.nummer === "2024Z13883", `one zaak 2024Z13883, got ${rows.map((r) => r.nummer).join(",")}`);
    },
  },
  {
    // hoofdelijk: JA21 split 4–5, so it is on the tegen side only and listed under verdeeld
    name: "vote hoofdelijk 2026Z08881",
    async run() {
      const s = arr(arr(await callTool("tk_vote", { reference: "2026Z08881" }))[0]?.stemmingen)[0];
      const voor = arr(s?.voorFracties).map(String);
      const tegen = arr(s?.tegenFracties).map(String);
      assert(!(voor.includes("JA21") && tegen.includes("JA21")), "JA21 on one side only");
      assert(arr(s?.verdeeld).some((v) => v.fractie === "JA21"), "JA21 under verdeeld");
      assert(s?.datum === "2026-06-02", `datum 2026-06-02, got ${s?.datum}`);
    },
  },
  {
    // a later "uitstellen" must not hide the vote: uitstellen on 5 Dec, verworpen on 12 Dec
    name: "vote order 2024Z17504",
    async run() {
      const st = arr(arr(await callTool("tk_vote", { reference: "2024Z17504" }))[0]?.stemmingen);
      assert(st.at(-1)?.besluit === "verworpen" && st.at(-1)?.datum === "2024-12-12", `last vote verworpen on 2024-12-12, got ${JSON.stringify(st.at(-1))}`);
    },
  },
  {
    name: "votes JA21 Voor on a hoofdelijk day",
    async run() {
      const r = obj(await callTool("tk_votes", { party: "JA21", date: "2026-06-02", vote: "Voor", top: 1000 }));
      const rows = items(r);
      assert(rows.length > 0 && rows.every((i) => i.JA21 === "Voor"), "every item JA21 Voor");
      assert(rows.some((i) => i.stemmingsSoort === "Hoofdelijk"), "includes a hoofdelijke stemming");
    },
  },
  {
    name: "votes last day",
    async run() {
      const r = obj(await callTool("tk_votes", { kind: "Motie", outcome: "aangenomen", top: 3 }));
      assert(Number(r.besluiten) > 0, "besluiten on the last vote day");
    },
  },
  {
    name: "voting behaviour SGP vs CDA",
    async run() {
      const r = obj(await callTool("tk_voting_behaviour", { party: "SGP", since: "2026-11-01", compareWith: "CDA" }));
      assert(Number(obj(r.vergelijk).gezamenlijkeStemmingen) > 0, "shared votes");
    },
  },
  {
    name: "agreement matrix",
    async run() {
      const r = obj(await callTool("tk_agreement_matrix", { since: "2026-12-01", table: true }));
      assert(Number(r.stemmingen) > 0 && arr(r.tabel).length > 5, "matrix rows");
      assert(arr(r.tabel).every((t) => typeof obj(t).nietDeelgenomenPct === "number"), "participation per fractie");
    },
  },
  {
    name: "dissenters 2026",
    async run() {
      assert(Number(obj(await callTool("tk_dissenters", { since: "2026-01-01" })).hoofdelijkeStemmingen) > 0, "hoofdelijke stemmingen");
    },
  },
  {
    name: "success rate",
    async run() {
      assert(items(await callTool("tk_success_rate", { since: "2026-11-01" })).length > 0, "rows");
    },
  },
  {
    name: "ranking schriftelijke vragen",
    async run() {
      assert(items(await callTool("tk_ranking", { kind: "Schriftelijke vragen", top: 3 })).length === 3, "3 rows");
    },
  },
  {
    name: "case 2026Z26558",
    async run() {
      assert(obj(await callTool("tk_case", { zaak: "2026Z26558" })).Nummer === "2026Z26558", "zaak");
    },
  },
  {
    name: "search stikstof",
    async run() {
      assert(Number(obj(await callTool("tk_search", { query: "stikstof", top: 2 })).totaal) > 0, "hits");
    },
  },
  {
    name: "document 2026D61434",
    async run() {
      const d = obj(await callTool("tk_document", { document: "2026D61434" }));
      assert(d.DocumentNummer === "2026D61434" && String(d.resource).endsWith("/resource"), "document + resource URL");
    },
  },
  {
    name: "dossier 37097",
    async run() {
      assert(obj(obj(await callTool("tk_dossier", { dossier: "37097" })).dossier).Nummer === 37097, "dossier");
    },
  },
  {
    // a long dossier: newest first, the total and what is older, and offset reaching it
    name: "dossier paging 21501-02",
    async run() {
      const first = obj(await callTool("tk_dossier", { dossier: "21501-02" }));
      const next = obj(await callTool("tk_dossier", { dossier: "21501-02", offset: 100 }));
      const total = Number(first.documentenTotaal);
      assert(total > 2000 && first.documentenMeer === total - 100, `totaal/meer, got ${first.documentenTotaal}/${first.documentenMeer}`);
      assert(next.documentenMeer === total - 200, `meer after offset 100, got ${next.documentenMeer}`);
      assert(Number(arr(next.documenten)[0]?.nr) < Number(arr(first.documenten).at(-1)?.nr), "offset reaches older documents");
    },
  },
  {
    // the begroting was aangenomen on 2024-12-12; a later "uitstellen" besluit must not be its outcome
    name: "dossier outcome 36600-XXIII",
    async run() {
      const r = obj(await callTool("tk_dossier", { dossier: "36600-XXIII" }));
      const w = arr(r.wetsvoorstellen).find((x) => x.nummer === "2024Z12735");
      assert(w?.uitslag === "aangenomen" && w.uitslagDatum === "2024-12-12", `aangenomen on 2024-12-12, got ${JSON.stringify(w)}`);
      assert(obj(r.moties).uitstellen === undefined, "no motie counted as uitstellen");
    },
  },
  {
    name: "questions open",
    async run() {
      assert(items(await callTool("tk_questions", { open: true, top: 2 })).length > 0, "open questions");
    },
  },
  {
    name: "agenda week",
    async run() {
      const r = obj(await callTool("tk_agenda", { days: 7 }));
      assert(Number(r.totaal) >= Number(r.getoond) && r.getoond === arr(r.items).length, "totaal ≥ getoond");
    },
  },
  {
    // two busy weeks (> 100 activities): default cap 100, totaal must reveal the truncation
    name: "agenda truncated",
    async run() {
      const r = obj(await callTool("tk_agenda", { since: "2026-11-02", days: 14 }));
      assert(r.getoond === 100 && Number(r.totaal) > 100, `getoond 100 of > 100, got ${r.getoond}/${r.totaal}`);
    },
  },
  {
    name: "debate 2026A00692",
    async run() {
      assert(items(await callTool("tk_debate", { query: "2026A00692" })).length === 1, "one debate");
    },
  },
  {
    name: "commitments",
    async run() {
      assert(items(await callTool("tk_commitments", { top: 2 })).length === 2, "2 rows");
    },
  },
  {
    name: "changes",
    async run() {
      const r = obj(await callTool("tk_changes", { since: "2026-12-01", entitySets: ["Zaak", "Document"] }));
      assert(typeof r.Zaak === "number" && typeof r.Document === "number", "counts");
    },
  },
  {
    name: "count moties",
    async run() {
      const r = obj(await callTool("tk_count", { entitySet: "Zaak", filter: "Verwijderd eq false and Soort eq 'Motie'" }));
      assert(Number(r.Zaak) > 1000, "many moties");
    },
  },
  {
    name: "group by",
    async run() {
      const r = obj(await callTool("tk_group_by", { entitySet: "Fractie", properties: "AantalZetels", filter: "DatumInactief eq null" }));
      assert(arr(r.rows).length > 0 && r.groepen === arr(r.rows).length && r.afgekapt === false, "groups");
    },
  },
  {
    // > 250 groups: the pages are followed (was: silently the first 250)
    name: "group by pages",
    async run() {
      const r = obj(
        await callTool("tk_group_by", {
          entitySet: "ZaakActor",
          properties: "Naam,FractieNaam",
          filter: "Verwijderd eq false and Rol eq 'Indiener' and Zaak/Soort eq 'Motie' and Zaak/Datum ge 2018-01-01T00:00:00+01:00",
        }),
      );
      assert(Number(r.groepen) > 250, `more than 250 groups, got ${r.groepen}`);
    },
  },
  {
    name: "raw $count",
    async run() {
      assert(Number(await callTool("tk_raw", { path: "Persoon/$count" })) > 1000, "> 1000 personen");
    },
  },
  {
    name: "text xml",
    async run() {
      const r = obj(await callTool("tk_text", { reference: "37020-XIV nr 87" }));
      assert(String(r.tekst).includes("verzoekt de regering"), "dictum");
      assert(arr(obj(r.motie).indieners).length === 3, "3 indieners");
    },
  },
  {
    name: "text pdf",
    async run() {
      const r = obj(await callTool("tk_text", { reference: "2026D00767", maxChars: 200 }));
      if (await probePdftotext()) assert(r.bron === "pdf" && String(r.tekst).length > 0, "pdf text");
      else assert(r.tekst === null && String(r.url).endsWith("/resource"), "message + URL without poppler");
    },
  },
  {
    name: "attachments",
    async run() {
      assert(Number(obj(await callTool("tk_attachments", { reference: "2026D00766" })).aantal) >= 1, "bijlagen");
    },
  },
  {
    name: "transcript 2026A07260",
    async run() {
      const r = obj(await callTool("tk_transcript", { activity: "2026A07260", maxChars: 300 }));
      assert(String(r.onderwerp).includes("Digitale autonomie"), `onderwerp, got ${r.onderwerp}`);
      assert(arr(r.speeches).length > 0, "speeches");
    },
  },
  {
    name: "transcript SGP mantelzorg",
    async run() {
      const r = obj(await callTool("tk_transcript", { activity: "2026A05563", speaker: "SGP", query: "mantelzorg", maxChars: 500 }));
      assert(arr(r.speeches).length > 0, "a speech by SGP on mantelzorg");
    },
  },
  {
    name: "speaking stats stikstof 2025",
    async run() {
      const r = obj(await callTool("tk_speaking_stats", { onderwerp: "stikstof", since: "2025-01-01", until: "2025-12-31" }));
      assert(Number(r.gebruikt) > 0, `debates read, got ${r.gebruikt}`);
      const rows = arr(r.rijen);
      assert(rows.some((x) => x.fractie === "kabinet") && rows.some((x) => x.fractie === "BBB"), "kabinet and BBB rows");
    },
  },
  {
    name: "fulltext search",
    async run() {
      assert(Number(obj(await callTool("tk_fulltext_search", { query: "abonnementstarief", kind: "kamerstuk", top: 2 })).totaal) > 0, "hits");
    },
  },
  {
    name: "text publication id",
    async run() {
      const r = obj(await callTool("tk_text", { reference: "ah-tk-20262027-61", maxChars: 300 }));
      assert(String(r.titel).includes("Maeijer"), `titel, got ${r.titel}`);
    },
  },
  {
    name: "video 2026A00692",
    async run() {
      const r = obj(await callTool("tk_video", { activity: "2026A00692" }));
      const seg = arr(r.segmenten)[0] ?? {};
      assert(seg.zaal === "Troelstrazaal", `zaal, got ${seg.zaal}`);
      const body = await (await fetch(String(seg.hls))).text();
      assert(body.startsWith("#EXTM3U"), `HLS playlist, got ${body.slice(0, 80)}`);
    },
  },
  {
    name: "video 2026A09593 split by the votes",
    async run() {
      const r = obj(await callTool("tk_video", { activity: "2026A09593" }));
      assert(arr(r.segmenten).length === 2, `two segments, got ${arr(r.segmenten).length}`);
    },
  },
  {
    name: "video procedural items: one segment each",
    async run() {
      for (const [nr, want] of [
        ["2026A09442", "Regeling van werkzaamheden"],
        ["2026A09423", "Extra regeling van werkzaamheden"],
        ["2026A09198", "Stemmingen"],
      ]) {
        const segs = arr(obj(await callTool("tk_video", { activity: nr })).segmenten);
        assert(segs.length === 1 && segs[0]?.naam === want, `${nr}: one "${want}", got ${segs.map((s) => s.naam).join(" | ")}`);
      }
    },
  },
  {
    name: "video refuses cancelled and besloten",
    async run() {
      await rejects(callTool("tk_video", { activity: "2026A06013" }), /geannuleerd/);
      await rejects(callTool("tk_video", { activity: "2026A05806" }), /besloten/);
    },
  },
  {
    name: "video day listing",
    async run() {
      assert(items(await callTool("tk_video", { date: "2026-12-16" })).length > 10, "debates of 2026-12-16");
    },
  },
  {
    name: "video speaker turns",
    async run() {
      const r = obj(await callTool("tk_video", { activity: "2026A00692", speaker: "keijzer" }));
      assert(arr(r.fragmenten).length > 0, "turns of Keijzer");
    },
  },
  {
    name: "transcript video",
    async run() {
      const r = obj(await callTool("tk_transcript", { activity: "2026A07260", video: true, maxChars: 300 }));
      const s = arr(r.speeches)[0] ?? {};
      assert(String(s.hls).startsWith("https://"), `hls, got ${s.hls}`);
      assert(String(s.pagina).includes("?pdt="), `pagina, got ${s.pagina}`);
    },
  },
];
