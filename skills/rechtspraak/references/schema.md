# Document schema (`open-rechtspraak`): what a ruling's XML contains

Official schema: RELAX NG compact files in [schema/](schema/) (2012, from `Schema-Open-Data-voor-de-Rechtspraak.zip`,
which also holds XSD/RNG versions and two generated PDFs). Read them when you need something `rechtspraak_ruling`
doesn't expose (fetch the XML with `rechtspraak_raw`, path `uitspraken/content?id=<ECLI>`). The schema predates 13
years of practice: **live** columns below come from 39 documents checked on 2026-12-15 (recent rulings, PHR
conclusies, 2005, 2015, metadata-only ECLIs).

```
open-rechtspraak = rdf:RDF (1–2 rdf:Description), inhoudsindicatie?, (uitspraak | conclusie)?
```

## Metadata: open-metadata.rnc

First `rdf:Description` (no `rdf:about`) = the ECLI register:

| Element | Tool field | Live | Notes |
|---|---|---|---|
| `dcterms:identifier` | `ecli` | 39/39 | |
| `dcterms:modified` | `gewijzigd` | 39/39 | dateTime; may lie in the future (a planned publication date, tech doc §12.4) |
| `dcterms:issued` | — | 39/39 | **ECLI creation date**, not publication (2005 rulings: 2013-04-04) |
| `dcterms:creator` | `instantie`, `instantieUri` | 39/39 | `@resourceIdentifier` (OWMS) or `@psi:resourceIdentifier`; `@psi:afdeling` deprecated |
| `dcterms:date` | `datum` | 39/39 | label `Uitspraakdatum`, or `Datum genomen` for conclusies |
| `psi:zaaknummer` | `zaaknummers` | 39/39 | one element; several numbers joined by `, ` `;` or ` en ` |
| `dcterms:type` | `type` | 39/39 | `Uitspraak` / `Conclusie` |
| `psi:procedure` | `procedures` | 31/39 | 0..n (schema says 0..1) |
| `dcterms:subject` | `rechtsgebieden` | 37/39 | text includes parent areas; `@resourceIdentifier` = the direct area only |
| `dcterms:spatial` | `zittingsplaats` | 20/39 | |
| `dcterms:relation` | `relaties` | 3/39 | `@ecli:resourceIdentifier`, **`@psi:type`**, `@psi:aanleg`, `@psi:gevolg?`; values in `Waardelijst/FormeleRelaties` |
| `dcterms:references` | `verwijzingen` | 3/39 | mostly older rulings. `Wetsverwijzing` + `@bwb:resourceIdentifier` = Juriconnect id `jci1.31:c:BWBR…&artikel=…&g=…` (opens at `https://wetten.overheid.nl/<id>`); `Verwijzing` + `@ecli:resourceIdentifier`; schema also allows `eu:`/`cvdr:` |
| `dcterms:hasVersion/rdf:list/rdf:li` | `vindplaatsen` | 33/39 | journal, year, number; the annotator (`met annotatie van …`, `m.nt.`) is cut off (the ruling text and `rechtspraak_raw` are unchanged) |
| `dcterms:replaces` | `vervangt` | 7/39 | old LJN or wrongly issued ECLI |
| `dcterms:isReplacedBy` | `vervangenDoor` | rare | |
| `dcterms:alternative` | `alias` | rare | name of a well-known case |
| `dcterms:contributor` | — | 0/39 | judges are **not** in the metadata → [openrechtspraak.md](openrechtspraak.md) |
| `dcterms:temporal` (`start`, `end`) | — | rare | tax year etc. |

Fixed values: `format` text/xml, `accessRights` public, `publisher` Raad voor de Rechtspraak, `language` nl, `coverage` NL.

Second `rdf:Description`, present only when the text is published: `rdf:about` = `http://deeplink.rechtspraak.nl/uitspraak?id=<ECLI>`
(tuchtrecht: tuchtrecht.overheid.nl) → `url`. Its `dcterms:issued` = **publicatiedatum** on rechtspraak.nl;
`dcterms:title`; `dcterms:abstract` (the summary text with `return=META`, else a pointer to `inhoudsindicatie`).

## Text: rechtspraak-1_0.rnc

A DocBook 5 subset. Default namespace `http://www.rechtspraak.nl/schema/rechtspraak-1.0` (namespaces differ per
element, so match on local names).

| Element | Use | Live |
|---|---|---|
| `uitspraak` / `conclusie` `@id @lang` | root | 33/33 bodies (`@ljn`, `@status` not seen) |
| `uitspraak.info` / `conclusie.info` | front matter | 21/33. Schema allows `instantie`, `partij`, `uitspraaksoort`, `zaaknr` … but live it holds only `para`/`parablock`/`emphasis`/`bridgehead`: parties or kind of ruling can't be read from tags |
| `section @role` | `procesverloop` \| `overwegingen` \| `beslissing` (the only roles allowed) → `rechtspraak_ruling` part | sections in 27/33 bodies; seen 26× `overwegingen`, 25× `beslissing`, 4× `procesverloop` (older rulings: unmarked sections or bare `para`s) |
| `title` (`nr`?), `paragroup` (`nr` + content, `@id` like `OVERWEGING_2_4`), `parablock`, `para`, `bridgehead` | structure, numbered considerations | common |
| `footnote @id @label` + `footnote-ref @linkend` | notes | 9/33 |
| `orderedlist`/`itemizedlist`/`listitem`, `informaltable`/`table` → `tgroup/tbody/row/entry` | lists, tables | common |
| `emphasis @role` (bold, italic, underline …), `blockquote` | inline / quotes | common |
| `nn @anonymous`, `ondertekening` | pseudonymised part, signature block | schema only, 0/33 |
| `link @xlink:href \| @bwb:link \| @ecli:link` | inline references | 0/33: not used, so references in the text are plain text |
| `mediaobject/imageobject/imagedata @fileref` | image GUID → `GET /uitspraken/image?id=<fileref>` (image/png) → `afbeeldingen` | 1/33 |

The judges who decided a case are named only in the text (`Dit arrest is gewezen door …`, usually at the end of the
`beslissing` section): `rechtspraak_ruling` with match `"gewezen door"`.

## Where the docs and the live data disagree

| Topic | Tech doc v1.15 | Schema 2012 | Live (2026-12-15) |
|---|---|---|---|
| relation type attribute | `psi:typeRelatie` (§12.21.2) | `psi:type` | `psi:type` |
| `from` | example: `from=501` → entries 501–1000 | — | 0-based: `from=1` starts at the 2nd entry |
| `psi:procedure` | 0..n | 0..1 | 0..n |
| text `rdf:about` | `http://rechtspraak.nl/uitspraken?id=` | — | `http://deeplink.rechtspraak.nl/uitspraak?id=` |
| register `dcterms:issued` | ECLI creation date | "only when text available" | always present = creation date |
