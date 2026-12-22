# Reading documents (verified 2026-12-15)

Use `tk_text`, `tk_attachments` and `tk_transcript`; this file explains what they do underneath.

## Where the text lives

| Kind | Best source | Format |
|---|---|---|
| Published kamerstukken: moties, amendementen, brieven regering, nota's, wetsvoorstellen, verslagen (`kst-…`) | `Document → HuidigeDocumentVersie → DocumentPublicatie` (`DocumentType` Xml / Html / Pdf / Odt), file at `DocumentPublicatie/<id>/resource` | Official-publication XML (OEP schema): `<kamerstuk><dossier>…<stuk><titel>…<al>` paragraphs, `<al-groep>` = signatories |
| Not (yet) published: fresh brieven, bijlagen, beslisnota's, rapporten, position papers | `Document/<id>/resource` | ~89% PDF, ~11% DOCX (2026) |
| Stenograms / verslagen of debates | `Vergadering → Verslag`, file at `Verslag/<id>/resource` | VLOS XML: `<activiteit>` (with `<parlisid>` = `Activiteit.Nummer`) → `<woordvoerder>` / `<interrumpant>` → `<spreker>` + `<tekst>` |

- Publication XML appears a few days after registration. A new document → no `DocumentPublicatie`
  yet → fall back to the PDF/DOCX (`tk_text` does this automatically; `bron` in the output says which:
  `publicatie-xml (kst-…)`, `pdf`, `docx`, `officielebekendmakingen`).
- **PDF text**: `pdftotext` (poppler) when the server has it on its PATH (faster, out of process), otherwise the
  built-in reader (pdf.js, loaded on first use; ~1 s per 500 pages). Text comes out in reading order without layout;
  tables become lines of cells. A scanned PDF (images only) yields no text. If no reader can run, `tk_text` returns
  the metadata with `tekst: null`, a `melding` and the file `url`, and `tk_attachments` puts the message in each PDF
  bijlage's `fout`: give the user the URL, don't retry. When `pdftotext` fails on a file the built-in reader gets one
  try (30 s limit); a file neither can read, a broken DOCX or an old Word `.doc` is an error whose hint is the file URL
  (`tk_attachments`: that bijlage's `fout`). DOCX is read
  with the built-in zip reader (entries over 32 MB are refused).
- `DocumentPublicatieMetadata` holds `metadata.xml` files only, not text.
- Bijlagen hang under the parent via `Document.BijlageDocument` (parent via `BronDocument`). `tk_text` lists them;
  `tk_attachments` reads them (includeText true; the first 10 bijlagen, per bijlage up to maxChars, default 8 000; the
  others are listed under `nietGelezen`: read those with `tk_text`).
- Kamerstuk id in publications: `kst-<dossier>[-<toevoeging>]-<volgnummer>` (e.g. `kst-37020-XIV-87`),
  also the key on zoek.officielebekendmakingen.nl.

## One-call lookups (`tk_raw`)

```
# Document + its publication files + bijlagen, by kamerstuk number
path: Document
filter: Verwijderd eq false and Ondernummer eq 87 and Kamerstukdossier/any(k: k/Nummer eq 37020 and k/Toevoeging eq 'XIV')
select: Id,Nummer,Soort,Onderwerp,ContentType
expand: HuidigeDocumentVersie($select=Id;$expand=DocumentPublicatie($filter=Verwijderd eq false;$select=Id,DocumentType,Identifier)),
        BijlageDocument($filter=Verwijderd eq false;$select=Id,Nummer,Onderwerp,ContentType,ContentLength)

# Verslagen of a day (plenary days have many Tussenpublicaties)
path: Vergadering
filter: Datum ge 2026-12-10T00:00:00+01:00 and Datum lt 2026-12-11T00:00:00+01:00
select: Id,Titel,Soort
expand: Verslag($filter=Verwijderd eq false;$select=Id,Soort,Status,GewijzigdOp)
```

`tk_transcript` with since/until (and no activity) lists the same: meetings that have a verslag.

## Verslag versions

`Verslag.Soort`: `Tussenpublicatie` (ongecorrigeerd, appears within hours; a plenary day gets
several) → `Voorpublicatie` → `Eindpublicatie` (final). Prefer Eind > Voor > Tussen, newest
`GewijzigdOp`. `tk_transcript` activity `"2026A…"` finds the verslag whose XML contains that `parlisid` and cuts out
only that activiteit (a plenary verslag covers the whole day). Its `verslag` field says which version
(`Tussenpublicatie/Ongecorrigeerd`): quote ongecorrigeerde text as such.

## Motie anatomy

`De Kamer, gehoord de beraadslaging,` → `constaterende …` → `overwegende …` → dictum (`verzoekt de
regering …`, `spreekt uit …`, `roept … op`) → `en gaat over tot de orde van de dag.` → signatories.
`tk_text` returns these as `motie.{constaterende, overwegende, dictum, indieners}`.
A clause runs to the next opener or "en gaat over tot de orde van de dag"; for PDF text without that formula there is no
`motie` (read `tekst`).
Gewijzigde moties are separate documents (`Motie (gewijzigd/nader)`), linked via the same Zaak or
`Zaak.VervangenDoor`.

## Size

Moties ~1 KB text, brieven 5–40 KB, wetsvoorstel/MvT and plenary stenograms 100–400 KB.
`tk_text` cuts at maxChars (default 20 000) and says so (`afgekapt`, `volgende`): continue with offset = `volgende`.
`tk_transcript` spends maxChars (default 20 000) over all speeches together: narrow with speaker (name or fractie)
and query (a word in the speech) instead of loading everything; `woordenPerSpreker` shows who spoke most.

## Full-text search (SRU)

The OData API only searches titles. Body text of officiële publicaties (Kamerstukken incl. bijlagen,
Handelingen, Kamervragen, agenda's; TK + EK, from 1995) is indexed at
`https://repository.overheid.nl/sru` (SRU 2.0, no key, XML). `tk_fulltext_search` builds this for you:

```
?operation=searchRetrieve&version=2.0&maximumRecords=25&startRecord=1&query=
  c.product-area==officielepublicaties AND w.organisatietype=="staten generaal"
  AND cql.textAndIndexes="mantelzorg" AND w.publicatienaam=="Kamerstuk"
  AND dt.date>=2026-11-01 sortBy dt.date/sort.descending
```

- Newest first by default; relevance true drops the `sortBy` (SRU sorts by relevance without it).
- Limits (manual v24-06-2025 + live 2026-12-15): top ≤ 250 per call; start is 1-based and only the first 10 000 hits
  are reachable (start ≥ 10 000 → refused): narrow by date (since/until) instead of paging deeper. Outages do happen
  (minutes of timeouts, 500/504 on every query; a 504 after ~60 s is often fine seconds later): the tool retries,
  then fails — try again later rather than looping.
- Default scope: publications of the Staten-Generaal only; allGovernments true adds gemeente-/provinciebladen,
  Staatscourant etc.
- kind → `w.publicatienaam`: `kamerstuk` = `Kamerstuk`, `handelingen` = `Handelingen`, `antwoorden` = `Kamervragen
  (Aanhangsel)` (answered), `vragen` = `Kamervragen zonder antwoord`, `agenda` = `Agenda`, `staatsblad` =
  `Staatsblad`. subrubriek → `w.subrubriek`: e.g. `Motie`, `Amendement`, `Brief`.
- dossier → `w.dossiernummer`, including the toevoeging: `"37020-XIV"`.
- chamber `"EK"` → `dt.creator=="Eerste Kamer der Staten-Generaal"` (~66 000 records); `"TK"` the Tweede Kamer.
- Enacted law (after the Eerste Kamer): kind `"staatsblad"`, query on the law's title (`"\"betaalbare huur\""`: 13
  hits, newest first, incl. `stb-2024-197` and `stb-2024-194`). A dossier number also matches unrelated decrees. Current text of the law:
  wetten.overheid.nl (`overheid-data` skill).
- Ids: `kst-37020-XIV-87`, `h-tk-20262027-34-5`, `ah-tk-20262027-512`, `blg-1285356`, `stb-2024-197`. Each hit's
  `lezen` is the reference to pass to `tk_text`: the kamerstuk number (`"36713 nr 8"`) when there is one, so the
  gegevensmagazijn document (with bijlagen) is used, else the publication id (read from the XML, or the PDF for
  `blg-`).
- A quoted multi-word value is a phrase: `"\"vaste lasten\""` (3k hits) vs two words `vaste lasten` = two clauses
  (79k). Each word or "phrase" becomes its own AND clause.
