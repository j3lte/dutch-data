---
name: wetten
description: "Find and read Dutch national legislation (Basiswettenbestand, wetten.overheid.nl): wetten, AMvB's, ministeriële regelingen, koninklijke besluiten and rijkswetten, as in force on a date. Look up a law by name, afkorting or subject, read one artikel (with lid and sub), list a law's inhoud, find the artikelen that contain a word, and read the version of a past date (peildatum). Use whenever the user asks what a Dutch law or artikel says or whether a rule exists, even when wetten.overheid.nl isn't named (\"wat zegt artikel 6:162 BW\", \"tekst van de Awb\", \"is artikel 3:4 Awb gewijzigd\", \"welke wet regelt kinderopvang\", \"wat gold op 1 januari 2020\", \"geef de link naar artikel 7 Grondwet\", \"BW boek 6\"). Concept questions (\"wat zegt de wet over zorgplicht\") also start in tweede-kamer and rechtspraak."
---

# Wetten (Basiswettenbestand)

Source: `https://wetten.overheid.nl` (KOOP), the Basiswettenbestand (BWB): ~22 000 regelingen in force, each in versions
per date. Public, no key. Search by the SRU at `zoekservice.overheid.nl`, text from the repository XML.

Never quote a law from memory: read it with `wetten_text` and cite the `bwb_id`, the artikel and its `url`.

## Data access: MCP tools first, direct API as fallback

1. **Use the tools** of the `dutch-data` MCP server. The tools are named here as the server names them (for
   example `cbs_query`); your client may show them with its own prefix in front. They resolve regions and
   periods, page, cache, and keep results small.
2. **The tools don't cover the question:** use this source's raw passthrough tool (named below), if the server
   offers it (`RAW_TOOLS` can switch it off).
3. **No tools, or a tool keeps failing** on an upstream error that other input doesn't fix: say so, then query the
   public API yourself with what you have (a web fetch tool, `curl`). "Direct API fallback" at the end of this
   skill lists endpoints and ready-to-run requests. Keep requests small (a row limit, only the fields you need,
   filters), respect the rate limits, and cite the URL you used.
4. Never answer from memory.

Connect the server:
- Claude Code: `/plugin marketplace add j3lte/dutch-data`, then `/plugin install dutch-data@dutch-data`
- Other MCP clients (Claude Desktop, Cursor, Codex, Gemini CLI, …): `bunx --bun @j3lte/dutch-data mcp`
  (or `npx -y @j3lte/dutch-data mcp`)
- claude.ai, ChatGPT and other web clients: the URL of a self-hosted server
- Setup per client: https://github.com/j3lte/dutch-data/blob/main/docs/clients.md

## When to use

- A law by name, afkorting or subject ("kinderopvang", "Awb", "Wet op de kansspelen") → `wetten_search`
- What an artikel says, one lid, or a whole law's inhoud → `wetten_text`
- What was in force on a past date (peildatum) → `wetten_text` with `peildatum`
- The text of a law that a ruling or Kamerstuk cites (a `jci1.31:c:BWBR…&artikel=…` id) → `wetten_text` with that id as `wet`
- Not this source: bills being debated and their votes → `tweede-kamer`; rulings → `rechtspraak`; local regulations
  (CVDR), treaties, other datasets → `overheid-data`

## Tools

| Need | Tool call |
|---|---|
| Find a law | `wetten_search` query `"kinderopvang"` · query `"Awb"` · type `"wet"`, rechtsgebied `"Bestuursrecht"`, max 10 |
| A law as it was on a date | `wetten_search` query `"Wet kinderopvang"`, peildatum `"2020-01-01"` |
| One artikel | `wetten_text` wet `"Awb"`, artikel `"3:4"` · wet `"BW boek 6"`, artikel `"162"` or wet `"BW"`, artikel `"6:162"` |
| One lid / sub | `wetten_text` wet `"BWBR0005289"`, artikel `"6:162 lid 2 sub b"` |
| Table of contents | `wetten_text` wet `"Sr"` (no artikel, no zoekterm): `inhoud` plus the start of the text |
| Artikelen with a word | `wetten_text` wet `"Awb"`, zoekterm `"zorgvuldigheid"` (every word must occur) |
| Paste a JCI id | `wetten_text` wet `"jci1.3:c:BWBR0005537&artikel=3:4&g=2024-01-01"` (`jci1.31` is accepted too; the date in the id is the peildatum) |
| Past version | `wetten_text` … peildatum `"2019-07-01"` |
| More text per artikel | `chars` up to 20 000 (default 4 000; `ingekort` says the text was cut) |
| Own CQL on the SRU | `wetten_raw` query `overheidbwb.titel all "kinderopvang" and overheidbwb.geldigheidsdatum=2026-12-18` |

## Workflow

1. **Know the law?** `wetten_text` takes a name, afkorting, BWB id or JCI id directly. Otherwise `wetten_search` first,
   then `wetten_text` with the `bwb_id`.
2. **Ambiguous name** (`Ow`, a short word): `wetten_text` answers `kandidaten` with `bwb_id`, `titel`, `type`. Pick
   one and call again with its `bwb_id` as `wet`. Never guess.
3. **Artikel notation:** `3:4` (hoofdstuk:artikel, as in Awb and BW), `1a` (letter suffix), `6:162 lid 2 sub b`. The
   Burgerlijk Wetboek is split in boeken: `BW boek 6` + artikel `162`, or `BW` + `6:162`. `3.4` is not `3:4`: the tool
   refuses it and suggests `3:4`; confirm with the user's intent, don't convert silently.
4. **Missing artikel:** the answer has `artikelen: []` and `suggesties`, or a note with the nearest artikelen. Report
   that it isn't in that version; check the `peildatum` (the artikel may be vervallen or not yet in force).
5. **Cite:** `bwb_id`, regeling title, artikel, `versie_geldig_vanaf` and the artikel's `url`.

## Interpreting results

- `wetten_search`: `{peildatum, regelingen: [{bwb_id, titel, citeertitel, afkorting, type, rechtsgebied,
  geldig_vanaf, geldig_tot, url}], in_tekst, let}`. `in_tekst` are artikelen of laws that were read before.
- `wetten_text`: `{bwb_id, regeling, type, peildatum, versie_geldig_vanaf, versie_geldig_tot, xml_url, artikelen:
  [{artikel, titel, pad, status, in_werking_sinds, gewijzigd_bij, url, tekst, ingekort}], let}`. `status` says whether
  the artikel is in force on the peildatum; `gewijzigd_bij` names the amending law (null if unchanged since the
  original). Without an artikel: `artikelen_totaal`, `inhoud [{artikel, titel, pad}]`, `begin`.
- `url` is a wetten.overheid.nl deep link (Juriconnect, `jci1.3:c:<BWBR>&artikel=<nr>`). It carries `&g=<date>` when the
  peildatum isn't today, so the link opens the same version you read.
- `peildatum` is the date the law is read as in force (default today, Dutch date). A date before the index's build
  or in the future is answered live from the SRU; an impossible date (`2026-02-30`) is an input error.
- `let` = notes to pass on. The ones that matter:
  - "de lokale index wordt op de achtergrond opgebouwd": search runs live on title words only and isn't ranked. It
    improves by itself once the index is built (a full metadata listing, about 23 sequential SRU requests, once per
    30 days, in the background); ask the same question again later.
  - "lokale index uitgeschakeld (WETTEN_INDEX=off)" or "cache uitgeschakeld (CACHE_DISABLED)": always live, same caveat.
  - "in_tekst: alleen artikelen van eerder gelezen wetten": content search only covers laws already downloaded, see below.
  - "versie niet live te controleren": the SRU was down, the version comes from the index and may be outdated.

## Topic questions: "wat zegt de wet over X"

The tools find laws by name and subject, not by words inside all law texts. For a concept that lives in article text
("zorgplicht", "redelijke termijn", "bestuurlijke boete"):

1. Find which law is meant: `tk_fulltext_search` (Kamerstukken and debates that discuss it) and `rechtspraak_search`
   with summaryRegex (rulings that apply it; their `verwijzingen` often name the wetsartikel), see `tweede-kamer`
   and `rechtspraak`.
2. Read the law with `wetten_text`: the named artikel, or zoekterm `"zorgplicht"` inside that one law.
3. `wetten_search` also reports `in_tekst` hits for laws read before, but that is not a search over all laws: say so
   when you rely on a "not found".

## Answering

- Only Staatsblad and Staatscourant publications are authentic. The tool returns KOOP's consolidated text
  (geconsolideerde tekst): fine for explaining, but name it as such when the exact wording matters legally. Not legal advice.
- Always give the `peildatum`: "artikel 3:4 Awb, geldend op 2026-12-18".
- A result with `status` other than in force (vervallen, nog niet in werking) is not the current rule: say so.
- Law text isn't policy or application: for how courts read an artikel, use `rechtspraak`; for the parliamentary
  history of a change, use `tweede-kamer`.

## Related skills

- **Parliamentary history** of a law (wetsvoorstel, moties, debate): `tweede-kamer`.
- **Case law** applying an artikel; a ruling's `verwijzingen` carry JCI ids you can paste into `wetten_text`: `rechtspraak`.
- **Other legislation** (local regulations CVDR, treaties, Woo): `overheid-data`.

## Direct API fallback

Only when the tools are unavailable (see "Data access" above). Public, no key, XML. Be gentle: small pages, no bulk
downloads. A law's text is one XML file per version (the Awb is ~3.4 MB), so read it only for the law you need.

| Need | Request |
|---|---|
| Law in force on a date, by afkorting | `https://zoekservice.overheid.nl/sru/Search?x-connection=BWB&operation=searchRetrieve&version=1.2&maximumRecords=5&query=overheidbwb.afkorting="Awb" and overheidbwb.geldigheidsdatum=2026-12-18` |
| By title words | `https://zoekservice.overheid.nl/sru/Search?x-connection=BWB&operation=searchRetrieve&version=1.2&maximumRecords=10&query=overheidbwb.titel all "kinderopvang" and overheidbwb.geldigheidsdatum=2026-12-18` |
| The law's text | the record's `overheidbwb:toestand` / `locatie_toestand` URL (XML on `repository.officiele-overheidspublicaties.nl/bwb/…`) |
| Human page of an artikel | `https://wetten.overheid.nl/jci1.3:c:BWBR0005537&artikel=3:4` (add `&g=2020-01-01` for a past date) |

- The SRU has no free-text index (it refuses it as "Unsupported index"): search `overheidbwb.titel`, `afkorting`,
  `rechtsgebied`, `dcterms.identifier`, `type`. Without `overheidbwb.geldigheidsdatum` a title query returns every old
  version, oldest first.
- Encode the CQL (`curl -G --data-urlencode`); `maximumRecords` ≤ 1000, `startRecord` is 1-based.
- Cite the BWB id, the artikel and the wetten.overheid.nl link.
