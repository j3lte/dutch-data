# Open Data van de Rechtspraak — API reference

Official docs, both linked from https://www.rechtspraak.nl/uitspraken/open-data:
- "Technische documentatie Open Data van de Rechtspraak" v1.15, dated 20-3-2019 (the PDF was re-saved in 2026 without
  content changes; pages 30–38 are the EU Council's ECLI conclusions). Fully read and checked against the live service on
  2026-12-15; where it is wrong, this file and [schema.md](schema.md) say so.
- Schema ZIP `Schema-Open-Data-voor-de-Rechtspraak.zip` (2012; RNC copies in [schema/](schema/), digest with live
  usage in [schema.md](schema.md)).

Everything marked *live* was verified against the service on 2026-12-15.

## Usage conditions

Quoted from the open-data page: "Het is niet mogelijk een complete set te downloaden en het is niet mogelijk meer dan
10 requests/calls per seconde in te dienen." No support is offered.
- Free, no key. Not sized for traffic spikes: use filters, avoid concurrent requests.
- The tools: one throttle (8 requests/s, 125 ms apart, Open Rechtspraak included), at most 4 in flight, ≤5 search pages
  and ≤50 documents per call.

## 1. Search: `GET /uitspraken/zoeken` → Atom feed

| Param | Values | Repeat | Notes (*live*) |
|---|---|---|---|
| `creator` | court URI from `Waardelijst/Instanties` (`http://standaarden.overheid.nl/owms/terms/Hoge_Raad_der_Nederlanden`) | yes (OR) | unknown URI → 0 hits, no error. Foreign rulings (`ECLI:NL:XX:…`): `http://psi.rechtspraak.nl/buitenlandseInstantie`. A merged court matches only its own rulings (Noord-Nederland ≠ Groningen) |
| `subject` | rechtsgebied URI (`http://psi.rechtspraak.nl/rechtsgebied#strafrecht`; `#` must be encoded) | yes (OR) | a main area includes its sub-areas |
| `type` | `Uitspraak` \| `Conclusie` (case-insensitive) | 0–1 | |
| `date` | `YYYY-MM-DD` uitspraakdatum | 1 = that day, 2 = inclusive range | a 3rd value is ignored; invalid → HTTP 400 JSON |
| `modified` | `YYYY-MM-DD[THH:MM:SS]` | 1 = since (until now), 2 = range | for incremental updates; a document's `modified` can lie in the future (planned publication) |
| `return` | `DOC` | | only ECLIs with a document on rechtspraak.nl (`META` → 400) |
| `replaces` | old LJN, e.g. `AA1005` | | → the ECLI that replaced it |
| `max` | 0–1000 (default 1000) | | **`max=0` = count only** (subtitle), ~0.4 s |
| `from` | 0-based offset (*live*: `from=1` starts at the 2nd entry; the tech doc's `from=501` example is off by one) | | works to the end (no server cap), but deep offsets take 7–10 s |
| `sort` | `ASC` (default) \| `DESC` | | by modification date, not uitspraakdatum |

Unknown params (e.g. `q=`) are silently ignored — **there is no full-text search**, nor filters on judge,
procedure, party or law article.

Response: `<feed>` with `<subtitle>Aantal gevonden ECLI's: N</subtitle>` (the only total) and per `<entry>`:
`id` (ECLI), `title` (`ECLI, Instantie, dd-mm-yyyy, zaaknummer(s)`), `summary` (inhoudsindicatie, `-` if none),
`updated`, `link` (uitspraken.rechtspraak.nl). `entry deleted="doc"` = text withdrawn; `deleted="ecli"` = ECLI
wrongly issued/replaced (treat as delete). A page of 1000 entries is ~550 KB.

Because the summary is in the feed, topic questions can usually be answered from search alone.

### Sizes (*live*, return=DOC, 2026-12-15)

All ECLIs 3 815 358; with text 983 929; conclusies with text 34 440.
Per uitspraakdatum year: 2015 33 335 · 2018 39 968 · 2020 48 041 · 2022 57 774 · 2024 73 740 · 2025 81 935.
2025 by area (overlapping): bestuursrecht 39 513, civiel recht 26 622, strafrecht 16 024, internationaal publiekrecht 23.
Tuchtrecht ECLIs (~42 000) have no text here (`return=DOC` excludes them); text is on tuchtrecht.overheid.nl.

## 2. Document: `GET /uitspraken/content?id=<ECLI>[&return=META]`

Unknown ECLI → 404. `return=META` = metadata only (~3 KB vs ~10–100 KB).

```
<open-rechtspraak>
  <rdf:RDF>
    <rdf:Description>            ← ECLI register: identifier, modified, issued (= ECLI creation, not publication),
                                   creator, date (uitspraakdatum), zaaknummer, type, procedure, subject, spatial,
                                   relation (@psi:type), references (Juriconnect), hasVersion (vindplaatsen), replaces
    <rdf:Description rdf:about="http://deeplink.rechtspraak.nl/uitspraak?id=…">   ← only when the text is published:
                                   issued (= publicatiedatum on rechtspraak.nl), title, abstract
  </rdf:RDF>
  <inhoudsindicatie>…</inhoudsindicatie>               ← 0..1
  <uitspraak>…</uitspraak> | <conclusie>…</conclusie>  ← 0..1, DocBook subset; section/@role = procesverloop |
                                                        overwegingen | beslissing
</open-rechtspraak>
```

Element by element, with how often each occurs live and where the tech doc is wrong: [schema.md](schema.md).
For tuchtrecht, `rdf:about` points to tuchtrecht.overheid.nl and there is no body.

## 2b. Images: `GET /uitspraken/image?id=<GUID>`

Images aren't embedded in the XML. `imagedata/@fileref` in the text is a GUID; this URL returns the file
(*live*: `image/png`). `rechtspraak_ruling` lists them as `afbeeldingen`.

## Errors (*live*)

`application/problem+json`: invalid parameter value → 400 with `errors` (`{"Date":["The value '2024-13-45' is not
valid."]}`); unknown ECLI → 404. Unknown parameter names are ignored without an error.

## 3. Value lists: `GET /Waardelijst/<naam>` (XML, cached 30 days by the tools)

| List | Size | Fields |
|---|---|---|
| `Instanties` | 261 (78 current, of which 20 HR/PHR/RvS/CRvB/CBb/rechtbanken/hoven) | Identifier (URI), Naam, Afkorting (= ECLI code), Type, BeginDate, EndDate |
| `Rechtsgebieden` | 4 main + 28 sub | Identifier, Naam, nested |
| `Proceduresoorten` | 44 | Identifier, Naam (not a search filter) |
| `FormeleRelaties` | 25 (with ~50 gevolg values) | Naam, Identifier, Rolspelers |
| `InstantiesBuitenlands` | | foreign courts known to the Rechtspraak (no NL-ECLIs) |
| `NietNederlandseUitspraken` | | exceptions: LJNs without an ECLI, LJNs of foreign rulings (incl. `ECLI:NL:XX:…`), foreign rulings with a Dutch vindplaats |

The open-data page links exactly these six lists (checked 2026-12-15); `rechtspraak_values` serves the first four
(`courts`, `areas`, `procedures`, `relations`).

Instantie URIs are inconsistent (`owms/terms/Rechtbank_Amsterdam`, `psi.rechtspraak.nl/agam`, one with a space):
always resolve via the list. Conclusies at the Hoge Raad have creator *Parket bij de Hoge Raad* (PHR).
Mededingingsrecht exists under both bestuursrecht and civiel recht (use the id suffix to disambiguate).

## Efficient patterns

- Count first (`max=0`), then fetch only what's needed.
- Topic search: narrow court/area/date server-side, then filter the summaries; fetch full documents only for the hits
  you will read, with `return=META` when text isn't needed.
- One request per year/court (`rechtspraak_count` with groupBy) instead of paging through results.
- Keep `from` shallow; deep offsets are slow and amount to a bulk download.
