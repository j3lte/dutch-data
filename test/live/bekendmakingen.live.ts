/**
 * Live smoke tests against the KOOP SRU (repository.overheid.nl/sru) and PDOK's Locatieserver. Network.
 * `CACHE_DIR=$(mktemp -d) bun run test:live bekendmakingen [case]`. About 20 SRU requests in total: creator lookup, searches,
 * counts, a term check, lookup and XML of one hit, and one trb text.
 */
import { callTool } from "../support/call-tool.ts";
import { assert, rejects, type LiveCase } from "./index.ts";

type Row = Record<string, unknown>;

async function obj(name: string, input: Record<string, unknown>): Promise<Row> {
  return (await callTool(name, input)) as Row;
}

function items(o: Row): Row[] {
  assert(Array.isArray(o.items), "expected items");
  return o.items as Row[];
}

const PERSON = /echtscheiding|faillissement|curatele|uitschrijving basisregistratie|schuldeisers|ongewenstverklaring|gerechtelijke oproeping|tuchtrechtelijke|register beroepsbeoefenaren|deurwaardersexploot|gerechtelijke aankondigingen|^oproepingen|^tuchtrecht|registermutaties \| register beroepsbeoefenaren/i;

/** The last search's first hit, shared with the text case (a case filter may run it alone: then it searches itself). */
let found: Row | undefined;

async function firstHit(): Promise<Row> {
  if (found) return found;
  const out = await obj("bekendmakingen_search", { organisatie: "Utrecht", blad: "gemeenteblad", soort: "omgevingsvergunning", limit: 5 });
  found = items(out)[0];
  assert(found, "no hit to read");
  return found;
}

export const cases: LiveCase[] = [
  {
    name: "search gemeente + soort",
    async run() {
      const out = await obj("bekendmakingen_search", { organisatie: "Utrecht", blad: "gemeenteblad", soort: "omgevingsvergunning", limit: 5 });
      const rows = items(out);
      assert(Number(out.totaal) > 100, `totaal ${String(out.totaal)}`);
      assert(rows.length === 5, `got ${rows.length} items`);
      for (const r of rows) {
        assert(r.blad === "Gemeenteblad" && r.organisatie === "Utrecht" && r.soort === "omgevingsvergunning", `row ${JSON.stringify(r)}`);
        assert(/^gmb-\d{4}-\d+$/.test(String(r.id)) && String(r.url).startsWith("https://"), `id/url ${String(r.id)}`);
      }
      const dates = rows.map((r) => String(r.datum));
      assert(dates.every((d, i) => i === 0 || (dates[i - 1] as string) >= d), `not newest first: ${dates.join(" ")}`);
      assert(Number(out.volgende) === 6, `volgende ${String(out.volgende)}`);
      found = rows[0];
    },
  },
  {
    name: "search never serves person rubrieken",
    async run() {
      const out = await obj("bekendmakingen_search", { blad: "staatscourant", limit: 100 });
      for (const r of items(out)) assert(!PERSON.test(String(r.soort)), `person rubriek ${String(r.soort)} in ${String(r.id)}`);
      await rejects(callTool("bekendmakingen_search", { soort: "echtscheiding of ontbinding" }), /private persons/);
    },
  },
  {
    name: "old Staatscourant person records: refused, and not found by title",
    async run() {
      // two types (old label + rubriek "faillissement, …"): stcrt-2022-1643
      await rejects(callTool("bekendmakingen_text", { id: "stcrt-2022-1643" }), /private persons/);
      // old notices whose rubriek is only "overige overheidsinformatie": found by neither a title search nor a count
      const title = await obj("bekendmakingen_search", { zoek: "ontkenning vaderschap", alleenTitel: true, blad: "staatscourant", tot: "2023-06-30" });
      assert(Number(title.totaal) === 0 && items(title).length === 0, `title search totaal ${String(title.totaal)}`);
      const counts = await obj("bekendmakingen_search", { zoek: "ontkenning vaderschap", alleenTitel: true, blad: "staatscourant", tot: "2023-06-30", groepeerOp: "soort" });
      assert(Number(counts.totaal) === 0, `grouped totaal ${String(counts.totaal)}`);
      const old = await obj("bekendmakingen_search", { blad: "staatscourant", van: "2022-02-19", tot: "2022-02-19", limit: 100 });
      for (const r of items(old)) assert(!PERSON.test(String(r.soort)) && !/faillissement|aankondiging/i.test(String(r.titel)), `person row ${String(r.id)}: ${String(r.titel)}`);
    },
  },
  {
    name: "search bij a coordinate (point only)",
    async run() {
      const out = await obj("bekendmakingen_search", { bij: "52.0907,5.1214", straalM: 1000, limit: 5 });
      assert(items(out).every((r) => "afstandM" in r), "afstandM missing");
    },
  },
  {
    name: "search bij an address",
    async run() {
      const out = await obj("bekendmakingen_search", { bij: "Oudegracht 119, Utrecht", straalM: 1000, limit: 10 });
      const rows = items(out);
      assert(rows.length > 0, "no publications near Oudegracht 119 (partial coverage, but a thousand metres must hit something)");
      assert(rows.every((r) => "afstandM" in r), "afstandM missing");
      assert((out.notities as string[]).some((n) => n.includes("street name")), "geo note missing");
    },
  },
  {
    name: "groepeerOp soort",
    async run() {
      const out = await obj("bekendmakingen_search", { groepeerOp: "soort", organisatie: "Utrecht", blad: "gemeenteblad", van: "2026-01-01", top: 5 });
      assert(Array.isArray(out.groepen) && (out.groepen as Row[]).length > 0, "no groups");
      const first = (out.groepen as Row[])[0] as Row;
      assert(typeof first.waarde === "string" && Number(first.aantal) > 0, JSON.stringify(first));
      assert(Number(out.totaal) >= Number(first.aantal), "totaal below its largest group");
    },
  },
  {
    name: "unknown soort is an input error with candidates",
    async run() {
      await rejects(callTool("bekendmakingen_search", { soort: "omgevingsvergunningg", organisatie: "Utrecht" }), /Did you mean omgevingsvergunning/);
    },
  },
  {
    name: "text of a found id",
    async run() {
      const hit = await firstHit();
      const out = await obj("bekendmakingen_text", { id: String(hit.id), max: 1000 });
      assert(out.id === hit.id, `id ${String(out.id)}`);
      assert(typeof out.tekst === "string" && out.tekst.length > 100, "no text");
      assert(String(out.bron).includes("officielebekendmakingen.nl"), "bron");
    },
  },
  {
    name: "text of a Tractatenblad id (no preferred url)",
    async run() {
      const list = await obj("bekendmakingen_search", { blad: "tractatenblad", limit: 1 });
      const hit = items(list)[0];
      assert(hit && /^trb-/.test(String(hit.id)), "no trb hit");
      assert(String(hit.url).includes(String(hit.id)), `url ${String(hit.url)}`);
      const out = await obj("bekendmakingen_text", { id: String(hit.id), max: 500 });
      assert(out.id === hit.id, "id");
      assert(out.tekst === null || typeof out.tekst === "string", "tekst");
    },
  },
];
